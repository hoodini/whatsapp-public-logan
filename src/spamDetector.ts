import { WhatsAppClient, GroupMetadata, WAMessage, WAMessageKey } from './whatsapp';
import { scanImageForQrCodes, messageHasImage } from './utils/qr-scanner';
import * as fs from 'fs';
import * as path from 'path';
import { ALLOWED_GROUPS } from './config';
import { isCurrentlyShabbat, areGroupsAlreadyLocked } from './shabbatLocker';
import {
  isRemovalEnforced,
  addToBlacklist,
  blockUser,
  sweepAllGroupsForBlacklisted,
  getCorrelationBoost,
  logRemovalEvent,
  isWhitelistedId,
  normalizeId,
} from './blacklist';

// Configuration
const SPAM_DETECTION_ENABLED = process.env.SPAM_DETECTION_ENABLED === 'true';
const SPAM_WHITELIST = (process.env.SPAM_WHITELIST || '').split(',').filter(Boolean);
const SPAM_ADMIN_NOTIFY = (process.env.SPAM_ADMIN_NOTIFY || process.env.SPAM_WHITELIST || '').split(',').filter(Boolean);
const GROQ_API_URL = 'https://api.groq.com/openai/v1/chat/completions';
const GROQ_SPAM_MODEL = 'openai/gpt-oss-20b'; // Small/fast model to conserve tokens

// Warning tracking: user -> { count, lastWarningTime }
const warningTracker = new Map<string, { count: number; lastWarningTime: number }>();
const WARNING_WINDOW_MS = 24 * 60 * 60 * 1000; // 24 hours

// WhatsApp group link pattern (also matches the /invite/ form)
const WHATSAPP_GROUP_LINK_REGEX = /chat\.whatsapp\.com\/(?:invite\/)?([A-Za-z0-9]{20,})/gi;

// STRICT MODE (default ON): ANY WhatsApp group invite link from a non-admin,
// non-whitelisted sender = immediate delete + remove + blacklist + block.
// Set SPAM_STRICT_GROUP_LINKS=false to fall back to the older heuristics.
const STRICT_GROUP_LINKS = process.env.SPAM_STRICT_GROUP_LINKS !== 'false';

// High-confidence spam signals (used as pre-filter before LLM)
const PROMO_SIGNALS = [
  // Hebrew recruitment phrases (imperative & invitation forms)
  'הצטרפו לקבוצה', 'בואו לקבוצה', 'הצטרפו עכשיו', 'הרשמו עכשיו',
  'מוזמנים להצטרף', 'מוזמנים להירשם', 'מוזמנות להצטרף',
  'אתם מוזמנים', 'אתן מוזמנות',
  'להצטרף לקבוצה', 'להצטרף וללמוד', 'להצטרף בחינם',
  'קבוצה לשיתוף', 'קבוצה ללמידה', 'קבוצה חדשה',
  // Hebrew scam/promo language
  'רווח מובטח', 'הכנסה פסיבית', 'השקעה בטוחה', 'מבצע מטורף',
  'בחינם', 'ללא עלות', 'רווחים מהירים',
  // English
  'join our group', 'join now', 'free money', 'guaranteed profit',
  'passive income', 'limited time offer', 'act now',
  'join for free', 'free signals', 'join the group',
];

// "We opened / created a group" - the announcement half of external-group
// recruitment. These phrases have no legitimate use from a non-admin member:
// nobody announces a brand-new WhatsApp group here except to siphon members.
// Deliberately link-independent - the invite may arrive as a QR image, a
// phone number, a Telegram handle, or nothing at all.
const EXTERNAL_GROUP_CREATION_SIGNALS = [
  // Hebrew - opened/created, singular & plural, group/channel, with & without smichut
  'פתחנו קבוצה', 'פתחתי קבוצה', 'פתחנו קבוצת', 'פתחתי קבוצת',
  'הקמנו קבוצה', 'הקמתי קבוצה', 'הקמנו קבוצת', 'הקמתי קבוצת',
  'יצרנו קבוצה', 'יצרתי קבוצה', 'יצרנו קבוצת', 'יצרתי קבוצת',
  'פתחנו ערוץ', 'פתחתי ערוץ', 'הקמנו ערוץ', 'הקמתי ערוץ',
  'פתחנו קהילה', 'הקמנו קהילה',
  'קבוצה חדשה', 'קבוצת וואטסאפ חדשה', 'קבוצת ווטסאפ חדשה', 'ערוץ חדש', 'קהילה חדשה',
  'קבוצה חינמית', 'קבוצת וואטסאפ חינמית', 'קבוצת ווטסאפ חינמית', 'קבוצה בחינם',
  // English
  'we opened a group', 'we created a group', 'i opened a group', 'i created a group',
  'we started a group', 'new whatsapp group', 'new telegram group', 'free whatsapp group',
  'we opened a channel', 'new whatsapp channel',
];

// "Come join" - the call-to-action half. Broad on purpose: it is only ever
// used in combination with another leg (group-creation or investment topic).
const JOIN_INVITE_SIGNALS = [
  'מוזמנים להצטרף', 'מוזמנות להצטרף', 'מוזמנים להירשם', 'מוזמנות להירשם',
  'כולם מוזמנים', 'כולן מוזמנות', 'אתם מוזמנים', 'אתן מוזמנות',
  'בואו להצטרף', 'בואו לקבוצה', 'הצטרפו', 'להצטרף',
  'תצטרפו', 'הירשמו', 'להירשם',
  // English kept to multi-word forms only: bare "join"/"new group" collide
  // with SQL joins and pandas groupby in a machine-learning group.
  'join us', 'join now', 'join the group', 'join our', 'join for free',
  'everyone is welcome', 'welcome to join', 'feel free to join',
];

// Caption phrases that point at an attached image as the way in - the
// tell-tale of QR-code delivery even before the QR itself is decoded.
const QR_DELIVERY_SIGNALS = [
  'סרקו', 'סרוק', 'סריקה', 'לסרוק', 'ברקוד', 'בר קוד',
  'קוד qr', 'qr', 'הקוד בתמונה', 'הלינק בתמונה', 'הקישור בתמונה',
  'בתמונה המצורפת', 'תמונה מצורפת', 'לחצו על התמונה',
  'scan the code', 'scan the qr', 'scan qr', 'qr code', 'link in the image',
];

