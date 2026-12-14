/**
 * WahaClient - the bot's WhatsApp "socket", implemented on top of WAHA (GOWS engine).
 *
 * One object with everything the features need: send, delete, react, group
 * management, join requests, lookups, and realtime events (sock.ev.on(...)).
 * WAHA owns the WhatsApp connection; this class is a stateless HTTP client plus
 * a translator for WAHA's realtime events.
 */
import { getWahaConfig, wahaRequest, WahaError } from './waha-http';
import {
  fromWahaChatId,
  getWahaExtras,
  gowsToGroupMetadata,
  gowsToWAMessage,
  parseSerializedMessageId,
  serializeMessageKey,
  stripDevice,
  toWahaChatId,
} from './convert';
import { GroupMetadata, ParticipantUpdateResult, SendOptions, WAEventEmitter, WAEventMap, WhatsAppClient, WAMessage, WAMessageKey } from './types';

const ts = () => new Date().toISOString();

/** WAHA accepts up to 50MB of JSON; base64 inflates by a third. */
const MAX_INLINE_MEDIA_BYTES = 35 * 1024 * 1024;
const GROUP_METADATA_TTL_MS = 10_000;
const SEEN_MESSAGE_CAP = 5000;
/** Incoming messages older than this are treated as an offline backlog, not as live messages. */
const STALE_MESSAGE_SECONDS = 10 * 60;

class SimpleEmitter implements WAEventEmitter {
  private listeners = new Map<string, Set<(arg: any) => void | Promise<void>>>();

  on<K extends keyof WAEventMap>(event: K, listener: (arg: WAEventMap[K]) => void | Promise<void>): void {
    if (!this.listeners.has(event)) this.listeners.set(event, new Set());
    this.listeners.get(event)!.add(listener as any);
  }

  off<K extends keyof WAEventMap>(event: K, listener: (arg: WAEventMap[K]) => void | Promise<void>): void {
    this.listeners.get(event)?.delete(listener as any);
  }

  removeAllListeners(event?: keyof WAEventMap): void {
    if (event) this.listeners.delete(event);
    else this.listeners.clear();
  }

  emit<K extends keyof WAEventMap>(event: K, arg: WAEventMap[K]): void {
    for (const listener of this.listeners.get(event) || []) {
      try {
        const result = listener(arg);
        if (result && typeof (result as Promise<void>).catch === 'function') {
          (result as Promise<void>).catch(err => console.error(`[${ts()}] [WAHA] Listener for ${event} failed:`, err));
        }
      } catch (err) {
        console.error(`[${ts()}] [WAHA] Listener for ${event} threw:`, err);
      }
    }
  }
}

