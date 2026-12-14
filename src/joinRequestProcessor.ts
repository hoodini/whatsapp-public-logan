import { WhatsAppClient, GroupMetadata } from './whatsapp';
import { ALLOWED_GROUPS, ALLOWED_GROUP_IDS } from './config';
import { isCurrentlyShabbat, areGroupsAlreadyLocked } from './shabbatLocker';
import { calculateBotScores, calculateBotScore, detectMassJoin, formatBotScore, BotScore } from './utils/botDetection';
import { isBlacklisted, addToBlacklist, isWhitelistedId, isBotAdminInGroup } from './blacklist';

// Configuration
const AUTO_PROCESS_ENABLED = process.env.AUTO_PROCESS_JOIN_REQUESTS === 'true';
const BOT_THRESHOLD = parseInt(process.env.JOIN_REQUEST_BOT_THRESHOLD || '3', 10);
const MAX_GROUP_SIZE = parseInt(process.env.MAX_GROUP_SIZE || '1024', 10);
const NOTIFY_ADMINS = (process.env.JOIN_REQUEST_NOTIFY_ADMINS || process.env.SPAM_ADMIN_NOTIFY || '').split(',').filter(Boolean);
const WHITELIST = (process.env.SPAM_WHITELIST || '').split(',').filter(Boolean);

export interface UserDecision {
  jid: string;
  phone: string;
  decision: 'approved' | 'rejected' | 'waitlisted';
  score: number;
  reasons: string[];
  explanation: string;
}

export interface ProcessingResult {
  groupName: string;
  approved: string[];
  rejected: string[];
  waitlisted: string[];
  errors: string[];
  // Detailed per-user information with reasons
  userDecisions: UserDecision[];
}

/**
 * Check if a user is whitelisted (trusted).
 * Digit-normalized so LID/device-suffix/+prefix forms still match.
 */
function isWhitelisted(jid: string): boolean {
  const phoneNumber = jid.replace('@s.whatsapp.net', '');
  return WHITELIST.includes(phoneNumber) || WHITELIST.includes(jid) || isWhitelistedId(jid);
}

/**
 * Check if the bot is an admin in the group.
 */
async function isBotAdmin(sock: WhatsAppClient, groupId: string): Promise<boolean> {
  try {
    const metadata: GroupMetadata = await sock.groupMetadata(groupId);
    return isBotAdminInGroup(metadata, sock);
  } catch (error) {
    console.error(`[${new Date().toISOString()}] [JoinRequest] Failed to check admin status:`, error);
    return false;
  }
}

/**
 * Get current group size and calculate available slots.
 */
async function getGroupCapacity(sock: WhatsAppClient, groupId: string): Promise<{
  currentSize: number;
  maxSize: number;
  availableSlots: number;
}> {
  try {
    const metadata: GroupMetadata = await sock.groupMetadata(groupId);
    const currentSize = metadata.participants.length;
    const availableSlots = Math.max(0, MAX_GROUP_SIZE - currentSize);

    return {
      currentSize,
      maxSize: MAX_GROUP_SIZE,
      availableSlots,
    };
  } catch (error) {
    console.error(`[${new Date().toISOString()}] [JoinRequest] Failed to get group capacity:`, error);
    return {
      currentSize: 0,
      maxSize: MAX_GROUP_SIZE,
      availableSlots: 0,
    };
  }
}

/**
 * Fetch pending join requests for a group.
 */
async function fetchJoinRequests(sock: WhatsAppClient, groupId: string): Promise<string[]> {
  try {
    const requests = await sock.groupRequestParticipantsList(groupId);

    // Handle different return types from the WhatsApp layer
    if (!requests) return [];

    // If it's an array of objects with jid property, extract the jids
    if (Array.isArray(requests) && requests.length > 0 && typeof requests[0] === 'object') {
      return (requests as any).map((r: any) => r.jid || r);
    }

    // If it's already an array of strings, return as is
    if (Array.isArray(requests) && (requests.length === 0 || typeof requests[0] === 'string')) {
      return requests as any;
    }

    console.warn(`[${new Date().toISOString()}] [JoinRequest] Unexpected requests format:`, requests);
    return [];
  } catch (error) {
    console.error(`[${new Date().toISOString()}] [JoinRequest] Failed to fetch requests for ${groupId}:`, error);
    return [];
  }
}