// Recruitment-specific signals that combined with a group link = definite spam
// These are phrases that only appear when someone is recruiting for another group
const RECRUITMENT_SIGNALS = [
  'מוזמנים להצטרף', 'מוזמנות להצטרף', 'מוזמנים להירשם',
  'בואו להצטרף', 'הצטרפו לקבוצה', 'בואו לקבוצה',
  'אתם מוזמנים', 'אתן מוזמנות',
  'להצטרף לקבוצה', 'join our group', 'join the group',
  'join now', 'join for free',
];

// Stock/investment recruitment signals (Hebrew + English).
// Combined with a WhatsApp group link AND a suspicious sender prefix = immediate removal.
const STOCK_INVESTMENT_SIGNALS = [
  // Hebrew
  'מניה', 'מניות', 'השקע', 'השקעה', 'השקעות', 'משקיע', 'משקיעים',
  'בורסה', 'מסחר', 'טריידינג', 'פורקס', 'ניתוח טכני', 'ניתוח פונדמנטלי',
  'תיק השקעות', 'תיק מניות', 'איתותי מסחר', 'איתותים', 'סיגנלים',
  'קריפטו', 'ביטקוין', 'אתריום', 'מטבע דיגיטלי', 'מטבעות דיגיטליים',
  'רווחים', 'תשואה', 'תשואות', 'תשואה גבוהה',
  'נאסד״ק', 'נאסדק', 's&p', 'וול סטריט', 'וולסטריט',
  // English
  'stocks', 'stock market', 'stock tips', 'stock picks',
  'trading', 'trader', 'day trading', 'swing trading',
  'forex', 'nasdaq', 's&p 500', 'wall street',
  'invest', 'investment', 'investments', 'investor', 'portfolio',
  'signals', 'trading signals', 'crypto signals',
  'crypto', 'bitcoin', 'ethereum', 'altcoin',
  'high returns', 'guaranteed returns', 'roi',
];

// Sender phone prefixes that are over-represented in the current spam wave.
// Israeli 055 / 056 / 059 virtual-SIM ranges (spam farms) map to country-code
// forms 97255 / 97256 / 97259, and US numbers from +1 map to a leading "1" in
// JID form.
//
// Measured over 72 spam events (npm run analyze:removals, 2026-08-25):
//   059 -> 21 accounts, 056 -> 16, 055 -> 13. Those three ranges are 93% of
//   all Israeli spam we have ever caught. 055 was missing from this list until
//   the audit, so 13 spammers never got the confidence boost.
// Mainstream carriers (050/052/053/054) are deliberately NOT listed - they
// appear once each and are overwhelmingly real members.
const SUSPICIOUS_SENDER_PREFIXES = ['97255', '97256', '97259', '1'];

function hasStockSignal(text: string): boolean {
  const lower = text.toLowerCase();
  return STOCK_INVESTMENT_SIGNALS.some(s => lower.includes(s.toLowerCase()));
}

function hasExternalGroupCreationSignal(text: string): boolean {
  const lower = text.toLowerCase();
  return EXTERNAL_GROUP_CREATION_SIGNALS.some(s => lower.includes(s.toLowerCase()));
}

function hasJoinInviteSignal(text: string): boolean {
  const lower = text.toLowerCase();
  return JOIN_INVITE_SIGNALS.some(s => lower.includes(s.toLowerCase()));
}

function hasQrDeliverySignal(text: string): boolean {
  const lower = text.toLowerCase();
  return QR_DELIVERY_SIGNALS.some(s => lower.includes(s.toLowerCase()));
}

/**
 * Normalize a sender identifier to a plain phone number for prefix checks.
 * Strips JID suffix, device suffix, and leading '+' so callers can pass
 * any of "+972561234567", "972561234567@s.whatsapp.net", "972561234567:12"
 * and get back "972561234567".
 */
function normalizeSenderPhone(sender: string | null | undefined): string {
  if (!sender) return '';
  return sender
    .replace(/@.*$/, '')     // drop @s.whatsapp.net / @lid
    .replace(/:\d+$/, '')    // drop :device
    .replace(/^\+/, '')      // drop leading +
    .replace(/\D/g, '');     // keep digits only
}

function hasSuspiciousSenderPrefix(senderPhone: string | null | undefined): boolean {
  const phone = normalizeSenderPhone(senderPhone);
  if (!phone) return false;
  // US "1" prefix would match many non-US numbers (e.g. 12-digit LIDs),
  // so we additionally require the classic 11-digit NANP length for "1".
  return SUSPICIOUS_SENDER_PREFIXES.some(prefix => {
    if (prefix === '1') return phone.length === 11 && phone.startsWith('1');
    return phone.startsWith(prefix);
  });
}

function hasGroupLink(text: string): boolean {
  return WHATSAPP_GROUP_LINK_REGEX.test(text);
}

/** Extract every invite code from group links in the text (fresh regex - no lastIndex pitfalls). */
function extractGroupLinkCodes(text: string): string[] {
  const codes: string[] = [];
  const regex = /chat\.whatsapp\.com\/(?:invite\/)?([A-Za-z0-9]{20,})/gi;
  let match;
  while ((match = regex.exec(text)) !== null) {
    codes.push(match[1]);
  }
  return codes;
}

// Own-invite-code cache: sharing the CURRENT group's own link is not spam
const ownInviteCodeCache = new Map<string, { code: string | null; fetchedAt: number }>();
const OWN_CODE_CACHE_TTL_MS = 60 * 60 * 1000; // 1 hour

async function getOwnInviteCode(sock: WhatsAppClient, groupId: string): Promise<string | null> {
  const cached = ownInviteCodeCache.get(groupId);
  if (cached && Date.now() - cached.fetchedAt < OWN_CODE_CACHE_TTL_MS) {
    return cached.code;
  }
  try {
    const code = await sock.groupInviteCode(groupId);
    ownInviteCodeCache.set(groupId, { code: code || null, fetchedAt: Date.now() });
    return code || null;
  } catch {
    // Not admin / fetch failed - cache the failure briefly so we don't hammer
    ownInviteCodeCache.set(groupId, { code: null, fetchedAt: Date.now() });
    return null;
  }
}

/**
 * Invite codes for EVERY monitored group, not just the current one.
 *
 * The audit found two confirmed false positives: members who posted genuine AI
 * news into one community group with a link to a SIBLING community group, and
 * the strict rule removed them as recruiters. Cross-linking our own groups is
 * not recruitment.
 */