function sniffImageMime(buf: Buffer): string {
  if (buf.length > 3 && buf[0] === 0x89 && buf[1] === 0x50) return 'image/png';
  if (buf.length > 3 && buf[0] === 0x47 && buf[1] === 0x49) return 'image/gif';
  if (buf.length > 11 && buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') return 'image/webp';
  return 'image/jpeg';
}

function isLocalUrl(url: string): boolean {
  try {
    const host = new URL(url).hostname;
    return host === 'localhost' || host === '::1' || host === '[::1]' || /^127\./.test(host) || /^10\./.test(host) || /^192\.168\./.test(host) || /^172\.(1[6-9]|2\d|3[01])\./.test(host);
  } catch {
    return true;
  }
}

export class WahaClient implements WhatsAppClient {
  public user: { id: string; lid?: string; name?: string } | undefined;
  public readonly ev: WAEventEmitter = new SimpleEmitter();

  private groupCache = new Map<string, { at: number; value: Promise<GroupMetadata> }>();
  private seenMessages = new Set<string>();
  /** join-request aliases: `${groupId}|${digits}` -> the id WAHA knows the requester by */
  private joinRequestIds = new Map<string, string>();
  private lidToPn = new Map<string, string>();

  private get session(): string {
    return getWahaConfig().session;
  }

  private get base(): string {
    return `/api/${encodeURIComponent(this.session)}`;
  }

  // ------------------------------------------------------------------
  // Sending
  // ------------------------------------------------------------------

  private async toFile(media: any, mimetype: string, filename: string): Promise<Record<string, string>> {
    if (Buffer.isBuffer(media)) {
      if (media.length > MAX_INLINE_MEDIA_BYTES) {
        throw new Error(`Media is ${(media.length / 1024 / 1024).toFixed(1)}MB - larger than the ${MAX_INLINE_MEDIA_BYTES / 1024 / 1024}MB WAHA upload limit`);
      }
      return { mimetype, filename, data: media.toString('base64') };
    }
    if (media && typeof media.url === 'string') {
      const url: string = media.url;
      if (/^https?:\/\//.test(url) && !isLocalUrl(url)) return { mimetype, filename, url };
      // Local address or file path: WAHA runs in a container and cannot reach it, so read it here.
      if (/^https?:\/\//.test(url)) {
        const res = await fetch(url);
        if (!res.ok) throw new Error(`Failed to fetch media ${url}: HTTP ${res.status}`);
        return this.toFile(Buffer.from(await res.arrayBuffer()), mimetype, filename);
      }
      const fs = await import('fs');
      return this.toFile(fs.readFileSync(url), mimetype, filename);
    }
    throw new Error('Unsupported media source (expected a Buffer or { url })');
  }

  private sentResult(response: any, jid: string, content: any): WAMessage {
    const key = response?.id ? parseSerializedMessageId(String(response.id)) : { remoteJid: jid, fromMe: true, id: '' };
    key.fromMe = true;
    key.remoteJid = jid;
    return { key, message: content, messageTimestamp: Math.floor(Date.now() / 1000) };
  }

  async sendMessage(jid: string, content: any, options: SendOptions = {}): Promise<WAMessage | undefined> {
    if (!content || typeof content !== 'object') throw new Error('sendMessage: content is required');
    const session = this.session;
    const chatId = toWahaChatId(jid);
    const reply_to = options.quoted?.key ? serializeMessageKey(options.quoted.key, jid) : undefined;
    const mentions: string[] | undefined = Array.isArray(content.mentions) && content.mentions.length > 0 ? content.mentions.map((m: string) => toWahaChatId(m)) : undefined;
    const common = { session, chatId, ...(reply_to ? { reply_to } : {}), ...(mentions ? { mentions } : {}) };
    const mediaTimeout = { timeoutMs: 180_000 };

    // Delete for everyone (own message, or any member's message when the bot is admin)
    if (content.delete) {
      const key: WAMessageKey = content.delete;
      const messageId = serializeMessageKey(key, jid);
      await wahaRequest('DELETE', `${this.base}/chats/${encodeURIComponent(chatId)}/messages/${encodeURIComponent(messageId)}`);
      return { key, messageTimestamp: Math.floor(Date.now() / 1000) };
    }

    if (content.react) {
      const key: WAMessageKey = content.react.key || {};
      await wahaRequest('PUT', '/api/reaction', { session, messageId: serializeMessageKey(key, jid), reaction: content.react.text || '' });
      return { key: { remoteJid: jid, fromMe: true, id: '' }, messageTimestamp: Math.floor(Date.now() / 1000) };
    }

    // Native "group invite" cards are not available through WAHA - send the invite as a link instead.
    if (content.groupInvite) {
      const invite = content.groupInvite;
      const code = await this.groupInviteCode(invite.jid).catch(() => undefined);
      if (!code) throw new Error('groupInvite: could not get an invite link for the group');
      const text = `${invite.text || invite.subject || ''}\nhttps://chat.whatsapp.com/${code}`.trim();
      const res = await wahaRequest('POST', '/api/sendText', { ...common, text, linkPreview: false });
      return this.sentResult(res, jid, { conversation: text });
    }

    if (content.image) {
      const mime = content.mimetype || (Buffer.isBuffer(content.image) ? sniffImageMime(content.image) : 'image/jpeg');
      const file = await this.toFile(content.image, mime, content.fileName || `image.${mime.split('/')[1] || 'jpg'}`);
      const res = await wahaRequest('POST', '/api/sendImage', { ...common, file, ...(content.caption ? { caption: content.caption } : {}) }, mediaTimeout);
      return this.sentResult(res, jid, content);
    }

    if (content.video) {
      const mime = content.mimetype || 'video/mp4';
      const file = await this.toFile(content.video, mime, content.fileName || 'video.mp4');
      const res = await wahaRequest(
        'POST',
        '/api/sendVideo',
        { ...common, file, convert: false, ...(content.ptv ? { asNote: true } : {}), ...(content.caption ? { caption: content.caption } : {}) },
        mediaTimeout,
      );
      return this.sentResult(res, jid, content);
    }

    if (content.audio) {
      const mime = content.mimetype || 'audio/ogg; codecs=opus';
      if (content.ptt) {
        const file = await this.toFile(content.audio, mime, 'voice.ogg');
        const res = await wahaRequest('POST', '/api/sendVoice', { ...common, file, convert: false }, mediaTimeout);
        return this.sentResult(res, jid, content);
      }
      const file = await this.toFile(content.audio, mime, content.fileName || 'audio.ogg');
      const res = await wahaRequest('POST', '/api/sendFile', { ...common, file }, mediaTimeout);
      return this.sentResult(res, jid, content);
    }

    if (content.document) {
      const mime = content.mimetype || 'application/octet-stream';
      const file = await this.toFile(content.document, mime, content.fileName || 'file');
      const res = await wahaRequest('POST', '/api/sendFile', { ...common, file, ...(content.caption ? { caption: content.caption } : {}) }, mediaTimeout);
      return this.sentResult(res, jid, content);
    }

    if (typeof content.text === 'string') {
      const body: Record<string, unknown> = { ...common, text: content.text };
      if (content.linkPreview === false || content.linkPreview === null) body.linkPreview = false;
      const res = await wahaRequest('POST', '/api/sendText', body);
      return this.sentResult(res, jid, { conversation: content.text });
    }

    throw new Error(`sendMessage: unsupported content (${Object.keys(content).join(', ')})`);
  }

  async sendPresenceUpdate(type: 'available' | 'unavailable' | 'composing' | 'recording' | 'paused', jid?: string): Promise<void> {
    const presence = { available: 'online', unavailable: 'offline', composing: 'typing', recording: 'recording', paused: 'paused' }[type];
    if (!presence) return;
    const needsChat = presence === 'typing' || presence === 'recording' || presence === 'paused';
    if (needsChat && !jid) return;
    await wahaRequest('POST', `${this.base}/presence`, { presence, ...(needsChat && jid ? { chatId: toWahaChatId(jid) } : {}) });
  }

  async presenceSubscribe(jid: string): Promise<void> {
    await wahaRequest('POST', `${this.base}/presence/${encodeURIComponent(toWahaChatId(jid))}/subscribe`);
  }

  // ------------------------------------------------------------------
  // Groups
  // ------------------------------------------------------------------

  private invalidateGroup(jid: string): void {
    this.groupCache.delete(jid);
  }

  async groupMetadata(jid: string): Promise<GroupMetadata> {
    const cached = this.groupCache.get(jid);
    if (cached && Date.now() - cached.at < GROUP_METADATA_TTL_MS) return cached.value;
    const value = wahaRequest('GET', `${this.base}/groups/${encodeURIComponent(jid)}`).then(gowsToGroupMetadata);
    this.groupCache.set(jid, { at: Date.now(), value });
    value.catch(() => this.groupCache.delete(jid));
    return value;
  }

  async groupParticipantsUpdate(jid: string, participants: string[], action: 'add' | 'remove' | 'promote' | 'demote'): Promise<ParticipantUpdateResult[]> {
    const path = { add: 'participants/add', remove: 'participants/remove', promote: 'admin/promote', demote: 'admin/demote' }[action];
    const body = { participants: participants.map(p => ({ id: toWahaChatId(p) })) };
    let results: any;
    try {
      results = await wahaRequest('POST', `${this.base}/groups/${encodeURIComponent(jid)}/${path}`, body);
    } finally {
      this.invalidateGroup(jid);
    }
    if (!Array.isArray(results)) return participants.map(p => ({ jid: p, status: '200' }));
    return results.map((r: any, i: number) => {
      const error = Number(r?.Error || 0);
      const resultJid = stripDevice(r?.PhoneNumber) || stripDevice(r?.JID) || participants[i] || '';
      const out: ParticipantUpdateResult = { jid: resultJid, status: error ? String(error) : '200' };
      // Node layout the re-add flow reads to find the add_request invite
      const children: any[] = [];
      if (r?.AddRequest?.Code) {
        const exp = r.AddRequest.Expiration ? Math.floor(Date.parse(r.AddRequest.Expiration) / 1000) : 0;
        children.push({ tag: 'add_request', attrs: { code: String(r.AddRequest.Code), expiration: String(exp || '') } });
      }
      out.content = { tag: 'participant', attrs: { jid: resultJid, ...(error ? { error: String(error) } : {}) }, content: children };
      return out;
    });
  }

  async groupSettingUpdate(jid: string, setting: 'announcement' | 'not_announcement' | 'locked' | 'unlocked'): Promise<void> {
    const group = `${this.base}/groups/${encodeURIComponent(jid)}/settings/security`;
    try {
      if (setting === 'announcement' || setting === 'not_announcement') {
        await wahaRequest('PUT', `${group}/messages-admin-only`, { adminsOnly: setting === 'announcement' });
      } else {
        await wahaRequest('PUT', `${group}/info-admin-only`, { adminsOnly: setting === 'locked' });
      }
    } finally {
      this.invalidateGroup(jid);
    }
  }

  async groupInviteCode(jid: string): Promise<string | undefined> {
    const res = await wahaRequest<any>('GET', `${this.base}/groups/${encodeURIComponent(jid)}/invite-code`);
    const value = typeof res === 'string' ? res : res?.value || res?.code || res?.inviteCode || res?.link || '';
    const code = String(value).replace(/^https?:\/\/chat\.whatsapp\.com\//, '').split('?')[0].trim();
    return code || undefined;
  }

  /** LID -> phone-number JID through WAHA's mapping store (cached). Returns '' when unknown. */
  private async resolvePn(lidJid: string): Promise<string> {
    const lid = stripDevice(lidJid);
    if (!lid.endsWith('@lid')) return '';
    const hit = this.lidToPn.get(lid);
    if (hit !== undefined) return hit;
    let pn = '';
    try {
      const res = await wahaRequest<any>('GET', `${this.base}/lids/${encodeURIComponent(lid)}`, undefined, { timeoutMs: 15_000 });
      pn = res?.pn ? fromWahaChatId(res.pn) : '';
    } catch {
      pn = '';
    }
    if (pn) this.lidToPn.set(lid, pn);
    return pn;
  }

  private rememberJoinRequest(groupId: string, wahaId: string, ...aliases: string[]): void {
    for (const alias of [wahaId, ...aliases]) {
      const digits = String(alias || '').split('@')[0].split(':')[0].replace(/\D/g, '');
      if (digits) this.joinRequestIds.set(`${groupId}|${digits}`, wahaId);
    }
  }

  async groupRequestParticipantsList(jid: string): Promise<Array<{ jid: string; [key: string]: any }>> {
    const res = await wahaRequest<any[]>('GET', `${this.base}/groups/${encodeURIComponent(jid)}/participants/join-requests`);
    const out: Array<{ jid: string; [key: string]: any }> = [];
    for (const r of Array.isArray(res) ? res : []) {
      const original = fromWahaChatId(r.requesterId);
      if (!original) continue;
      // Requests arrive keyed by LID; the bot's whitelist/blacklist/prefix rules work on phone numbers
      const pn = original.endsWith('@lid') ? await this.resolvePn(original) : original;
      this.rememberJoinRequest(jid, r.requesterId, original, pn);
      out.push({
        jid: pn || original,
        ...(original.endsWith('@lid') ? { lid: original } : {}),
        request_method: r.requestMethod || undefined,
        request_time: r.timestamp || undefined,
      });
    }
    return out;
  }

  async groupRequestParticipantsUpdate(jid: string, participants: string[], action: 'approve' | 'reject'): Promise<ParticipantUpdateResult[]> {
    const ids = participants.map(p => {
      const digits = String(p || '').split('@')[0].split(':')[0].replace(/\D/g, '');
      return this.joinRequestIds.get(`${jid}|${digits}`) || toWahaChatId(p);
    });
    let res: any;
    try {
      res = await wahaRequest('POST', `${this.base}/groups/${encodeURIComponent(jid)}/participants/join-requests/${action}`, {
        participants: ids.map(id => ({ id })),
      });
    } finally {
      this.invalidateGroup(jid);
    }
    if (!Array.isArray(res)) return participants.map(p => ({ jid: p, status: '200' }));
    const failed = res.filter((r: any) => r && r.success === false);
    if (failed.length === res.length && res.length > 0) {
      throw new Error(`Join request ${action} failed: ${failed.map((r: any) => r.error).join(', ')}`);
    }
    return res.map((r: any, i: number) => ({
      jid: participants[i] || fromWahaChatId(r?.requesterId),
      status: r?.success === false ? String(r?.error || '500') : '200',
    }));
  }

  // ------------------------------------------------------------------
  // Contacts / channels
  // ------------------------------------------------------------------

  async profilePictureUrl(jid: string): Promise<string | undefined> {
    const res = await wahaRequest<any>('GET', '/api/contacts/profile-picture', undefined, {
      query: { session: this.session, contactId: toWahaChatId(jid) },
      timeoutMs: 20_000,
    });
    return res?.profilePictureURL || res?.profilePictureUrl || undefined;
  }

  async onWhatsApp(...phones: string[]): Promise<Array<{ exists: boolean; jid: string; lid?: string }>> {
    const out: Array<{ exists: boolean; jid: string; lid?: string }> = [];
    for (const phone of phones) {
      const digits = String(phone || '').split('@')[0].replace(/\D/g, '');
      if (!digits) continue;
      const res = await wahaRequest<any>('GET', '/api/contacts/check-exists', undefined, {
        query: { session: this.session, phone: digits },
        timeoutMs: 20_000,
      });
      if (!res?.numberExists) {
        out.push({ exists: false, jid: `${digits}@s.whatsapp.net` });
        continue;
      }
      const chat = fromWahaChatId(res.chatId);
      const pn = fromWahaChatId(res.pn) || (chat.endsWith('@s.whatsapp.net') ? chat : `${digits}@s.whatsapp.net`);
      out.push({ exists: true, jid: pn, ...(chat.endsWith('@lid') ? { lid: chat } : {}) });
    }
    return out;
  }

  async updateBlockStatus(_jid: string, action: 'block' | 'unblock'): Promise<void> {
    throw new Error(`${action} is not supported by the WAHA GOWS engine`);
  }

  async newsletterMetadata(type: 'invite' | 'jid', key: string): Promise<any> {
    let res = await wahaRequest<any>('GET', `${this.base}/channels/${encodeURIComponent(key)}`);
    // A lookup by invite code is a public preview and always reports role GUEST.
    // Ask again by channel id to get the bot's real role (ADMIN / OWNER / SUBSCRIBER).
    if (type === 'invite' && res?.id) {
      res = await wahaRequest<any>('GET', `${this.base}/channels/${encodeURIComponent(res.id)}`).catch(() => res);
    }
    const role = res?.role ? String(res.role).toUpperCase() : undefined;
    return {
      id: res?.id,
      name: res?.name,
      description: res?.description,
      invite: res?.invite,
      subscribers: res?.subscribersCount,
      verified: res?.verified,
      viewer_metadata: role ? { role } : undefined,
      thread_metadata: { name: { text: res?.name }, description: { text: res?.description } },
    };
  }

  // ------------------------------------------------------------------
  // Stored messages (replaces on-demand history sync)
  // ------------------------------------------------------------------

  async fetchStoredMessages(chatId: string, opts: { limit?: number; fromTimestamp?: number; toTimestamp?: number } = {}): Promise<WAMessage[]> {
    const res = await wahaRequest<any[]>('GET', `${this.base}/chats/${encodeURIComponent(toWahaChatId(chatId))}/messages`, undefined, {
      query: {
        limit: opts.limit ?? 100,
        downloadMedia: false,
        'filter.timestamp.gte': opts.fromTimestamp,
        'filter.timestamp.lte': opts.toTimestamp,
      },
    });
    const out: WAMessage[] = [];
    for (const m of Array.isArray(res) ? res : []) {
      const converted = m?._data ? gowsToWAMessage(m._data, { id: m.id, media: m.media }) : null;
      if (converted) out.push(converted);
    }
    return out;
  }

  // ------------------------------------------------------------------
  // Realtime events (fed by connection.ts from WAHA's websocket)
  // ------------------------------------------------------------------

  private firstSeen(id: string): boolean {
    if (this.seenMessages.has(id)) return false;
    this.seenMessages.add(id);
    if (this.seenMessages.size > SEEN_MESSAGE_CAP) {
      const oldest = this.seenMessages.values().next().value;
      if (oldest !== undefined) this.seenMessages.delete(oldest);
    }
    return true;
  }

  /** Translate one WAHA event into the events the bot listens for. */
  handleWahaEvent(event: string, payload: any): void {
    if (!payload) return;
    switch (event) {
      case 'message.any':
      case 'message.reaction':
      case 'message.edited':
      case 'poll.vote': {
        // Messages the bot itself sent through the API are not fed back to it
        if (payload.fromMe && payload.source === 'api') return;
        const raw = payload._data;
        if (!raw?.Info) return;
        const message = gowsToWAMessage(raw, { id: payload.id, media: payload.media });
        if (!message) return;
        if (!this.firstSeen(`${event === 'message.any' ? 'm' : event}|${message.key.remoteJid}|${message.key.id}`)) return;
        // Messages WhatsApp delivers late (queued while the session was offline) are
        // still emitted as live so spam detection, blacklist enforcement and logging
        // run on them. They are only marked stale, and the message handler uses that
        // to skip AI replies - nobody wants an answer to an hours-old mention.
        const ageSeconds = Math.floor(Date.now() / 1000) - Number(message.messageTimestamp || 0);
        const extras = getWahaExtras(message);
        if (extras && ageSeconds > STALE_MESSAGE_SECONDS) extras.stale = true;
        this.ev.emit('messages.upsert', { messages: [message], type: 'notify' });
        return;
      }

      case 'group.v2.participants': {
        const groupId = payload.group?.id;
        const action = { join: 'add', leave: 'remove', promote: 'promote', demote: 'demote' }[String(payload.type)] as string | undefined;
        if (!groupId || !action) return;
        this.invalidateGroup(groupId);
        const raw = payload._data || {};
        // Prefer the phone-number form: blacklist/whitelist entries are phone numbers
        const participants: string[] = (payload.participants || [])
          .map((p: any) => fromWahaChatId(p?.pn || p?.id))
          .filter(Boolean);
        if (participants.length === 0) return;
        const author = stripDevice(raw.SenderPN) || stripDevice(raw.Sender) || '';
        this.ev.emit('group-participants.update', { id: groupId, author, participants, action });
        return;
      }

      case 'group.v2.participants.join-request': {
        const groupId = payload.group?.id;
        const requesterId = payload.requesterId;
        if (!groupId || !requesterId) return;
        const original = fromWahaChatId(requesterId);
        const pn = fromWahaChatId(payload.requesterPn);
        if (original.endsWith('@lid') && pn) this.lidToPn.set(original, pn);
        this.rememberJoinRequest(groupId, requesterId, original, pn);
        this.invalidateGroup(groupId);
        const raw = payload._data || {};
        this.ev.emit('group.join-request', {
          id: groupId,
          author: stripDevice(raw.SenderPN) || stripDevice(raw.Sender) || pn || original,
          participant: pn || original,
          action: String(payload.action || ''),
          method: payload.requestMethod || undefined,
        });
        return;
      }

      case 'group.v2.update':
      case 'group.v2.join':
      case 'group.v2.leave': {
        const groupId = payload.group?.id;
        if (groupId) this.invalidateGroup(groupId);
        return;
      }

      default:
        return;
    }
  }

  end(_error?: unknown): void {
    // WAHA owns the WhatsApp connection; there is nothing to close here.
  }
}

export { WahaError };
