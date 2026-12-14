import { WhatsAppClient, downloadMessageMedia, WAMessage, WAMessageContent } from '../whatsapp';

/**
 * WA channel -> bridge (/inbound) -> Telegram @the Telegram bridge + X   (2026-11-25, Yuval's rule 4)
 *
 * Only Yuval's own posts in his channel (TG_RELAY_CHANNEL_JID) are forwarded:
 *  - never fromMe (Logan's own posts: TG relay, daily summary, broadcasts)
 *  - never a message id that tg-channel-relay just sent (rememberRelayedId)
 * The bridge adds one-hop + text-fingerprint dedupe and never sends these back to WhatsApp.
 * OFF unless WA_INBOUND_ENABLED=true (reuses TG_RELAY_URL / TG_RELAY_TOKEN / TG_RELAY_CHANNEL_JID).
 */
const MAX_BYTES = 45 * 1024 * 1024;
const relayedIds = new Set<string>();
const handled = new Set<string>();

function remember(set: Set<string>, id: string): void {
  set.add(id);
  if (set.size > 1000) {
    const first = set.values().next().value;
    if (first) set.delete(first);
  }
}

/** Called by tg-channel-relay with the key id of every message Logan posts to the channel. */
export function rememberRelayedId(id?: string | null): void {
  if (id) remember(relayedIds, id);
}

export function isWaInboundEnabled(): boolean {
  return process.env.WA_INBOUND_ENABLED === 'true' && !!process.env.TG_RELAY_URL && !!process.env.TG_RELAY_TOKEN && !!process.env.TG_RELAY_CHANNEL_JID;
}

function unwrap(m: WAMessageContent | null | undefined): WAMessageContent | null | undefined {
  let x = m;
  x = x?.ephemeralMessage?.message ?? x;
  x = x?.viewOnceMessage?.message ?? x;
  x = x?.viewOnceMessageV2?.message ?? x;
  return x;
}

type MediaMsg = { url?: string | null; directPath?: string | null; mediaKey?: Uint8Array | null; mimetype?: string | null };

async function downloadChannelMedia(message: WAMessage, media: MediaMsg): Promise<Buffer | null> {
  if (media.mediaKey && media.mediaKey.length) {
    try {
      return (await downloadMessageMedia(message as any)) as Buffer;
    } catch (e) {
      console.error('[WA-INBOUND] encrypted download failed, trying raw:', (e as Error).message);
    }
  }
  // channel (newsletter) media is not end-to-end encrypted: fetch the plain file
  const url = media.url && media.url.startsWith('https://') ? media.url : media.directPath ? `https://mmg.whatsapp.net${media.directPath}` : null;
  if (!url) return null;
  try {
    const r = await fetch(url);
    if (!r.ok) { console.error(`[WA-INBOUND] raw media HTTP ${r.status}`); return null; }
    return Buffer.from(await r.arrayBuffer());
  } catch (e) {
    console.error('[WA-INBOUND] raw media download failed:', (e as Error).message);
    return null;
  }
}

export async function maybeForwardChannelPost(_sock: WhatsAppClient, message: WAMessage): Promise<void> {
  try {
    if (!isWaInboundEnabled()) return;
    if (message.key.remoteJid !== process.env.TG_RELAY_CHANNEL_JID) return;
    if (message.key.fromMe) return;
    const id = message.key.id;
    if (!id || relayedIds.has(id) || handled.has(id)) return;
    const m = unwrap(message.message);
    if (!m || m.protocolMessage || m.reactionMessage || m.pollUpdateMessage) return;

    const text = m.conversation || m.extendedTextMessage?.text || m.imageMessage?.caption || m.videoMessage?.caption || m.documentMessage?.caption || '';
    const mediaType: 'image' | 'video' | 'document' | null = m.imageMessage ? 'image' : m.videoMessage ? 'video' : m.documentMessage ? 'document' : null;
    if (!text.trim() && !mediaType) return;
    remember(handled, id);

    const body: Record<string, unknown> = { wa_id: id, text };
    if (mediaType) {
      const media = (m.imageMessage || m.videoMessage || m.documentMessage) as MediaMsg;
      const buf = await downloadChannelMedia(message, media);
      if (buf && buf.length > 0 && buf.length <= MAX_BYTES) {
        body.media_type = mediaType;
        body.media_b64 = buf.toString('base64');
        body.mime_type = media.mimetype || null;
        if (mediaType === 'document') body.file_name = m.documentMessage?.fileName || null;
      } else {
        console.log(`[WA-INBOUND] ${id}: media unavailable or > 45MB, forwarding text only`);
        if (!text.trim()) return;
      }
    }

    const base = process.env.TG_RELAY_URL!.replace(/\/$/, '');
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        const res = await fetch(`${base}/inbound`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${process.env.TG_RELAY_TOKEN}`, 'Content-Type': 'application/json', 'ngrok-skip-browser-warning': '1' },
          body: JSON.stringify(body),
        });
        if (res.ok) { console.log(`[WA-INBOUND] channel post ${id} (${body.media_type || 'text'}) -> bridge HTTP ${res.status}`); return; }
        if (res.status >= 400 && res.status < 500 && res.status !== 429) { console.error(`[WA-INBOUND] ${id} rejected by bridge HTTP ${res.status}`); return; }
        throw new Error(`bridge HTTP ${res.status}`);
      } catch (e) {
        console.error(`[WA-INBOUND] ${id} attempt ${attempt}/3 failed:`, (e as Error).message);
        if (attempt < 3) await new Promise(r => setTimeout(r, 15000 * attempt));
      }
    }
  } catch (e) {
    console.error('[WA-INBOUND] error:', e);
  }
}

export function logWaInboundConfig(): void {
  console.log(`[WA-INBOUND] ${isWaInboundEnabled() ? 'ENABLED' : 'DISABLED'} (channel -> Telegram + X via bridge /inbound)`);
}