async function getFamilyInviteCodes(sock: WhatsAppClient): Promise<Set<string>> {
  const codes = new Set<string>();
  const groupIds = ALLOWED_GROUPS.map(g => g.id).filter(id => id.endsWith('@g.us'));
  await Promise.all(
    groupIds.map(async id => {
      const code = await getOwnInviteCode(sock, id);
      if (code) codes.add(code);
    }),
  );
  return codes;
}

function countPromoSignals(text: string): number {
  const lower = text.toLowerCase();
  return PROMO_SIGNALS.filter(s => lower.includes(s.toLowerCase())).length;
}

function hasRecruitmentSignal(text: string): boolean {
  const lower = text.toLowerCase();
  return RECRUITMENT_SIGNALS.some(s => lower.includes(s.toLowerCase()));
}

/**
 * Pre-filter: decide if this message needs deeper analysis at all.
 * Most messages will be skipped here - saving tokens.
 *
 * IMPORTANT: this gate used to require a WhatsApp group link or 2+ promo
 * signals, which let QR-code recruitment through untouched ("we opened a free
 * group about stocks, everyone is welcome!" + a QR image scores exactly one
 * promo signal and zero links). The gate is now link-independent.
 */
function needsLlmCheck(text: string, hasImage: boolean): { needs: boolean; reason: string } {
  // Reset regex lastIndex since it's global
  WHATSAPP_GROUP_LINK_REGEX.lastIndex = 0;
  const hasLink = hasGroupLink(text);
  WHATSAPP_GROUP_LINK_REGEX.lastIndex = 0;

  const promoCount = countPromoSignals(text);

  // WhatsApp group link = always check
  if (hasLink) {
    return { needs: true, reason: 'contains_group_link' };
  }

  // Announcing an external group/channel = always check, link or no link
  if (hasExternalGroupCreationSignal(text)) {
    return { needs: true, reason: 'external_group_creation_language' };
  }

  // Investment topic + "come join" = recruitment pitch regardless of delivery
  if (hasStockSignal(text) && hasJoinInviteSignal(text)) {
    return { needs: true, reason: 'stock_language_with_join_invite' };
  }

  // An image is a link-delivery channel (QR). Any promo/stock/join signal
  // alongside one is enough to warrant a look.
  if (hasImage && (promoCount >= 1 || hasStockSignal(text) || hasJoinInviteSignal(text) || hasQrDeliverySignal(text))) {
    return { needs: true, reason: 'image_with_promo_signals' };
  }

  // Multiple promo signals without a link = check
  if (promoCount >= 2) {
    return { needs: true, reason: `${promoCount}_promo_signals` };
  }

  // Single signal or none = not suspicious enough
  return { needs: false, reason: 'no_suspicious_signals' };
}

/**
 * LLM-based spam classification using Groq
 */
async function classifyWithLlm(
  text: string,
  groupName: string,
  mediaNote: string = '',
): Promise<{
  isSpam: boolean;
  confidence: number;
  reason: string;
}> {
  const groqApiKey = process.env.GROQ_API_KEY;
  if (!groqApiKey) {
    console.log(`[${new Date().toISOString()}] [Spam] No GROQ_API_KEY - falling back to conservative check`);
    return conservativeFallback(text);
  }

  const prompt = `You are a spam classifier for a Hebrew-speaking WhatsApp community group called "${groupName}".

Analyze this message and determine if it's SPAM or LEGITIMATE.

SPAM examples:
- Promoting external WhatsApp groups - BY ANY DELIVERY METHOD: an invite link,
  a QR-code image, a phone number to DM, a Telegram/Discord handle, or "scan
  the attached image". The delivery method does not matter; the recruitment does.
- Announcing that the sender opened/created a new group or channel and inviting
  people to join it ("we opened a free group about stocks, everyone is welcome")
- Unsolicited advertising or promotions
- Scam messages (fake investments, get-rich-quick schemes)
- Mass-sent promotional content

LEGITIMATE examples (NOT spam):
- Discussing crypto/bitcoin/investments as a conversation topic
- Sharing a relevant link in context of a discussion
- Asking about loans, mortgages, credit cards normally
- Job postings in a jobs group
- Sharing a related community group link that admins approved
- Normal conversation that happens to mention financial terms

Reply with ONLY a JSON object, no other text:
{"spam": true/false, "confidence": 0.0-1.0, "reason": "brief explanation"}
${mediaNote}
Message to classify:
"""
${text.substring(0, 500)}
"""`;

  try {
    const response = await fetch(GROQ_API_URL, {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${groqApiKey}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        model: GROQ_SPAM_MODEL,
        messages: [{ role: 'user', content: prompt }],
        max_tokens: 100,
        temperature: 0.1
      })
    });

    if (!response.ok) {
      console.error(`[${new Date().toISOString()}] [Spam] Groq API error: ${response.status}`);
      return conservativeFallback(text);
    }

    const data = await response.json() as { choices: Array<{ message: { content: string } }> };
    const content = data.choices?.[0]?.message?.content?.trim();

    if (!content) {
      return conservativeFallback(text);
    }

    // Parse JSON from response (handle markdown code blocks)
    const jsonMatch = content.match(/\{[\s\S]*?\}/);
    if (!jsonMatch) {
      console.error(`[${new Date().toISOString()}] [Spam] Could not parse LLM response: ${content}`);
      return conservativeFallback(text);
    }

    const parsed = JSON.parse(jsonMatch[0]);
    return {
      isSpam: parsed.spam === true,
      confidence: typeof parsed.confidence === 'number' ? parsed.confidence : 0.5,
      reason: parsed.reason || 'unknown'
    };
  } catch (error) {
    console.error(`[${new Date().toISOString()}] [Spam] LLM classification failed:`, error);
    return conservativeFallback(text);
  }
}

/**
 * Conservative fallback when LLM is unavailable.
 * Only flags messages with group links + promo signals (very high confidence).
 */
function conservativeFallback(text: string): { isSpam: boolean; confidence: number; reason: string } {
  WHATSAPP_GROUP_LINK_REGEX.lastIndex = 0;
  const hasLink = hasGroupLink(text);
  WHATSAPP_GROUP_LINK_REGEX.lastIndex = 0;
  const promoCount = countPromoSignals(text);

  if (hasLink && promoCount >= 1) {
    return { isSpam: true, confidence: 0.85, reason: 'group_link_with_promo_signals (fallback)' };
  }

  // Without LLM, don't flag anything else - better to miss spam than remove legit users
  return { isSpam: false, confidence: 0, reason: 'fallback_pass' };
}

