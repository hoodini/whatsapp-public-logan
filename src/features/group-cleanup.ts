/**
 * Group Cleanup - Bot/Inactive Member Removal
 *
 * Scans groups where Logan is admin and removes suspected bot accounts.
 * Detection heuristics:
 *   - No profile picture: +2 points
 *   - Suspicious phone number pattern: +1 point
 *   - Never sent a message in any monitored group: +2 points
 *   - Threshold for removal: 4 (configurable)
 *
 * Safeguards:
 *   - Never removes admins/superadmins
 *   - Never removes whitelisted users
 *   - Never removes during Shabbat
 *   - Sends admin report before/after removals
 */

import { WhatsAppClient, GroupMetadata } from '../whatsapp';
import { ALLOWED_GROUPS, ALLOWED_GROUP_IDS } from '../config';
import { isCurrentlyShabbat, areGroupsAlreadyLocked } from '../shabbatLocker';
import { calculateBotScore, formatBotScore, BotScore } from '../utils/botDetection';
import { getSupabaseClient } from '../supabase';

// Configuration
const CLEANUP_ENABLED = process.env.GROUP_CLEANUP_ENABLED === 'true';
const CLEANUP_BOT_THRESHOLD = parseInt(process.env.GROUP_CLEANUP_BOT_THRESHOLD || '4', 10);
const NOTIFY_ADMINS = (process.env.JOIN_REQUEST_NOTIFY_ADMINS || process.env.SPAM_ADMIN_NOTIFY || '').split(',').filter(Boolean);
const WHITELIST = (process.env.SPAM_WHITELIST || '').split(',').filter(Boolean);

const LOG_PREFIX = '[GroupCleanup]';

export interface CleanupUserResult {
  jid: string;
  phone: string;
  score: number;
  reasons: string[];
  removed: boolean;
  explanation: string;
}

export interface GroupCleanupResult {
  groupId: string;
  groupName: string;
  totalMembers: number;
  scanned: number;
  removed: CleanupUserResult[];
  skipped: CleanupUserResult[];
  errors: string[];
}

function isWhitelisted(jid: string): boolean {
  const phoneNumber = jid.replace('@s.whatsapp.net', '');
  return WHITELIST.includes(phoneNumber) || WHITELIST.includes(jid);
}

/**
 * Check which phone numbers have EVER sent a message in any monitored group.
 * Returns a Set of phone numbers that have activity.
 */
async function getActivePhoneNumbers(phoneNumbers: string[]): Promise<Set<string>> {
  const supabase = getSupabaseClient();
  if (!supabase || phoneNumbers.length === 0) {
    return new Set();
  }

  const activeNumbers = new Set<string>();

  try {
    // Query in batches of 50 to avoid huge IN clauses
    const batchSize = 50;
    for (let i = 0; i < phoneNumbers.length; i += batchSize) {
      const batch = phoneNumbers.slice(i, i + batchSize);

      const { data, error } = await supabase
        .from('whatsapp_messages')
        .select('sender_number')
        .in('sender_number', batch)
        .eq('is_content', true)
        .not('body', 'is', null)
        .limit(batch.length); // We only need to know if at least 1 message exists per number

      if (error) {
        console.error(`${LOG_PREFIX} Error querying message activity:`, error.message);
        continue;
      }

      if (data) {
        for (const row of data) {
          if (row.sender_number) {
            activeNumbers.add(row.sender_number);
          }
        }
      }
    }
  } catch (err) {
    console.error(`${LOG_PREFIX} Exception querying message activity:`, err);
  }

  return activeNumbers;
}

/**
 * Scan a single group for bot/inactive members and remove them.
 */
