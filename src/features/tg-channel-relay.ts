import fs from 'fs';
import path from 'path';
import { getSocket, isStable } from '../connection';
import { isCurrentlyShabbat } from '../shabbatLocker';
import { rememberRelayedId } from './wa-channel-inbound';

type RelayPost = {
  id: number; text?: string; media_url?: string | null; media_type?: 'image' | 'video' | 'document' | null;
  file_name?: string | null; mime_type?: string | null; group?: string | null; // document fields + TG media_group_id (album)
};

const STATE_FILE = path.join(process.cwd(), 'tg-relay-state.json');
const POST_GAP_MS = 15000;
const ALBUM_GAP_MS = 3000; // members of one Telegram album go out back-to-back
let timer: NodeJS.Timeout | null = null;
let running = false;
let looping = false;   // 2026-11-26 fast: long-poll loop (TG_RELAY_WAIT_S > 0)
let lastTickFailed = false;
const waitS = (): number => Math.max(0, Math.min(55, Number(process.env.TG_RELAY_WAIT_S || 0) || 0)); // read at call time (after dotenv)
let adminChecked = false;
let isAdmin = false;

function roleOf(meta: any): string {
  return meta?.viewer_metadata?.role ?? meta?.viewerMetadata?.role ?? meta?.thread_metadata?.viewer_metadata?.role ?? 'unknown';
}

/** One-shot, read-only: resolve TG_RELAY_CHANNEL_INVITE -> JID + our role (runs even when disabled). */
async function resolveInvite(): Promise<void> {
  const code = process.env.TG_RELAY_CHANNEL_INVITE;
  if (!code) return;
  for (let i = 0; i < 20; i++) {
    const sock = getSocket();
    if (sock && isStable()) {
      try {
        const meta: any = await (sock as any).newsletterMetadata('invite', code);
        const name = meta?.name ?? meta?.thread_metadata?.name?.text ?? '?';
        console.log(`[TG-RELAY] invite ${code} -> jid=${meta?.id} name="${name}" role=${roleOf(meta)}`);
      } catch (e) { console.error('[TG-RELAY] invite resolve failed:', e); }
      return;
    }
    await new Promise(r => setTimeout(r, 15000));
  }
}

const loadLastId = (): number => {
  try { return JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')).lastId ?? 0; } catch { return 0; }
};
const saveLastId = (lastId: number) => fs.writeFileSync(STATE_FILE, JSON.stringify({ lastId }));

async function tick(): Promise<void> {
  if (running) return;
  const sock = getSocket();
  if (!sock || !isStable() || isCurrentlyShabbat()) return; // posts wait on the bridge
  running = true;
  try {
    const base = process.env.TG_RELAY_URL!.replace(/\/$/, '');
    const headers = { Authorization: `Bearer ${process.env.TG_RELAY_TOKEN}`, 'ngrok-skip-browser-warning': '1' };
    const jid = process.env.TG_RELAY_CHANNEL_JID!;
    if (!adminChecked) {
      adminChecked = true;
      try {
        const meta: any = await (sock as any).newsletterMetadata('jid', jid);
        const role = roleOf(meta); isAdmin = role !== 'GUEST' && role !== 'SUBSCRIBER'; // 6.7.21 often returns no role; bot is a known admin (daily summary posts here)
        console.log(`[TG-RELAY] channel "${meta?.name ?? meta?.thread_metadata?.name?.text ?? '?'}" role=${role}`);
      } catch (e) { console.error('[TG-RELAY] newsletterMetadata failed:', e); adminChecked = false; }
    }
    if (!isAdmin) { console.log('[TG-RELAY] not admin/owner of channel (or unverified) - not posting'); return; }
    // 2026-11-26 fast: with wait=N the bridge holds the request until a new post exists (or N s) -> near-instant, same request count
    const res = await fetch(`${base}/posts?after=${loadLastId()}${waitS() ? `&wait=${waitS()}` : ''}`, { headers });
    if (!res.ok) throw new Error(`bridge HTTP ${res.status}`);
    const posts = (await res.json()) as RelayPost[];
    const batch = posts.slice(0, 5);
    for (const [i, p] of batch.entries()) {
      if (!isStable() || isCurrentlyShabbat()) break;
      const caption = p.text?.trim() || undefined;
      if (p.media_url) {
        const m = await fetch(p.media_url, { headers });
        if (!m.ok) throw new Error(`media ${p.id} HTTP ${m.status}`);
        const buf = Buffer.from(await m.arrayBuffer());
        const content: any = p.media_type === 'video' ? { video: buf, caption }
          : p.media_type === 'document' ? { document: buf, mimetype: p.mime_type || 'application/octet-stream', fileName: p.file_name || `telegram-${p.id}`, caption }
          : { image: buf, caption };
        const sent = await sock.sendMessage(jid, content);
        rememberRelayedId(sent?.key?.id); // never forward Logan's own relay posts back (WA -> TG/X)
        console.log(`[TG-RELAY] tg#${p.id} ${p.media_type || 'image'} ${(buf.length / 1048576).toFixed(2)}MB${p.file_name ? ` "${p.file_name}" ${p.mime_type}` : ''} -> msgId=${sent?.key?.id ?? '?'}`);
      } else if (caption) {
        const sentText = await sock.sendMessage(jid, { text: caption });
        rememberRelayedId(sentText?.key?.id);
      }
      saveLastId(p.id);
      console.log(`[TG-RELAY] posted tg#${p.id} -> ${jid}`);
      const next = batch[i + 1];
      await new Promise(r => setTimeout(r, next && p.group && next.group === p.group ? ALBUM_GAP_MS : POST_GAP_MS));
    }
    lastTickFailed = false;
  } catch (err) {
    lastTickFailed = true;
    console.error('[TG-RELAY] error:', err);
  } finally {
    running = false;
  }
}

export function startTgRelay(): void {
  resolveInvite().catch(() => {});
  if (process.env.TG_RELAY_ENABLED !== 'true') { console.log('[TG-RELAY] DISABLED'); return; }
  if (!process.env.TG_RELAY_URL || !process.env.TG_RELAY_TOKEN || !process.env.TG_RELAY_CHANNEL_JID) {
    console.log('[TG-RELAY] DISABLED (missing TG_RELAY_URL/TOKEN/CHANNEL_JID)'); return;
  }
  if (!loadLastId() && process.env.TG_RELAY_START_ID) saveLastId(Number(process.env.TG_RELAY_START_ID));
  if (waitS() > 0) {
    looping = true;
    (async () => {
      while (looping) {
        const t0 = Date.now();
        await tick();
        const quick = Date.now() - t0 < 1000;   // not connected / shabbat / error -> do not spin
        await new Promise(r => setTimeout(r, lastTickFailed ? 15000 : quick ? 2000 : 200));
      }
    })().catch(e => console.error('[TG-RELAY] loop crashed:', e));
    console.log(`[TG-RELAY] ENABLED long-poll wait=${waitS()}s (lastId=${loadLastId()})`);
    return;
  }
  timer = setInterval(tick, Number(process.env.TG_RELAY_INTERVAL_MS || 60000));
  console.log(`[TG-RELAY] ENABLED (lastId=${loadLastId()})`);
}
export function stopTgRelay(): void { looping = false; if (timer) clearInterval(timer); timer = null; }