/**
 * Admin check that survives JID/LID form mismatches: compares digit-normalized
 * identifiers against every identifier form the participant record exposes
 * (id, and the alternate jid/lid fields populated in LID groups).
 */
async function isGroupAdmin(sock: WhatsAppClient, groupId: string, senderIds: Array<string | null | undefined>): Promise<boolean> {
  try {
    const metadata: GroupMetadata = await sock.groupMetadata(groupId);
    const senderDigits = senderIds.map(id => normalizeId(id)).filter(Boolean);
    if (senderDigits.length === 0) return false;
    // LID-mode metadata can list the same user twice (phone row + lid row)
    // with the admin flag on only one - accept ANY matching row that has it
    const rows = metadata.participants.filter(p => {
      const participantDigits = [p.id, (p as any).jid, (p as any).lid, (p as any).phoneNumber]
        .map(id => normalizeId(id))
        .filter(Boolean);
      return participantDigits.some(d => senderDigits.includes(d));
    });
    return rows.some(p => p.admin === 'admin' || p.admin === 'superadmin');
  } catch (error) {
    console.error(`[${new Date().toISOString()}] [Spam] Failed to check admin status:`, error);
    return false;
  }
}

async function deleteMessage(sock: WhatsAppClient, groupId: string, messageKey: WAMessageKey): Promise<boolean> {
  try {
    await sock.sendMessage(groupId, { delete: messageKey });
    console.log(`[${new Date().toISOString()}] [Spam] Message deleted from ${groupId}`);
    return true;
  } catch (error) {
    console.error(`[${new Date().toISOString()}] [Spam] Failed to delete message:`, error);
    return false;
  }
}

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

/** Single removal attempt against one identifier form. */
async function tryRemove(
  sock: WhatsAppClient,
  groupId: string,
  participantJid: string,
  groupName: string,
): Promise<{ ok: boolean; detail: string }> {
  try {
    // The call resolves even when the server rejects the removal - the
    // per-participant status in the result array is the real outcome
    const results = await sock.groupParticipantsUpdate(groupId, [participantJid], 'remove');
    const status = Array.isArray(results) && results.length > 0 ? String((results[0] as any).status ?? '') : '';
    if (status && status !== '200') {
      return { ok: false, detail: `status ${status}` };
    }
    console.log(`[${new Date().toISOString()}] [Spam] Removed ${participantJid} from ${groupName}`);
    return { ok: true, detail: 'ok' };
  } catch (error) {
    return { ok: false, detail: (error as Error).message || String(error) };
  }
}

/**
 * Remove a spammer, retrying across identifier forms and transient failures.
 *
 * The audit (npm run analyze:removals) found 7 spammers whose message was
 * deleted but who STAYED IN THE GROUP - single-shot removals lost to
 * "status 404", "Timed Out" and "Connection Closed". 404 in particular means
 * the server did not recognise that identifier form, which the phone-JID
 * fallback fixes; the timeouts just needed a second try.
 */
async function removeUserFromGroup(
  sock: WhatsAppClient,
  groupId: string,
  participantJid: string,
  groupName: string,
  alternateJid?: string | null,
): Promise<boolean> {
  // Try each distinct identifier form; a LID that 404s often succeeds as a phone JID
  const candidates = [participantJid, alternateJid].filter(
    (jid, i, all): jid is string => !!jid && all.indexOf(jid) === i,
  );

  const failures: string[] = [];
  for (let attempt = 1; attempt <= 3; attempt++) {
    for (const jid of candidates) {
      const { ok, detail } = await tryRemove(sock, groupId, jid, groupName);
      if (ok) return true;
      failures.push(`attempt ${attempt} as ${jid}: ${detail}`);
      console.error(
        `[${new Date().toISOString()}] [Spam] Removal attempt ${attempt} of ${jid} failed (${detail})`,
      );
    }
    if (attempt < 3) await sleep(attempt * 1500); // 1.5s, then 3s
  }

  console.error(
    `[${new Date().toISOString()}] [Spam] GAVE UP removing ${participantJid} from ${groupName} - ${failures.join(' | ')}`,
  );
  return false;
}

const ENFORCEMENT_RETRY_DELAY_MS = 30_000;
const ENFORCEMENT_RETRY_ATTEMPTS = 10;

/**
 * Retry a delete/remove that failed because the socket died mid-handling.
 *
 * Every attempt fetches a FRESH socket - the one handleSpamMessage held is
 * dead after a reconnect (held references die on routine reconnects, see the
 * blacklist re-add lessons). Waits for a stable connection, so a 440
 * reconnect storm only delays enforcement instead of cancelling it.
 */
function scheduleEnforcementRetry(
  groupId: string,
  groupName: string,
  messageKey: WAMessageKey,
  participantJid: string,
  senderPhoneJid: string | null,
  needDelete: boolean,
  needRemove: boolean,
): void {
  let pendingDelete = needDelete;
  let pendingRemove = needRemove;
  console.log(
    `[${new Date().toISOString()}] [Spam] Enforcement incomplete for ${participantJid} in ${groupName} ` +
    `(delete pending: ${pendingDelete}, remove pending: ${pendingRemove}) - retrying in background`,
  );

  (async () => {
    const { getSocket, isStable } = await import('./connection');
    for (let attempt = 1; attempt <= ENFORCEMENT_RETRY_ATTEMPTS; attempt++) {
      await sleep(ENFORCEMENT_RETRY_DELAY_MS);
      const sock = getSocket();
      if (!sock || !isStable()) continue;

      if (pendingDelete && await deleteMessage(sock, groupId, messageKey)) {
        pendingDelete = false;
      }
      if (pendingRemove && await removeUserFromGroup(sock, groupId, participantJid, groupName, senderPhoneJid)) {
        pendingRemove = false;
        logRemovalEvent({ type: 'spam_removal', groupId, groupName, participant: participantJid, detail: `retry #${attempt}` });
        sweepAllGroupsForBlacklisted(sock, `spam removal retry in ${groupName}`).catch(err =>
          console.error(`[${new Date().toISOString()}] [Spam] Background sweep failed:`, err)
        );
      }
      if (!pendingDelete && !pendingRemove) {
        console.log(`[${new Date().toISOString()}] [Spam] Enforcement retry #${attempt} completed for ${participantJid} in ${groupName}`);
        return;
      }
    }
    console.error(
      `[${new Date().toISOString()}] [Spam] ENFORCEMENT RETRY GAVE UP for ${participantJid} in ${groupName} ` +
      `(delete pending: ${pendingDelete}, remove pending: ${pendingRemove})`,
    );
  })().catch(err => console.error(`[${new Date().toISOString()}] [Spam] Enforcement retry crashed:`, err));
}