/**
 * Approve join requests.
 */
async function approveRequests(sock: WhatsAppClient, groupId: string, jids: string[]): Promise<boolean> {
  if (jids.length === 0) return true;

  try {
    await sock.groupRequestParticipantsUpdate(groupId, jids, 'approve');
    console.log(`[${new Date().toISOString()}] [JoinRequest] Approved ${jids.length} requests for ${groupId}`);
    return true;
  } catch (error) {
    console.error(`[${new Date().toISOString()}] [JoinRequest] Failed to approve requests:`, error);
    return false;
  }
}

/**
 * Reject join requests.
 */
async function rejectRequests(sock: WhatsAppClient, groupId: string, jids: string[]): Promise<boolean> {
  if (jids.length === 0) return true;

  try {
    await sock.groupRequestParticipantsUpdate(groupId, jids, 'reject');
    console.log(`[${new Date().toISOString()}] [JoinRequest] Rejected ${jids.length} requests for ${groupId}`);
    return true;
  } catch (error) {
    console.error(`[${new Date().toISOString()}] [JoinRequest] Failed to reject requests:`, error);
    return false;
  }
}

/**
 * Send notification to admins about processing results.
 */
async function notifyAdmins(sock: WhatsAppClient, result: ProcessingResult): Promise<void> {
  if (NOTIFY_ADMINS.length === 0) return;

  // Respect Shabbat
  if (isCurrentlyShabbat() || areGroupsAlreadyLocked()) {
    console.log(`[${new Date().toISOString()}] [JoinRequest] Shabbat active - skipping admin notification`);
    return;
  }

  const hasActions = result.approved.length > 0 || result.rejected.length > 0 || result.waitlisted.length > 0;
  if (!hasActions) return; // Don't spam if nothing happened

  const notification = [
    `🤖 *סיכום בקשות הצטרפות - ${result.groupName}*`,
    ``,
    `✅ אושרו: ${result.approved.length} אנשים`,
    `❌ נדחו (בוטים): ${result.rejected.length} חשבונות`,
    `⏳ בהמתנה (קבוצה מלאה): ${result.waitlisted.length} אנשים`,
  ];

  // Add details for rejected (bots)
  if (result.rejected.length > 0) {
    notification.push('');
    notification.push('*נדחו:*');
    result.rejected.slice(0, 5).forEach(jid => {
      const phone = jid.replace('@s.whatsapp.net', '');
      notification.push(`❌ +${phone}`);
    });
    if (result.rejected.length > 5) {
      notification.push(`... ועוד ${result.rejected.length - 5}`);
    }
  }

  const message = notification.join('\n');

  for (const adminPhone of NOTIFY_ADMINS) {
    try {
      const adminJid = adminPhone.includes('@') ? adminPhone : `${adminPhone}@s.whatsapp.net`;
      await sock.sendMessage(adminJid, { text: message });
    } catch (error) {
      console.error(`[${new Date().toISOString()}] [JoinRequest] Failed to notify admin ${adminPhone}:`, error);
    }
  }
}

/**
 * Process join requests for a single group.
 */
