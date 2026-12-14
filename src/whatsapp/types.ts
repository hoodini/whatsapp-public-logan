/**
 * WhatsApp types used across the bot.
 *
 * The WhatsApp layer is WAHA (GOWS engine). Feature code (spam detection,
 * Shabbat lock, summaries, ...) only sees these types and the WhatsAppClient
 * interface below - never WAHA's HTTP API directly.
 */

/** A WhatsApp message body: plain protobuf fields (conversation, extendedTextMessage, imageMessage, ...). */
export type WAMessageContent = { [key: string]: any };

export interface WAMessageKey {
  remoteJid?: string | null;
  fromMe?: boolean | null;
  id?: string | null;
  /** Group sender in the form WhatsApp addressed the message with (usually a LID). */
  participant?: string | null;
  /** Group sender's phone-number JID, when WhatsApp provided it. */
  participantPn?: string | null;
  /** DM sender's phone-number JID, when WhatsApp provided it. */
  senderPn?: string | null;
  [key: string]: any;
}

export interface WAMessage {
  key: WAMessageKey;
  message?: WAMessageContent | null;
  pushName?: string | null;
  messageTimestamp?: number | null;
  [key: string]: any;
}

export interface GroupParticipant {
  /** Identifier in the group's addressing mode (a LID in LID-addressed groups). */
  id: string;
  /** Phone-number JID, when known. */
  jid?: string;
  phoneNumber?: string;
  lid?: string;
  admin?: 'admin' | 'superadmin' | null;
  notify?: string;
  [key: string]: any;
}

export interface GroupMetadata {
  id: string;
  subject: string;
  owner?: string;
  participants: GroupParticipant[];
  /** true when only admins can send messages. */
  announce?: boolean;
  /** true when only admins can edit group info. */
  restrict?: boolean;
  joinApprovalMode?: boolean;
  size?: number;
  desc?: string;
  addressingMode?: string;
  [key: string]: any;
}

export interface WAEventMap {
  'messages.upsert': { messages: WAMessage[]; type: 'notify' | 'append' };
  'group-participants.update': { id: string; author: string; participants: string[]; action: string };
  'group.join-request': { id: string; author: string; participant: string; action: string; method?: string };
}

export interface WAEventEmitter {
  on<K extends keyof WAEventMap>(event: K, listener: (arg: WAEventMap[K]) => void | Promise<void>): void;
  off<K extends keyof WAEventMap>(event: K, listener: (arg: WAEventMap[K]) => void | Promise<void>): void;
  removeAllListeners(event?: keyof WAEventMap): void;
  emit<K extends keyof WAEventMap>(event: K, arg: WAEventMap[K]): void;
}

export interface ParticipantUpdateResult {
  jid: string;
  /** '200' on success, otherwise the WhatsApp error code (e.g. '403', '409'). */
  status: string;
  content?: any;
}

export interface SendOptions {
  /** Message being replied to. */
  quoted?: WAMessage | null;
  [key: string]: any;
}

/**
 * Everything the bot does on WhatsApp, implemented by WahaClient on top of WAHA.
 */
export interface WhatsAppClient {
  user: { id: string; lid?: string; name?: string } | undefined;
  ev: WAEventEmitter;

  sendMessage(jid: string, content: any, options?: SendOptions): Promise<WAMessage | undefined>;
  sendPresenceUpdate(type: 'available' | 'unavailable' | 'composing' | 'recording' | 'paused', jid?: string): Promise<void>;
  presenceSubscribe(jid: string): Promise<void>;

  groupMetadata(jid: string): Promise<GroupMetadata>;
  groupParticipantsUpdate(jid: string, participants: string[], action: 'add' | 'remove' | 'promote' | 'demote'): Promise<ParticipantUpdateResult[]>;
  groupSettingUpdate(jid: string, setting: 'announcement' | 'not_announcement' | 'locked' | 'unlocked'): Promise<void>;
  groupInviteCode(jid: string): Promise<string | undefined>;
  groupRequestParticipantsList(jid: string): Promise<Array<{ jid: string; [key: string]: any }>>;
  groupRequestParticipantsUpdate(jid: string, participants: string[], action: 'approve' | 'reject'): Promise<ParticipantUpdateResult[]>;

  profilePictureUrl(jid: string, type?: 'preview' | 'image'): Promise<string | undefined>;
  onWhatsApp(...phones: string[]): Promise<Array<{ exists: boolean; jid: string; lid?: string }>>;
  /** Not available in the WAHA GOWS engine - always rejects. */
  updateBlockStatus(jid: string, action: 'block' | 'unblock'): Promise<void>;
  newsletterMetadata(type: 'invite' | 'jid', key: string): Promise<any>;

  /** Messages WAHA has stored for a chat, newest first, in the same shape as incoming messages. */
  fetchStoredMessages(chatId: string, opts?: { limit?: number; fromTimestamp?: number; toTimestamp?: number }): Promise<WAMessage[]>;

  end(error?: unknown): void;
}