async function sendWarning(sock: WhatsAppClient, groupId: string, participantJid: string, reason: string): Promise<void> {
  // Respect Shabbat - don't send warning messages during Shabbat
  if (isCurrentlyShabbat() || areGroupsAlreadyLocked()) {
    console.log(`[${new Date().toISOString()}] [Spam] Shabbat active - skipping warning message`);
    return;
  }

  try {
    const mentionTag = `@${participantJid.replace('@s.whatsapp.net', '')}`;
    await sock.sendMessage(groupId, {
      text: `⚠️ ${mentionTag} ההודעה שלך נמחקה.\nסיבה: ${reason}\n\nאם זו טעות, פנה לאדמין של הקבוצה. אזהרה נוספת תוביל להסרה מהקבוצה.`,
      mentions: [participantJid]
    });
  } catch (error) {
    console.error(`[${new Date().toISOString()}] [Spam] Failed to send warning:`, error);
  }
}

async function notifyAdmins(
  sock: WhatsAppClient,
  action: 'warning' | 'removal',
  groupName: string,
  participantJid: string,
  reason: string,
  confidence: number,
  messagePreview: string | null,
  outcome?: { deleted: boolean; removed: boolean; blacklisted: boolean; blocked: boolean }
): Promise<void> {
  if (SPAM_ADMIN_NOTIFY.length === 0) return;

  // Respect Shabbat
  if (isCurrentlyShabbat() || areGroupsAlreadyLocked()) {
    console.log(`[${new Date().toISOString()}] [Spam] Shabbat active - skipping admin notification`);
    return;
  }

  const senderPhone = participantJid.replace('@s.whatsapp.net', '');
  const actionHebrew = action === 'removal' ? 'הוסר מהקבוצה' : 'קיבל אזהרה';
  const preview = messagePreview ? messagePreview.substring(0, 150) : 'N/A';

  // Enforcement steps are reported individually. A step that silently returns
  // false must stay visible - blocking failed on 64/64 removals for five weeks
  // before an audit caught it, precisely because nothing ever surfaced it.
  const mark = (ok: boolean) => (ok ? '✅' : '❌');
  const outcomeLines = outcome
    ? [
        ``,
        `*אכיפה:*`,
        `${mark(outcome.deleted)} מחיקת ההודעה`,
        `${mark(outcome.removed)} הסרה מהקבוצה`,
        `${mark(outcome.blacklisted)} רשימה שחורה`,
        `${mark(outcome.blocked)} חסימה בוואטסאפ`,
      ]
    : [];

  const notification = [
    `🛡️ *דוח ספאם - ${groupName}*`,
    ``,
    `*פעולה:* ${actionHebrew}`,
    `*משתמש:* ${senderPhone}`,
    `*סיבה:* ${reason}`,
    `*ביטחון:* ${Math.round(confidence * 100)}%`,
    `*תצוגה מקדימה:* ${preview}`,
    ...outcomeLines,
  ].join('\n');

  for (const adminPhone of SPAM_ADMIN_NOTIFY) {
    try {
      const adminJid = adminPhone.includes('@') ? adminPhone : `${adminPhone}@s.whatsapp.net`;
      await sock.sendMessage(adminJid, { text: notification });
    } catch (error) {
      console.error(`[${new Date().toISOString()}] [Spam] Failed to notify admin ${adminPhone}:`, error);
    }
  }
}

function getGroupName(groupId: string): string {
  const group = ALLOWED_GROUPS.find(g => g.id === groupId);
  return group?.name || groupId;
}

function getWarningCount(participantJid: string): number {
  const record = warningTracker.get(participantJid);
  if (!record) return 0;

  // Reset if outside the warning window
  if (Date.now() - record.lastWarningTime > WARNING_WINDOW_MS) {
    warningTracker.delete(participantJid);
    return 0;
  }

  return record.count;
}

function addWarning(participantJid: string): number {
  const current = getWarningCount(participantJid);
  const newCount = current + 1;
  warningTracker.set(participantJid, { count: newCount, lastWarningTime: Date.now() });
  return newCount;
}

export interface SpamCheckResult {
  isSpam: boolean;
  reason: string | null;
  matchedContent: string | null;
  confidence: number;
}

export interface SpamAction {
  messageDeleted: boolean;
  userRemoved: boolean;
  userWarned: boolean;
  skippedReason: string | null;
}

/**
 * Persist a spam-event report to reports/spam/ (the durable "report" record)
 * so removals are never again lost to log rotation.
 */
function persistSpamReport(report: {
  groupId: string;
  groupName: string;
  participantJid: string;
  senderPhoneJid: string | null;
  reason: string;
  confidence: number;
  messagePreview: string | null;
  actions: { deleted: boolean; removed: boolean; blacklisted: boolean; blocked: boolean };
}): void {
  try {
    const dir = path.join(process.cwd(), 'reports', 'spam');
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
    const filename = `spam-event-${new Date().toISOString().replace(/[:.]/g, '-')}.json`;
    fs.writeFileSync(
      path.join(dir, filename),
      JSON.stringify({ timestamp: new Date().toISOString(), ...report }, null, 2),
      'utf-8'
    );
  } catch (error) {
    console.error(`[${new Date().toISOString()}] [Spam] Failed to persist spam report:`, error);
  }
}

/**
 * Full enforcement for a removed spammer: blacklist them, block them, and
 * sweep every other monitored group so they are removed everywhere at once.
 */