export async function processGroupJoinRequests(
  sock: WhatsAppClient,
  groupId: string,
  groupName: string
): Promise<ProcessingResult> {
  const result: ProcessingResult = {
    groupName,
    approved: [],
    rejected: [],
    waitlisted: [],
    errors: [],
    userDecisions: [],
  };

  console.log(`[${new Date().toISOString()}] [JoinRequest] Processing ${groupName}...`);

  // Check if bot is admin
  const isAdmin = await isBotAdmin(sock, groupId);
  if (!isAdmin) {
    console.log(`[${new Date().toISOString()}] [JoinRequest] Bot is not admin in ${groupName} - skipping`);
    result.errors.push('bot_not_admin');
    return result;
  }

  // Fetch pending requests
  const pendingJids = await fetchJoinRequests(sock, groupId);
  if (pendingJids.length === 0) {
    console.log(`[${new Date().toISOString()}] [JoinRequest] No pending requests for ${groupName}`);
    return result;
  }

  console.log(`[${new Date().toISOString()}] [JoinRequest] Found ${pendingJids.length} pending requests`);

  // Get group capacity
  const capacity = await getGroupCapacity(sock, groupId);
  console.log(`[${new Date().toISOString()}] [JoinRequest] Group capacity: ${capacity.currentSize}/${capacity.maxSize} (${capacity.availableSlots} slots available)`);

  // Calculate bot scores for all pending requests
  const botScores = await calculateBotScores(sock, pendingJids);

  // Check for mass join attack
  const massJoinCheck = detectMassJoin(pendingJids.length);
  if (massJoinCheck.isMassJoin) {
    console.log(`[${new Date().toISOString()}] [JoinRequest] ⚠️ Mass join detected! Adding ${massJoinCheck.scoreModifier} to all scores`);
  }

  // Categorize requests
  const toApprove: string[] = [];
  const toReject: string[] = [];
  const toWaitlist: string[] = [];

  for (const jid of pendingJids) {
    const phone = jid.replace('@s.whatsapp.net', '');
    const score = botScores.get(jid);

    if (!score) {
      console.log(`[${new Date().toISOString()}] [JoinRequest] No score for ${jid} - waitlisting`);
      toWaitlist.push(jid);
      result.userDecisions.push({
        jid,
        phone,
        decision: 'waitlisted',
        score: 0,
        reasons: ['no_score_available'],
        explanation: 'Could not calculate bot score - waitlisted for manual review'
      });
      continue;
    }

    // Apply mass join modifier
    const finalScore = score.score + massJoinCheck.scoreModifier;
    const isBot = finalScore >= BOT_THRESHOLD;
    const allReasons = [...score.reasons];
    if (massJoinCheck.scoreModifier > 0) {
      allReasons.push(`mass_join_detected(+${massJoinCheck.scoreModifier})`);
    }

    console.log(`[${new Date().toISOString()}] [JoinRequest] ${jid}: ${formatBotScore(score)} + mass_join(${massJoinCheck.scoreModifier}) = ${finalScore}`);

    // Whitelist always gets approved (if room available)
    if (isWhitelisted(jid)) {
      console.log(`[${new Date().toISOString()}] [JoinRequest] ${jid} is whitelisted - approving`);
      toApprove.push(jid);
      result.userDecisions.push({
        jid,
        phone,
        decision: 'approved',
        score: finalScore,
        reasons: ['whitelisted', ...allReasons],
        explanation: `✅ WHITELISTED - Trusted user, auto-approved despite score ${finalScore}`
      });
      continue;
    }

    // Blacklisted users are rejected at the door, no scoring needed
    if (isBlacklisted(jid)) {
      console.log(`[${new Date().toISOString()}] [JoinRequest] ${jid} is BLACKLISTED - rejecting`);
      toReject.push(jid);
      addToBlacklist({
        jid,
        source: 'blacklist_rejoin',
        reason: `join request to ${groupName} rejected (already blacklisted)`,
      });
      result.userDecisions.push({
        jid,
        phone,
        decision: 'rejected',
        score: finalScore,
        reasons: ['blacklisted', ...allReasons],
        explanation: `🚫 BLACKLISTED - Previously removed for spam, permanently rejected`
      });
      continue;
    }

    // Reject bots
    if (isBot) {
      console.log(`[${new Date().toISOString()}] [JoinRequest] ${jid} is likely a bot (score ${finalScore}) - rejecting`);
      toReject.push(jid);
      // Rejected bots join the blacklist so they stay out of EVERY group.
      // Only when their OWN score crosses the threshold - a rejection caused
      // purely by the mass-join modifier stays retryable, not a lifetime ban.
      if (score.score >= BOT_THRESHOLD) {
        addToBlacklist({
          jid,
          source: 'join_request_rejected',
          reason: `bot score ${score.score} >= ${BOT_THRESHOLD} (${score.reasons.join(', ')})`,
        });
      }

      // Build detailed explanation
      const reasonDetails: string[] = [];
      if (score.reasons.includes('no_profile_picture')) {
        reasonDetails.push('No profile picture (+2 points)');
      }
      if (score.reasons.includes('suspicious_phone_pattern')) {
        reasonDetails.push('Suspicious phone number pattern (+1 point)');
      }
      if (massJoinCheck.scoreModifier > 0) {
        reasonDetails.push(`Mass join attack detected (+${massJoinCheck.scoreModifier} points)`);
      }

      result.userDecisions.push({
        jid,
        phone,
        decision: 'rejected',
        score: finalScore,
        reasons: allReasons,
        explanation: `❌ BOT DETECTED (Score: ${finalScore}/${BOT_THRESHOLD} threshold) - ${reasonDetails.join(', ')}`
      });
      continue;
    }

    // Approve humans if room available
    if (capacity.availableSlots > toApprove.length) {
      console.log(`[${new Date().toISOString()}] [JoinRequest] ${jid} looks human and room available - approving`);
      toApprove.push(jid);
      result.userDecisions.push({
        jid,
        phone,
        decision: 'approved',
        score: finalScore,
        reasons: allReasons,
        explanation: `✅ APPROVED - Human verified (Score: ${finalScore}/${BOT_THRESHOLD}), room available`
      });
    } else {
      console.log(`[${new Date().toISOString()}] [JoinRequest] ${jid} looks human but group is full - waitlisting`);
      toWaitlist.push(jid);
      result.userDecisions.push({
        jid,
        phone,
        decision: 'waitlisted',
        score: finalScore,
        reasons: allReasons,
        explanation: `⏳ WAITLISTED - Human verified (Score: ${finalScore}/${BOT_THRESHOLD}), but group is full (${capacity.currentSize}/${capacity.maxSize})`
      });
    }
  }

  // Execute actions
  if (toApprove.length > 0) {
    const success = await approveRequests(sock, groupId, toApprove);
    if (success) {
      result.approved = toApprove;
    } else {
      result.errors.push('approve_failed');
    }
  }

  if (toReject.length > 0) {
    const success = await rejectRequests(sock, groupId, toReject);
    if (success) {
      result.rejected = toReject;
    } else {
      result.errors.push('reject_failed');
    }
  }

  result.waitlisted = toWaitlist;

  // Notify admins
  await notifyAdmins(sock, result);

  return result;
}

