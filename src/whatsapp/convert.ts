/**
 * Converts what WAHA's GOWS engine returns into the shapes the bot has always
 * works with.
 *
 * GOWS is a Go engine, so protobuf fields arrive with Go naming
 * (mentionedJID, stanzaID, URL, fileSHA256). Renaming keys to JS naming
 * (mentionedJid, stanzaId,
 * url, fileSha256) yields plain WhatsApp protobuf objects with JS field names.
 */
import { GroupMetadata, GroupParticipant, WAMessage, WAMessageKey, WAMessageContent } from './types';

const camelCache = new Map<string, string>();

/** mentionedJID -> mentionedJid, fileSHA256 -> fileSha256, JPEGThumbnail -> jpegThumbnail, URL -> url */
export function camelKey(key: string): string {
  const hit = camelCache.get(key);
  if (hit !== undefined) return hit;
  const words = key.match(/[A-Z]+(?![a-z])|[A-Z]?[a-z]+|[0-9]+/g);
  let out = key;
  if (words && words.join('').length === key.length) {
    out = words
      .map((w, i) => (i === 0 ? w.toLowerCase() : w.charAt(0).toUpperCase() + w.slice(1).toLowerCase()))
      .join('');
  }
  camelCache.set(key, out);
  return out;
}

export function camelDeep<T = any>(input: any): T {
  if (Array.isArray(input)) return input.map(camelDeep) as any;
  if (input && typeof input === 'object') {
    const out: Record<string, any> = {};
    for (const [k, v] of Object.entries(input)) out[camelKey(k)] = camelDeep(v);
    return out as T;
  }
  return input;
}

/** 972501234567:12@s.whatsapp.net -> 972501234567@s.whatsapp.net */
export function stripDevice(jid: string | null | undefined): string {
  if (!jid) return '';
  const at = jid.indexOf('@');
  if (at < 0) return jid;
  return jid.slice(0, at).split(':')[0] + jid.slice(at);
}

/** Drop the device part and normalise c.us -> s.whatsapp.net. */
export function normalizeUserJid(jid: string | null | undefined): string {
  const stripped = stripDevice(jid);
  return stripped.endsWith('@c.us') ? stripped.replace(/@c\.us$/, '@s.whatsapp.net') : stripped;
}

/** WAHA chat ids use @c.us for phone numbers; everything else is unchanged. */
export function toWahaChatId(jid: string): string {
  const stripped = stripDevice(jid);
  return stripped.endsWith('@s.whatsapp.net') ? stripped.replace(/@s\.whatsapp\.net$/, '@c.us') : stripped;
}

/** WAHA @c.us -> WhatsApp JID (@s.whatsapp.net); everything else is unchanged. */
export function fromWahaChatId(id: string | null | undefined): string {
  return normalizeUserJid(id);
}

const isPn = (jid: string) => jid.endsWith('@s.whatsapp.net');
const isLid = (jid: string) => jid.endsWith('@lid');

/**
 * WAHA's serialized message id: `<fromMe>_<chatId>_<id>[_<participant>]`.
 * The participant part is what lets an admin delete or react to another member's message.
 */
export function serializeMessageKey(key: WAMessageKey, fallbackChatId?: string): string {
  const chat = toWahaChatId(key.remoteJid || fallbackChatId || '');
  const parts = [key.fromMe ? 'true' : 'false', chat, key.id || ''];
  if (key.participant && !key.fromMe) parts.push(toWahaChatId(key.participant));
  return parts.join('_');
}

export function parseSerializedMessageId(serialized: string): WAMessageKey {
  const [fromMe, chatId, ...rest] = String(serialized || '').split('_');
  let participant: string | undefined;
  if (rest.length > 1 && rest[rest.length - 1].includes('@')) participant = rest.pop();
  return {
    remoteJid: fromWahaChatId(chatId),
    fromMe: fromMe === 'true',
    id: rest.join('_'),
    ...(participant ? { participant: fromWahaChatId(participant) } : {}),
  };
}

export interface WahaMessageExtras {
  /** WAHA's serialized id for this message. */
  id?: string;
  media?: { url?: string | null; mimetype?: string | null; filename?: string | null; error?: unknown } | null;
  /** true when WhatsApp delivered the message long after it was sent (offline backlog). */
  stale?: boolean;
}