async function blacklistAndEnforce(
  sock: WhatsAppClient,
  participantJid: string,
  senderPhoneJid: string | null,
  groupId: string,
  groupName: string,
  reason: string,
  evidence: string | null
): Promise<{ blacklisted: boolean; blocked: boolean }> {
  const source = reason.startsWith('group_link') ? 'group_link_violation' as const : 'spam_removal' as const;
  const { entry } = addToBlacklist({
    jid: participantJid,
    phoneJid: senderPhoneJid,
    source,
    reason,
    evidence,
    confirmedRemovalGroupId: groupId,
    confirmedRemovalGroupName: groupName,
  });

  // addToBlacklist refuses whitelisted/invalid users - never block or sweep those
  if (!entry) {
    console.log(`[${new Date().toISOString()}] [Spam] Blacklist refused ${participantJid} (whitelisted/invalid) - skipping block & sweep`);
    return { blacklisted: false, blocked: false };
  }

  // Block every known identifier form in one call - blockUser now normalises,
  // resolves the canonical JID through onWhatsApp(), and reports WHY it failed.
  const blockResult = await blockUser(sock, senderPhoneJid, participantJid);
  const blocked = blockResult.blocked;
  if (!blocked) {
    console.error(
      `[${new Date().toISOString()}] [Spam] BLOCK FAILED for ${participantJid} (${senderPhoneJid || 'no phone'}): ${blockResult.lastError} | tried: ${blockResult.attempts.join(' | ') || 'nothing'}`,
    );
  }

  // Cross-group sweep in the background - removes this user (and any other
  // blacklisted stragglers) from every other monitored group.
  sweepAllGroupsForBlacklisted(sock, `spam removal in ${groupName}`).catch(err =>
    console.error(`[${new Date().toISOString()}] [Spam] Background sweep failed:`, err)
  );

  return { blacklisted: true, blocked };
}

/**
 * Check if a message is spam using LLM context analysis.
 * Pre-filters to avoid unnecessary LLM calls.
 *
 * @param senderPhone Optional sender phone/JID, used to boost confidence when
 *                    the sender matches a known spam-wave prefix (e.g. Israeli
 *                    056 virtual SIMs or +1 US numbers pushing stock groups).
 * @param rawMessage  Optional raw WhatsApp message. When it carries an image,
 *                    any QR code inside it is decoded and its payload is
 *                    analysed alongside the caption - this is what closes the
 *                    "invite link as a QR image" evasion.
 */