/**
 * Process join requests for all groups where bot is admin.
 */
export async function processAllGroupJoinRequests(sock: WhatsAppClient): Promise<ProcessingResult[]> {
  if (!AUTO_PROCESS_ENABLED) {
    console.log(`[${new Date().toISOString()}] [JoinRequest] Auto-processing is disabled`);
    return [];
  }

  // Respect Shabbat
  if (isCurrentlyShabbat() || areGroupsAlreadyLocked()) {
    console.log(`[${new Date().toISOString()}] [JoinRequest] Shabbat/Holiday active - skipping join request processing`);
    return [];
  }

  console.log(`[${new Date().toISOString()}] [JoinRequest] Starting join request processing for all groups...`);

  const groups = ALLOWED_GROUPS.filter(g => g.id.endsWith('@g.us'));
  const results: ProcessingResult[] = [];

  for (const group of groups) {
    try {
      const result = await processGroupJoinRequests(sock, group.id, group.name);
      results.push(result);

      // Add small delay between groups to avoid rate limits
      await new Promise(resolve => setTimeout(resolve, 1000));
    } catch (error) {
      console.error(`[${new Date().toISOString()}] [JoinRequest] Error processing ${group.name}:`, error);
      results.push({
        groupName: group.name,
        approved: [],
        rejected: [],
        waitlisted: [],
        errors: ['processing_error'],
        userDecisions: [],
      });
    }
  }

  console.log(`[${new Date().toISOString()}] [JoinRequest] Finished processing ${results.length} groups`);

  return results;
}

/**
 * Handle a real-time join request event from WhatsApp.
 * Processes the request immediately instead of waiting for the daily schedule.
 */