export async function cleanupGroup(
  sock: WhatsAppClient,
  groupId: string,
  groupName: string
): Promise<GroupCleanupResult> {
  const result: GroupCleanupResult = {
    groupId,
    groupName,
    totalMembers: 0,
    scanned: 0,
    removed: [],
    skipped: [],
    errors: [],
  };

  console.log(`${LOG_PREFIX} Scanning ${groupName}...`);

  // Get group metadata
  let metadata: GroupMetadata;
  try {
    metadata = await sock.groupMetadata(groupId);
  } catch (error) {
    console.error(`${LOG_PREFIX} Failed to get metadata for ${groupName}:`, error);
    result.errors.push('metadata_fetch_failed');
    return result;
  }

  result.totalMembers = metadata.participants.length;

  // Check if bot is admin
  const botJid = sock.user?.id;
  const botLid = (sock as any).user?.lid;
  if (!botJid) {
    result.errors.push('bot_jid_not_available');
    return result;
  }

  // Normalize JIDs to strip the `:device` suffix (e.g. "972...:9@s.whatsapp.net" -> "972...@s.whatsapp.net")
  // Also match by LID since WhatsApp may use LID format in group participant lists
  const normalizedBotJid = botJid.replace(/:\d+@/, '@');
  const normalizedBotLid = botLid ? botLid.replace(/:\d+@/, '@') : '';

  const botParticipant = metadata.participants.find(p =>
    p.id === botJid ||
    p.id === normalizedBotJid ||
    (normalizedBotLid && p.id === normalizedBotLid) ||
    (botLid && p.id === botLid)
  );

  if (!botParticipant || (botParticipant.admin !== 'admin' && botParticipant.admin !== 'superadmin')) {
    console.log(`${LOG_PREFIX} Bot is not admin in ${groupName} - skipping`);
    result.errors.push('bot_not_admin');
    return result;
  }

  // Filter candidates: exclude admins, superadmins, the bot itself, whitelisted
  const candidates = metadata.participants.filter(p => {
    if (p.id === botJid || p.id === normalizedBotJid || (normalizedBotLid && p.id === normalizedBotLid) || (botLid && p.id === botLid)) return false;
    if (p.admin === 'admin' || p.admin === 'superadmin') return false;
    if (isWhitelisted(p.id)) return false;
    return true;
  });

  console.log(`${LOG_PREFIX} ${groupName}: ${metadata.participants.length} members, ${candidates.length} candidates to scan`);

  if (candidates.length === 0) {
    return result;
  }

  // Get phone numbers and check message activity in Supabase
  const phoneNumbers = candidates.map(c => c.id.replace('@s.whatsapp.net', ''));
  const activeNumbers = await getActivePhoneNumbers(phoneNumbers);

  console.log(`${LOG_PREFIX} ${activeNumbers.size}/${phoneNumbers.length} candidates have sent messages`);

  // Score each candidate
  const toRemove: { jid: string; phone: string; score: number; reasons: string[] }[] = [];

  for (const candidate of candidates) {
    const phone = candidate.id.replace('@s.whatsapp.net', '');

    // Calculate profile-based bot score (no profile pic, suspicious phone)
    let botScore: BotScore;
    try {
      botScore = await calculateBotScore(sock, candidate.id);
    } catch (err) {
      console.error(`${LOG_PREFIX} Error scoring ${candidate.id}:`, err);
      continue;
    }

    let totalScore = botScore.score;
    const allReasons = [...botScore.reasons];

    // Add inactivity score: never sent a single message
    if (!activeNumbers.has(phone)) {
      totalScore += 2;
      allReasons.push('never_sent_message');
    }

    result.scanned++;

    if (totalScore >= CLEANUP_BOT_THRESHOLD) {
      toRemove.push({ jid: candidate.id, phone, score: totalScore, reasons: allReasons });
    } else {
      result.skipped.push({
        jid: candidate.id,
        phone,
        score: totalScore,
        reasons: allReasons,
        removed: false,
        explanation: `Score ${totalScore}/${CLEANUP_BOT_THRESHOLD} - below threshold`,
      });
    }

    // Small delay between profile checks to avoid rate limits
    await new Promise(resolve => setTimeout(resolve, 200));
  }

  console.log(`${LOG_PREFIX} ${groupName}: ${toRemove.length} members flagged for removal`);

  // Execute removals
  for (const user of toRemove) {
    try {
      await sock.groupParticipantsUpdate(groupId, [user.jid], 'remove');
      console.log(`${LOG_PREFIX} Removed ${user.phone} from ${groupName} (score: ${user.score}, reasons: ${user.reasons.join(', ')})`);
      result.removed.push({
        jid: user.jid,
        phone: user.phone,
        score: user.score,
        reasons: user.reasons,
        removed: true,
        explanation: buildExplanation(user.score, user.reasons),
      });

      // Delay between removals to avoid rate limits
      await new Promise(resolve => setTimeout(resolve, 1000));
    } catch (error) {
      console.error(`${LOG_PREFIX} Failed to remove ${user.phone} from ${groupName}:`, error);
      result.removed.push({
        jid: user.jid,
        phone: user.phone,
        score: user.score,
        reasons: user.reasons,
        removed: false,
        explanation: `Removal failed: ${error}`,
      });
      result.errors.push(`remove_failed_${user.phone}`);
    }
  }

  return result;
}

