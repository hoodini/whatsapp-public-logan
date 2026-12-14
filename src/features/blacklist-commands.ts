/**
 * Blacklist management via WhatsApp chat - DETERMINISTIC command layer.
 *
 * Why this exists: admin requests like "תסיר את X מהרשימה השחורה" used to fall
 * through to the LLM, which happily answered "בסדר, הסרתי" without any ability
 * to actually touch the blacklist. This layer runs BEFORE the LLM, parses the
 * command with plain regexes, executes it against src/blacklist.ts, and replies
 * with the REAL result. If an authorized admin mentions the blacklist but the
 * command doesn't parse, we reply with usage help - the message never reaches
 * the LLM, so it can never fake compliance again.
 *
 * Authorization (side effects are impossible for anyone else):
 *   1. The hardcoded authorized admin (same number as agent-triggers).
 *   2. Extra phone numbers in BLACKLIST_ADMINS (comma-separated, optional).
 *   3. In groups only: an actual admin of THAT group (any-row LID semantics).
 * Everyone else falls through to the normal chat flow with zero side effects.
 */

import { WhatsAppClient, GroupMetadata, WAMessageKey } from '../whatsapp';
import {
  addToBlacklist,
  removeFromBlacklist,
  getBlacklistEntry,
  getAllBlacklistEntries,
  getBlacklistStats,
  normalizeId,
  unblockUser,
  sweepAllGroupsForBlacklisted,
} from '../blacklist';
import { isAuthorizedAdmin } from '../utils/agent-triggers';
import { getBotJid, getBotLid, isStable } from '../connection';

type MessageKey = WAMessageKey;

export interface BlacklistCommandContext {
  chatId: string;
  /** Digits form of the sender (phone or LID) as extracted by messageHandler */
  senderNumber: string;
  /** Raw participant JID (may be @lid) - null in DMs */
  senderJid?: string | null;
  /** Phone-JID of the sender when WhatsApp provides it (key.participantPn) */
  senderPn?: string | null;
  text: string;
  mentionedJids?: string[] | null;
  /** Participant JID of the quoted message, when the command is a reply */
  replyToParticipant?: string | null;
  messageKey?: MessageKey;
}

function log(msg: string): void {
  console.log(`[${new Date().toISOString()}] [BlacklistCmd] ${msg}`);
}

// ============================================
// Parsing
// ============================================

/** Does the message talk about the blacklist at all? ("חסימה" covers phrasing
 *  like "תסיר לו את החסימה" that doesn't name the list explicitly) */
const BLACKLIST_KEYWORD = /(רשימה\s*ה?שחורה|לרשימה\s*השחורה|מהרשימה\s*השחורה|רשימת\s*ה?חסומים|בלאק\s*ליסט|black\s*-?\s*list|blacklist|חסימה)/i;

const REMOVE_INTENT = /(הסר|תסיר|הסירי|תוריד|הורד|מחק|תמחק|שחרר|תשחרר|un-?blacklist|remove|delete|release)/i;
const ADD_INTENT = /(הוסף|תוסיף|הכנס|תכניס|צרף|תצרף|חסום|תחסום|\badd\b|\bblock\b)/i;
const CHECK_INTENT = /(בדוק|תבדוק|\bcheck\b|האם .* (נמצא|קיים|חסום))/i;
const LIST_INTENT = /(הצג|תציג|תראה|הראה|כמה|מי נמצא|מה יש|רשימה מלאה|\blist\b|\bshow\b|\bstatus\b|סטטוס)/i;

type Intent = 'remove' | 'add' | 'check' | 'list' | null;

function detectIntent(text: string): Intent {
  // Remove wins over add: "תסיר את מי שהוספת" should never blacklist anyone
  if (REMOVE_INTENT.test(text)) return 'remove';
  if (ADD_INTENT.test(text)) return 'add';
  if (CHECK_INTENT.test(text)) return 'check';
  if (LIST_INTENT.test(text)) return 'list';
  return null;
}

/** Normalize a phone-looking string: 05X... -> 9725X..., strip punctuation. */
function normalizePhoneCandidate(raw: string): string {
  let digits = raw.replace(/\D/g, '');
  if (digits.startsWith('0') && digits.length >= 9 && digits.length <= 10) {
    digits = '972' + digits.slice(1);
  }
  return digits;
}

function botIdentifiers(): Set<string> {
  const ids = new Set<string>();
  const add = (v: string | null | undefined) => {
    const d = normalizeId(v);
    if (d) ids.add(d);
  };
  add(getBotJid());
  add(getBotLid());
  add(process.env.BOT_PHONE_NUMBER);
  add(process.env.BOT_LID);
  return ids;
}

/**
 * Resolve the target user(s) of the command, in priority order:
 * @mentions (minus the bot), phone numbers written in the text, and finally
 * the author of the quoted message when the command is a reply.
 */