export async function handleRealtimeJoinRequest(
  sock: WhatsAppClient,
  groupId: string,
  participant: string,
  action: string
): Promise<void> {
  // Only process new requests (action 'created')
  if (action !== 'created') {
    return;
  }

  // Only process for groups we manage
  if (!ALLOWED_GROUP_IDS.has(groupId)) {
    return;
  }

  // Respect Shabbat
  if (isCurrentlyShabbat() || areGroupsAlreadyLocked()) {
    console.log(`[${new Date().toISOString()}] [JoinRequest-RT] Shabbat active - skipping real-time processing for ${participant}`);
    return;
  }

  const groupConfig = ALLOWED_GROUPS.find(g => g.id === groupId);
  const groupName = groupConfig?.name || groupId;

  console.log(`[${new Date().toISOString()}] [JoinRequest-RT] New join request from ${participant} for ${groupName}`);

  try {
    // Check if bot is admin
    const isAdmin = await isBotAdmin(sock, groupId);
    if (!isAdmin) {
      console.log(`[${new Date().toISOString()}] [JoinRequest-RT] Bot is not admin in ${groupName} - skipping`);
      return;
    }

    // Check whitelist first
    if (isWhitelisted(participant)) {
      console.log(`[${new Date().toISOString()}] [JoinRequest-RT] ${participant} is whitelisted - approving immediately`);
      await approveRequests(sock, groupId, [participant]);
      await notifyAdmins(sock, {
        groupName,
        approved: [participant],
        rejected: [],
        waitlisted: [],
        errors: [],
        userDecisions: [{
          jid: participant,
          phone: participant.replace('@s.whatsapp.net', ''),
          decision: 'approved',
          score: 0,
          reasons: ['whitelisted'],
          explanation: '✅ WHITELISTED - Trusted user, auto-approved',
        }],
      });
      return;
    }

    // Blacklisted users are rejected instantly - no scoring, no second chances
    if (isBlacklisted(participant)) {
      console.log(`[${new Date().toISOString()}] [JoinRequest-RT] ${participant} is BLACKLISTED - rejecting immediately`);
      await rejectRequests(sock, groupId, [participant]);
      addToBlacklist({
        jid: participant,
        source: 'blacklist_rejoin',
        reason: `realtime join request to ${groupName} rejected (already blacklisted)`,
      });
      await notifyAdmins(sock, {
        groupName,
        approved: [],
        rejected: [participant],
        waitlisted: [],
        errors: [],
        userDecisions: [{
          jid: participant,
          phone: participant.replace('@s.whatsapp.net', ''),
          decision: 'rejected',
          score: 0,
          reasons: ['blacklisted'],
          explanation: '🚫 BLACKLISTED - Previously removed for spam, permanently rejected',
        }],
      });
      return;
    }

    // Calculate bot score for this single user
    const score = await calculateBotScore(sock, participant);
    const phone = participant.replace('@s.whatsapp.net', '');

    console.log(`[${new Date().toISOString()}] [JoinRequest-RT] ${participant}: ${formatBotScore(score)}`);

    if (score.isBot || score.score >= BOT_THRESHOLD) {
      // Reject bot
      console.log(`[${new Date().toISOString()}] [JoinRequest-RT] ${participant} is likely a bot (score ${score.score}) - rejecting`);
      await rejectRequests(sock, groupId, [participant]);
      // Rejected bots join the blacklist so they stay out of EVERY group
      addToBlacklist({
        jid: participant,
        source: 'join_request_rejected',
        reason: `realtime bot score ${score.score} >= ${BOT_THRESHOLD} (${score.reasons.join(', ')})`,
      });
      await notifyAdmins(sock, {
        groupName,
        approved: [],
        rejected: [participant],
        waitlisted: [],
        errors: [],
        userDecisions: [{
          jid: participant,
          phone,
          decision: 'rejected',
          score: score.score,
          reasons: score.reasons,
          explanation: `❌ BOT DETECTED (Score: ${score.score}/${BOT_THRESHOLD} threshold) - ${score.reasons.join(', ')}`,
        }],
      });
    } else {
      // Check capacity before approving
      const capacity = await getGroupCapacity(sock, groupId);

      if (capacity.availableSlots > 0) {
        console.log(`[${new Date().toISOString()}] [JoinRequest-RT] ${participant} looks human, room available - approving`);
        await approveRequests(sock, groupId, [participant]);
        await notifyAdmins(sock, {
          groupName,
          approved: [participant],
          rejected: [],
          waitlisted: [],
          errors: [],
          userDecisions: [{
            jid: participant,
            phone,
            decision: 'approved',
            score: score.score,
            reasons: score.reasons,
            explanation: `✅ APPROVED - Human verified (Score: ${score.score}/${BOT_THRESHOLD})`,
          }],
        });
      } else {
        console.log(`[${new Date().toISOString()}] [JoinRequest-RT] ${participant} looks human but group is full - leaving in queue`);
        // Don't reject - leave in pending queue for when space opens up
      }
    }
  } catch (error) {
    console.error(`[${new Date().toISOString()}] [JoinRequest-RT] Error processing ${participant}:`, error);
  }
}

export function isJoinRequestProcessingEnabled(): boolean {
  return AUTO_PROCESS_ENABLED;
}