/** A message delivered late (queued while offline): moderate and log it, but do not reply to it. */
export function isStaleMessage(message: WAMessage | null | undefined): boolean {
  return !!(message && (message as any).__waha?.stale);
}

/** Hidden (non-enumerable) WAHA details attached to a converted message. */
export function getWahaExtras(message: WAMessage | null | undefined): WahaMessageExtras | undefined {
  return message ? ((message as any).__waha as WahaMessageExtras | undefined) : undefined;
}

/**
 * Turn a raw GOWS message event ({ Info, Message, RawMessage, ... }) into the
 * { key, message, pushName, messageTimestamp } shape the bot processes.
 */
export function gowsToWAMessage(raw: any, extras?: WahaMessageExtras): WAMessage | null {
  const info = raw?.Info;
  if (!info || !info.ID || !info.Chat) return null;

  const chat = String(info.Chat);
  const sender = stripDevice(info.Sender);
  const alt = stripDevice(info.SenderAlt);
  const pn = [sender, alt].find(j => j && isPn(j)) || null;
  const lid = [sender, alt].find(j => j && isLid(j)) || null;
  const hasParticipant = chat.endsWith('@g.us') || chat.endsWith('@broadcast') || chat.endsWith('@newsletter');

  const key: WAMessageKey = { remoteJid: chat, fromMe: !!info.IsFromMe, id: String(info.ID) };
  if (hasParticipant) {
    if (sender) key.participant = sender;
    if (pn) key.participantPn = pn;
    if (lid) key.participantLid = lid;
    if (alt) key.participantAlt = alt;
  } else {
    if (pn) key.senderPn = pn;
    if (lid) key.senderLid = lid;
  }

  // RawMessage is the message exactly as it came off the wire (wrappers such as
  // ephemeralMessage / viewOnceMessageV2 / editedMessage intact), which is what the
  // message handler expects. GOWS's "Message" has those wrappers already removed.
  let message: WAMessageContent | null = camelDeep(raw.RawMessage || raw.Message || null);
  if (message?.deviceSentMessage?.message) {
    const inner = message.deviceSentMessage.message;
    message = { ...inner, ...(message.messageContextInfo && !inner.messageContextInfo ? { messageContextInfo: message.messageContextInfo } : {}) };
  }

  const parsedTs = info.Timestamp ? Date.parse(info.Timestamp) : NaN;
  const out: WAMessage = {
    key,
    message,
    pushName: info.PushName || undefined,
    messageTimestamp: Number.isFinite(parsedTs) ? Math.floor(parsedTs / 1000) : Math.floor(Date.now() / 1000),
  };
  Object.defineProperty(out, '__waha', { value: extras || {}, enumerable: false, writable: true });
  return out;
}

/** GOWS group info -> the GroupMetadata shape (id/jid/lid/admin per participant). */
export function gowsToGroupMetadata(group: any): GroupMetadata {
  const participants: GroupParticipant[] = (group?.Participants || []).map((p: any) => {
    const id = stripDevice(p.JID);
    const phone = stripDevice(p.PhoneNumber) || (isPn(id) ? id : '');
    const lid = stripDevice(p.LID) || (isLid(id) ? id : '');
    const participant: GroupParticipant = {
      id,
      admin: p.IsSuperAdmin ? 'superadmin' : p.IsAdmin ? 'admin' : null,
    };
    if (phone) {
      participant.jid = phone;
      participant.phoneNumber = phone;
    }
    if (lid) participant.lid = lid;
    if (p.DisplayName) participant.notify = p.DisplayName;
    return participant;
  });
  return {
    id: group?.JID,
    subject: group?.Name || '',
    owner: stripDevice(group?.OwnerJID) || undefined,
    ownerPn: stripDevice(group?.OwnerPN) || undefined,
    desc: group?.Topic || undefined,
    announce: !!group?.IsAnnounce,
    restrict: !!group?.IsLocked,
    joinApprovalMode: !!group?.IsJoinApprovalRequired,
    addressingMode: group?.AddressingMode || undefined,
    size: participants.length,
    participants,
  };
}