function extractTargets(ctx: BlacklistCommandContext): string[] {
  const bots = botIdentifiers();
  const senderDigits = normalizeId(ctx.senderNumber);
  const targets: string[] = [];
  const seen = new Set<string>();

  const push = (id: string | null | undefined) => {
    const digits = normalizeId(id);
    if (!digits || digits.length < 7) return;
    if (bots.has(digits) || digits === senderDigits) return;
    if (seen.has(digits)) return;
    seen.add(digits);
    targets.push(digits);
  };

  for (const jid of ctx.mentionedJids || []) push(jid);

  const phoneMatches = ctx.text.match(/\+?\d[\d\-\s().]{6,20}\d/g) || [];
  for (const m of phoneMatches) {
    const digits = normalizePhoneCandidate(m);
    if (digits.length >= 8) push(digits);
  }

  if (ctx.replyToParticipant) push(ctx.replyToParticipant);

  return targets;
}

// ============================================
// Authorization
// ============================================

function extraAdmins(): string[] {
  return (process.env.BLACKLIST_ADMINS || '')
    .split(',')
    .map(s => normalizeId(s))
    .filter(Boolean);
}

/** Any-row LID semantics: a sender may appear as multiple participant rows. */
function isGroupAdminJid(metadata: GroupMetadata, ...senderIds: Array<string | null | undefined>): boolean {
  const digits = senderIds.map(id => normalizeId(id)).filter(Boolean);
  if (digits.length === 0) return false;
  return metadata.participants.some(p => {
    const forms = [p.id, (p as any).jid, (p as any).lid, (p as any).phoneNumber]
      .filter(Boolean)
      .map(f => normalizeId(f as string));
    const matches = forms.some(f => digits.includes(f));
    return matches && (p.admin === 'admin' || p.admin === 'superadmin');
  });
}

async function isBlacklistManager(sock: WhatsAppClient, ctx: BlacklistCommandContext): Promise<boolean> {
  const senderDigits = normalizeId(ctx.senderNumber);
  const senderPnDigits = normalizeId(ctx.senderPn);

  if (isAuthorizedAdmin(senderDigits) || isAuthorizedAdmin(senderPnDigits)) return true;

  const extras = extraAdmins();
  if (extras.includes(senderDigits) || (senderPnDigits && extras.includes(senderPnDigits))) return true;

  // In a group: actual admins of that group may manage the blacklist too
  if (ctx.chatId.endsWith('@g.us')) {
    try {
      const metadata = await sock.groupMetadata(ctx.chatId);
      return isGroupAdminJid(metadata, ctx.senderNumber, ctx.senderJid, ctx.senderPn);
    } catch (err) {
      log(`groupMetadata failed for admin check in ${ctx.chatId}: ${err}`);
      return false;
    }
  }

  return false;
}

// ============================================
// Replies
// ============================================

async function reply(sock: WhatsAppClient, ctx: BlacklistCommandContext, text: string): Promise<void> {
  let recipient = ctx.chatId;
  // DMs may arrive on the LID chat - answer on the phone JID like mention-response does
  if (recipient.endsWith('@lid')) {
    const phone = normalizeId(ctx.senderPn) || normalizeId(ctx.senderNumber);
    if (phone && phone.length <= 13) recipient = `${phone}@s.whatsapp.net`;
  }
  await sock.sendMessage(recipient, { text });
  if (ctx.messageKey) {
    try {
      await sock.sendMessage(ctx.chatId, { react: { text: '✅', key: ctx.messageKey } });
    } catch {
      // Non-fatal
    }
  }
}

const USAGE = [
  '🛡️ *ניהול הרשימה השחורה*',
  '',
  'פקודות זמינות (רק למנהלים):',
  '• _הסר מהרשימה השחורה 0501234567_ - הסרה ושחרור חסימה',
  '• _הוסף לרשימה השחורה 0501234567_ - חסימה והרחקה מכל הקבוצות',
  '• _בדוק ברשימה השחורה 0501234567_ - האם המספר חסום',
  '• _הצג רשימה שחורה_ - סטטוס ומספרים אחרונים',
  '',
  'אפשר גם לתייג משתמש או להגיב על הודעה שלו במקום לכתוב מספר.',
].join('\n');

// ============================================
// Command execution
// ============================================

async function executeRemove(sock: WhatsAppClient, ctx: BlacklistCommandContext, targets: string[]): Promise<string> {
  const lines: string[] = [];
  for (const target of targets) {
    const entry = removeFromBlacklist(target);
    if (!entry) {
      lines.push(`ℹ️ ${target} לא נמצא ברשימה השחורה`);
      continue;
    }
    if (isStable()) {
      await unblockUser(sock, entry);
    }
    log(`REMOVED ${entry.key} from blacklist by chat command from ${normalizeId(ctx.senderNumber)}`);
    lines.push(`✅ ${entry.phone || entry.key} הוסר מהרשימה השחורה ושוחרר מחסימה. אפשר להוסיף אותו חזרה לקבוצות - הוא לא יוסר שוב.`);
  }
  return lines.join('\n');
}