export async function checkForSpam(
  text: string,
  groupId: string,
  senderPhone?: string | null,
  senderJid?: string | null,
  sock?: WhatsAppClient,
  rawMessage?: WAMessage,
): Promise<SpamCheckResult> {
  if (!SPAM_DETECTION_ENABLED) {
    return { isSpam: false, reason: null, matchedContent: null, confidence: 0 };
  }

  // Blacklisted sender with STRONG evidence (actual spam history): any
  // message from them is treated as spam on sight. Weak door-rejection-only
  // entries are NOT flagged - they are legitimate members until they spam.
  // Check both identifier forms (phone digits and LID) - the blacklist may
  // know this user under either. (handleSpamMessage still protects
  // admins/whitelisted users.)
  if (isRemovalEnforced(senderPhone) || isRemovalEnforced(senderJid)) {
    console.log(
      `[${new Date().toISOString()}] [Spam] BLACKLISTED sender ${normalizeSenderPhone(senderPhone)} posted a message - flagging for removal`,
    );
    return {
      isSpam: true,
      reason: 'blacklisted_sender (user is on the spam blacklist)',
      matchedContent: text.substring(0, 150),
      confidence: 1.0,
    };
  }

  const hasImage = rawMessage ? messageHasImage(rawMessage) : false;

  // Decode any QR code in an attached image and analyse its payload as if the
  // sender had pasted it as text. Spammers switched to QR images precisely to
  // dodge the link rules below.
  let qrPayloads: string[] = [];
  if (hasImage && rawMessage) {
    qrPayloads = await scanImageForQrCodes(rawMessage);
    if (qrPayloads.length > 0) {
      console.log(
        `[${new Date().toISOString()}] [Spam] QR payload(s) decoded from image: ${qrPayloads.join(' | ').substring(0, 200)}`,
      );
    }
  }

  // Everything downstream analyses caption + QR payload together.
  const scanText = qrPayloads.length > 0 ? `${text} ${qrPayloads.join(' ')}` : text;

  // Pre-filter: does this message even need checking?
  const preFilter = needsLlmCheck(scanText, hasImage);
  if (!preFilter.needs) {
    return { isSpam: false, reason: null, matchedContent: null, confidence: 0 };
  }

  console.log(`[${new Date().toISOString()}] [Spam] Pre-filter triggered: ${preFilter.reason}`);

  // Evidence trail: keep the caption, and note the QR payload when present.
  const evidence = (qrPayloads.length > 0
    ? `${text.substring(0, 100)} [QR: ${qrPayloads.join(' | ').substring(0, 100)}]`
    : text
  ).substring(0, 200);

  // Fast-path: WhatsApp group link + recruitment language = definite spam, no LLM needed
  WHATSAPP_GROUP_LINK_REGEX.lastIndex = 0;
  const hasLink = hasGroupLink(scanText);
  WHATSAPP_GROUP_LINK_REGEX.lastIndex = 0;
  const linkViaQr = qrPayloads.some(payload => {
    WHATSAPP_GROUP_LINK_REGEX.lastIndex = 0;
    const found = hasGroupLink(payload);
    WHATSAPP_GROUP_LINK_REGEX.lastIndex = 0;
    return found;
  });

  // STRICT RULE: a WhatsApp group invite link from anyone who is not a group
  // admin / whitelisted is spam, full stop. Confidence 0.99 => immediate
  // delete + remove + blacklist + block in handleSpamMessage (admins and
  // whitelisted users are exempted there before any action is taken).
  // Exception: sharing a link to ANY group in this community is not
  // recruitment - not the current group's own link, and not a sibling group's
  // either. Two members were wrongly removed for cross-linking our own groups
  // before this exemption existed.
  if (hasLink && STRICT_GROUP_LINKS) {
    let isFamilyLink = false;
    if (sock) {
      const codes = extractGroupLinkCodes(scanText);
      const familyCodes = await getFamilyInviteCodes(sock);
      isFamilyLink = familyCodes.size > 0 && codes.length > 0 && codes.every(c => familyCodes.has(c));
    }

    if (isFamilyLink) {
      console.log(
        `[${new Date().toISOString()}] [Spam] Group link points at one of our OWN community groups - exempt from strict rule`,
      );
    } else {
      console.log(
        `[${new Date().toISOString()}] [Spam] STRICT: WhatsApp group link from non-admin sender (${normalizeSenderPhone(senderPhone) || 'unknown'}) - immediate removal`,
      );
      return {
        isSpam: true,
        reason: linkViaQr
          ? 'group_link_not_allowed (WhatsApp group invite delivered as a QR-code image - only group admins may share group links)'
          : 'group_link_not_allowed (only group admins may share WhatsApp group links)',
        matchedContent: evidence,
        confidence: 0.99,
      };
    }
  }

  // Fast-path A: stock/investment recruitment from a suspicious sender prefix.
  // Sender-prefix + stock language + WhatsApp group link is a signature of the
  // current 056 / +1 spam wave. Confidence >= 0.9 makes handleSpamMessage()
  // skip the warning and remove the user on the first offense.
  if (hasLink && hasStockSignal(scanText) && hasSuspiciousSenderPrefix(senderPhone)) {
    console.log(
      `[${new Date().toISOString()}] [Spam] FAST-PATH: stock/investment recruitment from suspicious prefix (${normalizeSenderPhone(senderPhone)}) - immediate removal`,
    );
    return {
      isSpam: true,
      reason: 'stock_investment_spam (suspicious sender prefix + stock language + WhatsApp group link)',
      matchedContent: evidence,
      confidence: 0.98,
    };
  }

  // Fast-path B: stock/investment recruitment with a group link, sender unknown.
  // Still very likely spam - treat as high-confidence but not auto-escalating.
  if (hasLink && hasStockSignal(scanText)) {
    console.log(
      `[${new Date().toISOString()}] [Spam] FAST-PATH: stock/investment recruitment + WhatsApp group link - high confidence spam`,
    );
    return {
      isSpam: true,
      reason: 'stock_investment_spam (stock/investment language + WhatsApp group link)',
      matchedContent: evidence,
      confidence: 0.95,
    };
  }

  if (hasLink && hasRecruitmentSignal(scanText)) {
    console.log(`[${new Date().toISOString()}] [Spam] FAST-PATH: Group invite link + recruitment language detected - definite spam`);
    return {
      isSpam: true,
      reason: 'group_recruitment_spam (WhatsApp group link + recruitment language)',
      matchedContent: evidence,
      confidence: 0.95,
    };
  }

  // ---------------------------------------------------------------------
  // LINK-INDEPENDENT RECRUITMENT FAST-PATHS
  //
  // Everything above requires a chat.whatsapp.com link in the text. Spammers
  // moved the invite into a QR image (and will move it to a phone number or a
  // Telegram handle next), so recruitment is now judged on the PITCH, not on
  // the delivery channel. Three legs:
  //   A = "we opened a group/channel"      (EXTERNAL_GROUP_CREATION_SIGNALS)
  //   B = "come join"                       (JOIN_INVITE_SIGNALS)
  //   C = stocks / crypto / investments     (STOCK_INVESTMENT_SIGNALS)
  // Admins and whitelisted users are exempted in handleSpamMessage() before
  // any action is taken, so a real admin announcing a group is never hit.
  // ---------------------------------------------------------------------
  const legCreation = hasExternalGroupCreationSignal(scanText);
  const legJoin = hasJoinInviteSignal(scanText);
  const legStock = hasStockSignal(scanText);
  const legQrDelivery = hasQrDeliverySignal(scanText);

  // Fast-path C: the full investment-recruitment pitch. This is the exact
  // shape of the QR-code wave ("we opened a free WhatsApp group for learning
  // and sharing about stocks, crypto and investments, everyone is welcome!").
  if (legCreation && legJoin && legStock) {
    console.log(
      `[${new Date().toISOString()}] [Spam] FAST-PATH: external group recruitment + investment topic (no link needed) - immediate removal`,
    );
    return {
      isSpam: true,
      reason: 'external_group_recruitment (announced a new group + invited members + stock/crypto/investment pitch)',
      matchedContent: evidence,
      confidence: 0.98,
    };
  }

  // Fast-path D: announcing an external group and inviting people to it.
  // Same policy as the strict link rule - only admins may recruit here.
  if (legCreation && legJoin) {
    console.log(
      `[${new Date().toISOString()}] [Spam] FAST-PATH: external group announcement + join invitation (no link needed) - immediate removal`,
    );
    return {
      isSpam: true,
      reason: 'external_group_recruitment (announced a new group and invited members to join it)',
      matchedContent: evidence,
      confidence: 0.95,
    };
  }

  // Fast-path E: external group announcement where the invite is delivered by
  // an attached image / "scan the code" instead of a link.
  // Note: a bare image is deliberately NOT a leg here - an undecodable image
  // plus the words "new group" is weak evidence, and auto-removal is a heavy
  // outcome. Those cases fall through to the LLM instead. A real QR gets
  // decoded above and lands on the 0.99 strict-link rule anyway.
  if (legCreation && (legQrDelivery || legStock)) {
    console.log(
      `[${new Date().toISOString()}] [Spam] FAST-PATH: external group announcement with image/QR delivery - immediate removal`,
    );
    return {
      isSpam: true,
      reason: 'external_group_recruitment (announced a new group with the invite delivered as an image/QR code)',
      matchedContent: evidence,
      confidence: 0.95,
    };
  }

  // Fast-path F: investment pitch + "come join" delivered with an image or an
  // explicit "scan the code" - recruitment without ever naming a group.
  if (legStock && legJoin && (hasImage || legQrDelivery)) {
    console.log(
      `[${new Date().toISOString()}] [Spam] FAST-PATH: investment recruitment with image/QR delivery - high confidence spam`,
    );
    return {
      isSpam: true,
      reason: 'stock_investment_spam (investment pitch + join invitation delivered as an image/QR code)',
      matchedContent: evidence,
      confidence: 0.93,
    };
  }

  // LLM-based classification for ambiguous cases
  console.log(`[${new Date().toISOString()}] [Spam] Sending to LLM for classification`);
  const groupName = getGroupName(groupId);
  const mediaNote = hasImage
    ? (qrPayloads.length > 0
        ? 'CONTEXT: this message is an IMAGE with a caption, and a QR code decoded from that image is appended to the text below. Treat the QR payload exactly as if it had been pasted as a link.'
        : 'CONTEXT: this message is an IMAGE with a caption. Images are a common way to deliver an invite (QR code, screenshot of a link) while keeping the caption innocent - weigh the caption accordingly.')
    : '';
  const classification = await classifyWithLlm(scanText, groupName, mediaNote);

  console.log(`[${new Date().toISOString()}] [Spam] LLM verdict: spam=${classification.isSpam}, confidence=${classification.confidence}, reason=${classification.reason}`);

  // Prefix correlation: senders sharing a phone prefix with a hot blacklist
  // cluster get their spam confidence boosted ("higher bad points").
  let finalConfidence = classification.confidence;
  if (classification.isSpam) {
    const correlation = getCorrelationBoost(senderPhone);
    if (correlation.boost > 0) {
      finalConfidence = Math.min(0.98, finalConfidence + correlation.boost);
      console.log(
        `[${new Date().toISOString()}] [Spam] Correlation boost +${correlation.boost} (hot prefixes: ${correlation.matches.join(',')}) -> confidence ${finalConfidence}`,
      );
    }
  }

  // Only act on high-confidence spam (>= 0.7)
  if (classification.isSpam && finalConfidence >= 0.7) {
    return {
      isSpam: true,
      reason: classification.reason,
      matchedContent: evidence,
      confidence: finalConfidence,
    };
  }

  return { isSpam: false, reason: null, matchedContent: null, confidence: classification.confidence };
}