function buildExplanation(score: number, reasons: string[]): string {
  const parts: string[] = [];
  if (reasons.includes('no_profile_picture')) parts.push('No profile picture (+2)');
  if (reasons.includes('suspicious_phone_pattern')) parts.push('Suspicious phone pattern (+1)');
  if (reasons.includes('never_sent_message')) parts.push('Never sent a message (+2)');
  if (reasons.includes('profile_fetch_error')) parts.push('Profile fetch error (+1)');
  return `Score: ${score} - ${parts.join(', ')}`;
}

/**
 * Run cleanup on all monitored groups.
 */
export async function cleanupAllGroups(sock: WhatsAppClient): Promise<GroupCleanupResult[]> {
  // Respect Shabbat
  if (isCurrentlyShabbat() || areGroupsAlreadyLocked()) {
    console.log(`${LOG_PREFIX} Shabbat/Holiday active - skipping group cleanup`);
    return [];
  }

  console.log(`${LOG_PREFIX} Starting group cleanup for all monitored groups...`);

  const groups = ALLOWED_GROUPS.filter(g => g.id.endsWith('@g.us'));
  const results: GroupCleanupResult[] = [];

  for (const group of groups) {
    try {
      const result = await cleanupGroup(sock, group.id, group.name);
      results.push(result);

      // Delay between groups
      await new Promise(resolve => setTimeout(resolve, 2000));
    } catch (error) {
      console.error(`${LOG_PREFIX} Error cleaning ${group.name}:`, error);
      results.push({
        groupId: group.id,
        groupName: group.name,
        totalMembers: 0,
        scanned: 0,
        removed: [],
        skipped: [],
        errors: ['processing_error'],
      });
    }
  }

  // Send summary to admins
  await sendCleanupReport(sock, results);

  console.log(`${LOG_PREFIX} Cleanup complete. Processed ${results.length} groups.`);
  return results;
}

/**
 * Send cleanup report to admins.
 */
async function sendCleanupReport(sock: WhatsAppClient, results: GroupCleanupResult[]): Promise<void> {
  if (NOTIFY_ADMINS.length === 0) return;

  // Respect Shabbat
  if (isCurrentlyShabbat() || areGroupsAlreadyLocked()) return;

  const totalRemoved = results.reduce((sum, r) => sum + r.removed.filter(u => u.removed).length, 0);
  const totalScanned = results.reduce((sum, r) => sum + r.scanned, 0);

  // Don't spam admins if nothing happened
  if (totalRemoved === 0 && totalScanned === 0) return;

  const lines: string[] = [
    `🧹 *דוח ניקוי קבוצות שבועי*`,
    ``,
    `סה"כ נסרקו: ${totalScanned} חברים`,
    `סה"כ הוסרו: ${totalRemoved} חשבונות חשודים`,
    ``,
  ];

  for (const result of results) {
    const removedCount = result.removed.filter(u => u.removed).length;
    if (removedCount === 0 && result.errors.length === 0) continue;

    lines.push(`*${result.groupName}:*`);
    lines.push(`  חברים: ${result.totalMembers} | נסרקו: ${result.scanned} | הוסרו: ${removedCount}`);

    // Show removed users (up to 10)
    const actuallyRemoved = result.removed.filter(u => u.removed);
    for (const user of actuallyRemoved.slice(0, 10)) {
      lines.push(`  ❌ +${user.phone} (${user.explanation})`);
    }
    if (actuallyRemoved.length > 10) {
      lines.push(`  ... ועוד ${actuallyRemoved.length - 10}`);
    }

    if (result.errors.length > 0) {
      lines.push(`  ⚠️ שגיאות: ${result.errors.join(', ')}`);
    }
    lines.push('');
  }

  const message = lines.join('\n');

  for (const adminPhone of NOTIFY_ADMINS) {
    try {
      const adminJid = adminPhone.includes('@') ? adminPhone : `${adminPhone}@s.whatsapp.net`;
      await sock.sendMessage(adminJid, { text: message });
    } catch (error) {
      console.error(`${LOG_PREFIX} Failed to notify admin ${adminPhone}:`, error);
    }
  }
}

export function isGroupCleanupEnabled(): boolean {
  return CLEANUP_ENABLED;
}