async function executeAdd(sock: WhatsAppClient, ctx: BlacklistCommandContext, targets: string[]): Promise<string> {
  const lines: string[] = [];
  let added = false;
  for (const target of targets) {
    const { entry, isNew } = addToBlacklist({
      jid: target,
      source: 'manual',
      reason: `blacklisted by admin ${normalizeId(ctx.senderNumber)} via WhatsApp chat command`,
    });
    if (!entry) {
      lines.push(`⚠️ לא ניתן להוסיף את ${target} (מספר לא תקין או ברשימה הלבנה)`);
      continue;
    }
    added = true;
    log(`ADDED ${entry.key} to blacklist by chat command from ${normalizeId(ctx.senderNumber)}`);
    lines.push(isNew
      ? `⛔ ${entry.phone || entry.key} נוסף לרשימה השחורה - מתחיל סריקה להסרה מכל הקבוצות`
      : `⛔ ${entry.phone || entry.key} כבר היה ברשימה השחורה (העדכון נרשם)`);
  }
  if (added && isStable()) {
    sweepAllGroupsForBlacklisted(sock, 'admin chat command').catch(err =>
      console.error(`[${new Date().toISOString()}] [BlacklistCmd] sweep failed:`, err)
    );
  }
  return lines.join('\n');
}

function executeCheck(targets: string[]): string {
  const lines: string[] = [];
  for (const target of targets) {
    const entry = getBlacklistEntry(target);
    if (!entry) {
      lines.push(`✅ ${target} לא נמצא ברשימה השחורה`);
      continue;
    }
    const reasons = entry.reasons.slice(-2).join('; ') || '-';
    lines.push(`⛔ ${entry.phone || entry.key} נמצא ברשימה השחורה\nסיבות: ${reasons}\nנוסף: ${entry.addedAt.substring(0, 10)} | סיכון: ${entry.riskScore}`);
  }
  return lines.join('\n\n');
}

function executeList(): string {
  const stats = getBlacklistStats();
  const recent = getAllBlacklistEntries()
    .sort((a, b) => (b.updatedAt || '').localeCompare(a.updatedAt || ''))
    .slice(0, 5)
    .map(e => `• ${e.phone || e.key} (${e.sources[e.sources.length - 1] || '-'}, ${(e.updatedAt || e.addedAt).substring(0, 10)})`);
  return [
    `🛡️ *רשימה שחורה: ${stats.total} רשומות*`,
    '',
    'עדכונים אחרונים:',
    ...recent,
    '',
    'להסרה: _הסר מהרשימה השחורה <מספר>_',
  ].join('\n');
}

// ============================================
// Entry point
// ============================================

/**
 * Returns true when the message was a blacklist command from an AUTHORIZED
 * admin and was fully handled (reply already sent). Returns false when the
 * message should continue to the normal chat flow. Never has side effects
 * for unauthorized senders.
 */
export async function tryHandleBlacklistCommand(
  sock: WhatsAppClient | null,
  ctx: BlacklistCommandContext
): Promise<boolean> {
  if (!sock) return false;
  if (!ctx.text || !BLACKLIST_KEYWORD.test(ctx.text)) return false;

  const authorized = await isBlacklistManager(sock, ctx);
  if (!authorized) {
    log(`Ignoring blacklist-keyword message from unauthorized ${normalizeId(ctx.senderNumber)} in ${ctx.chatId}`);
    return false;
  }

  const intent = detectIntent(ctx.text);
  const targets = extractTargets(ctx);
  log(`Admin ${normalizeId(ctx.senderNumber)} intent=${intent} targets=[${targets.join(',')}] in ${ctx.chatId}`);

  try {
    let responseText: string;
    if (intent === 'remove' && targets.length > 0) {
      responseText = await executeRemove(sock, ctx, targets);
    } else if (intent === 'add' && targets.length > 0) {
      responseText = await executeAdd(sock, ctx, targets);
    } else if (intent === 'check' && targets.length > 0) {
      responseText = executeCheck(targets);
    } else if (intent === 'list') {
      responseText = executeList();
    } else if (intent === 'remove' || intent === 'add' || intent === 'check') {
      responseText = `לא זיהיתי איזה מספר ${intent === 'remove' ? 'להסיר' : intent === 'add' ? 'להוסיף' : 'לבדוק'} 🤔\nכתוב מספר טלפון, תייג את המשתמש, או הגב על הודעה שלו.\n\n${USAGE}`;
    } else {
      responseText = USAGE;
    }
    await reply(sock, ctx, responseText);
  } catch (err) {
    console.error(`[${new Date().toISOString()}] [BlacklistCmd] command failed:`, err);
    try {
      await reply(sock, ctx, `❌ הפעולה נכשלה: ${err instanceof Error ? err.message : 'שגיאה לא ידועה'}`);
    } catch {
      // Can't even reply - nothing more to do
    }
  }
  // Handled either way: an admin blacklist request must NEVER fall through to
  // the LLM, which would confidently claim it did things it cannot do.
  return true;
}