/**
 * Handle a spam message with warning escalation:
 * - First offense: delete message + warn user
 * - Second offense (within 24h): delete message + remove user
 */
export async function handleSpamMessage(
  sock: WhatsAppClient,
  groupId: string,
  messageKey: WAMessageKey,
  participantJid: string,
  spamReason: string,
  matchedContent: string | null,
  confidence: number,
  senderPhoneJid?: string | null
): Promise<SpamAction> {
  const groupName = getGroupName(groupId);

  console.log(`[${new Date().toISOString()}] [Spam] Handling spam in ${groupName}`);
  console.log(`[${new Date().toISOString()}] [Spam] Reason: ${spamReason}`);
  console.log(`[${new Date().toISOString()}] [Spam] Confidence: ${confidence}`);
  console.log(`[${new Date().toISOString()}] [Spam] Sender: ${participantJid}`);

  // Check whitelist against BOTH identifier forms (participant may arrive as
  // a LID while SPAM_WHITELIST holds bare phone numbers - senderPhoneJid
  // carries the real phone in that case)
  if (isWhitelistedId(participantJid, senderPhoneJid)) {
    console.log(`[${new Date().toISOString()}] [Spam] User is whitelisted - skipping`);
    return { messageDeleted: false, userRemoved: false, userWarned: false, skippedReason: 'whitelisted' };
  }

  // Check admin (matches any identifier form)
  const isAdmin = await isGroupAdmin(sock, groupId, [participantJid, senderPhoneJid]);
  if (isAdmin) {
    console.log(`[${new Date().toISOString()}] [Spam] User is group admin - skipping`);
    return { messageDeleted: false, userRemoved: false, userWarned: false, skippedReason: 'admin' };
  }

  // Always delete the spam message
  const messageDeleted = await deleteMessage(sock, groupId, messageKey);

  // Warning escalation
  const warningCount = getWarningCount(participantJid);

  // Very high confidence (>= 0.9) = skip warning, remove immediately
  if (confidence >= 0.9) {
    console.log(`[${new Date().toISOString()}] [Spam] Very high confidence (${confidence}) - removing immediately`);
    const userRemoved = await removeUserFromGroup(sock, groupId, participantJid, groupName, senderPhoneJid);

    if (userRemoved) {
      logRemovalEvent({ type: 'spam_removal', groupId, groupName, participant: participantJid, detail: spamReason });
    }
    // Blacklist even when removal failed - the verdict does not depend on the
    // socket. Gating this on userRemoved meant a socket drop mid-handling
    // (2026-10-20, 440 session fight) left the spammer un-blacklisted, still
    // in the group, with the message up and nothing ever retrying.
    const enforcement = await blacklistAndEnforce(
      sock, participantJid, senderPhoneJid ?? null, groupId, groupName, spamReason, matchedContent
    );
    const { blacklisted, blocked } = enforcement;
    if (!messageDeleted || !userRemoved) {
      scheduleEnforcementRetry(groupId, groupName, messageKey, participantJid, senderPhoneJid ?? null, !messageDeleted, !userRemoved);
    }

    persistSpamReport({
      groupId, groupName, participantJid,
      senderPhoneJid: senderPhoneJid ?? null,
      reason: spamReason, confidence,
      messagePreview: matchedContent,
      actions: { deleted: messageDeleted, removed: userRemoved, blacklisted, blocked },
    });

    await notifyAdmins(sock, 'removal', groupName, participantJid, spamReason, confidence, matchedContent, {
      deleted: messageDeleted, removed: userRemoved, blacklisted, blocked,
    });
    return { messageDeleted, userRemoved, userWarned: false, skippedReason: null };
  }

  // First offense = warn
  if (warningCount === 0) {
    const newCount = addWarning(participantJid);
    console.log(`[${new Date().toISOString()}] [Spam] First offense - warning user (warning #${newCount})`);
    await sendWarning(sock, groupId, participantJid, spamReason);
    await notifyAdmins(sock, 'warning', groupName, participantJid, spamReason, confidence, matchedContent);
    return { messageDeleted, userRemoved: false, userWarned: true, skippedReason: null };
  }

  // Second+ offense = remove
  console.log(`[${new Date().toISOString()}] [Spam] Repeat offense (warning #${warningCount}) - removing user`);
  const userRemoved = await removeUserFromGroup(sock, groupId, participantJid, groupName, senderPhoneJid);

  if (userRemoved) {
    logRemovalEvent({ type: 'spam_removal', groupId, groupName, participant: participantJid, detail: `repeat offense: ${spamReason}` });
  }
  // Same as the high-confidence path: blacklist regardless, retry what failed
  const enforcement = await blacklistAndEnforce(
    sock, participantJid, senderPhoneJid ?? null, groupId, groupName, spamReason, matchedContent
  );
  const { blacklisted, blocked } = enforcement;
  if (!messageDeleted || !userRemoved) {
    scheduleEnforcementRetry(groupId, groupName, messageKey, participantJid, senderPhoneJid ?? null, !messageDeleted, !userRemoved);
  }

  persistSpamReport({
    groupId, groupName, participantJid,
    senderPhoneJid: senderPhoneJid ?? null,
    reason: spamReason, confidence,
    messagePreview: matchedContent,
    actions: { deleted: messageDeleted, removed: userRemoved, blacklisted, blocked },
  });

  await notifyAdmins(sock, 'removal', groupName, participantJid, spamReason, confidence, matchedContent, {
    deleted: messageDeleted, removed: userRemoved, blacklisted, blocked,
  });
  return { messageDeleted, userRemoved, userWarned: false, skippedReason: null };
}

export function getSpamDetectionStatus(): {
  enabled: boolean;
  whitelistCount: number;
  activeWarnings: number;
} {
  return {
    enabled: SPAM_DETECTION_ENABLED,
    whitelistCount: SPAM_WHITELIST.length,
    activeWarnings: warningTracker.size,
  };
}

export function isSpamDetectionEnabled(): boolean {
  return SPAM_DETECTION_ENABLED;
}
