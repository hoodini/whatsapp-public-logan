/**
 * Weekly Highlights Feature
 *
 * Generates and sends a curated weekly highlights summary to each group.
 * Triggered automatically at Motzai Shabbat (after groups unlock) and
 * can be triggered manually for the first run.
 */

import * as fs from 'fs';
import * as path from 'path';
import { getSupabaseClient } from '../supabase';
import { saveMessage } from '../supabase';
import {
  callClaudeForWeeklyHighlights,
  callClaudeForWeeklyMaster,
  buildWeeklyHighlightsPrompt,
  buildWeeklyMasterPrompt,
} from '../services/claude';
import { isConnected, isStable, getSocket } from '../connection';
import { isCurrentlyShabbat, areGroupsAlreadyLocked } from '../shabbatLocker';
import { ALLOWED_GROUPS } from '../config';
import { WhatsAppMessage } from '../types';
import { markdownToWhatsApp } from '../utils/formatting';
import {
  canBroadcast,
  markBroadcastStarted,
  markBroadcastCompleted,
  markBroadcastFailed,
  recordGroupSent,
  hasGroupReceived,
  getOperationKey,
  BroadcastType,
} from '../broadcastGuard';

const LOG_PREFIX = '[WeeklyHighlights]';
const WEEKLY_STATE_FILE = path.join(process.cwd(), 'weekly-highlights-state.json');
const BROADCAST_TYPE: BroadcastType = 'weekly-highlights';

interface WeeklyState {
  lastSentAt: string | null;
  firstRunDone: boolean;
}

function readState(): WeeklyState {
  try {
    if (fs.existsSync(WEEKLY_STATE_FILE)) {
      return JSON.parse(fs.readFileSync(WEEKLY_STATE_FILE, 'utf-8'));
    }
  } catch (err) {
    console.error(`${LOG_PREFIX} Error reading state:`, err);
  }
  return { lastSentAt: null, firstRunDone: false };
}

function writeState(state: WeeklyState): void {
  try {
    fs.writeFileSync(WEEKLY_STATE_FILE, JSON.stringify(state, null, 2));
  } catch (err) {
    console.error(`${LOG_PREFIX} Error writing state:`, err);
  }
}

/**
 * Get messages from the last 7 days for a group
 */
async function getGroupMessagesLast7Days(
  groupId: string
): Promise<Array<{ senderName: string | null; senderNumber: string | null; body: string | null }>> {
  const supabase = getSupabaseClient();
  if (!supabase) {
    console.error(`${LOG_PREFIX} Supabase not initialized`);
    return [];
  }

  const sevenDaysAgo = Math.floor((Date.now() - 7 * 24 * 60 * 60 * 1000) / 1000);

  try {
    const { data, error } = await supabase
      .from('whatsapp_messages')
      .select('sender_name, sender_number, body')
      .eq('chat_id', groupId)
      .eq('is_content', true)
      .not('body', 'is', null)
      .gte('timestamp', sevenDaysAgo)
      .order('timestamp', { ascending: true })
      .limit(500);

    if (error) {
      console.error(`${LOG_PREFIX} Error fetching messages:`, error.message);
      return [];
    }

    return (data || []).map(m => ({
      senderName: m.sender_name,
      senderNumber: m.sender_number,
      body: m.body,
    }));
  } catch (err) {
    console.error(`${LOG_PREFIX} Exception fetching messages:`, err);
    return [];
  }
}

/**
 * Get messages from all groups for the last 7 days (for master channel)
 */
async function getAllGroupsMessagesLast7Days(
  groupIds: string[]
): Promise<{ messagesByGroup: Map<string, Array<{ senderName: string | null; body: string | null }>>; totalCount: number }> {
  const supabase = getSupabaseClient();
  if (!supabase) {
    return { messagesByGroup: new Map(), totalCount: 0 };
  }

  const sevenDaysAgo = Math.floor((Date.now() - 7 * 24 * 60 * 60 * 1000) / 1000);
  const messagesByGroup = new Map<string, Array<{ senderName: string | null; body: string | null }>>();
  let totalCount = 0;

  for (const groupId of groupIds) {
    try {
      const { data, error } = await supabase
        .from('whatsapp_messages')
        .select('sender_name, body, chat_name')
        .eq('chat_id', groupId)
        .eq('is_content', true)
        .not('body', 'is', null)
        .gte('timestamp', sevenDaysAgo)
        .order('timestamp', { ascending: true })
        .limit(300);

      if (error) {
        console.error(`${LOG_PREFIX} Error fetching messages for ${groupId}:`, error.message);
        continue;
      }

      if (data && data.length > 0) {
        const groupName = data[0].chat_name || groupId;
        messagesByGroup.set(groupName, data.map(m => ({
          senderName: m.sender_name,
          body: m.body,
        })));
        totalCount += data.length;
      }
    } catch (err) {
      console.error(`${LOG_PREFIX} Exception for ${groupId}:`, err);
    }
  }

  return { messagesByGroup, totalCount };
}

const MAX_WAIT_FOR_CONNECTION_MS = 90000;

async function waitForConnection(): Promise<boolean> {
  const startTime = Date.now();
  while (Date.now() - startTime < MAX_WAIT_FOR_CONNECTION_MS) {
    if (isConnected() && isStable() && getSocket()) return true;
    await new Promise(resolve => setTimeout(resolve, 2000));
  }
  return isConnected() && getSocket() !== null;
}

/**
 * Send a text message to a group and log it
 */
async function sendMessage(groupId: string, message: string): Promise<boolean> {
  if (!isConnected() || !isStable()) {
    console.log(`${LOG_PREFIX} Waiting for connection...`);
    const connected = await waitForConnection();
    if (!connected) {
      console.error(`${LOG_PREFIX} Connection not available`);
      return false;
    }
  }

  const sock = getSocket();
  if (!sock) return false;

  try {
    const formattedMessage = markdownToWhatsApp(message);
    const result = await sock.sendMessage(groupId, { text: formattedMessage });

    const groupConfig = ALLOWED_GROUPS.find(g => g.id === groupId);
    const outgoingMessage: WhatsAppMessage = {
      id: result?.key?.id || `weekly-${Date.now()}`,
      chat_id: groupId,
      chat_name: groupConfig?.name || 'Unknown',
      sender_name: 'Logan (Bot)',
      sender_number: process.env.BOT_PHONE_NUMBER || null,
      message_type: 'text',
      body: message,
      timestamp: Math.floor(Date.now() / 1000),
      from_me: true,
      is_group: true,
      is_content: true,
    };
    await saveMessage(outgoingMessage);

    return true;
  } catch (error) {
    console.error(`${LOG_PREFIX} Error sending message:`, error);
    return false;
  }
}

/**
 * Process weekly highlights for a single group
 */
async function processGroupHighlights(groupId: string, groupName: string): Promise<boolean> {
  console.log(`${LOG_PREFIX} Processing highlights for ${groupName}...`);

  const messages = await getGroupMessagesLast7Days(groupId);
  if (messages.length === 0) {
    console.log(`${LOG_PREFIX} No messages for ${groupName}, skipping`);
    return true;
  }

  console.log(`${LOG_PREFIX} Found ${messages.length} messages for ${groupName}`);

  const prompt = buildWeeklyHighlightsPrompt(messages, groupName);
  const summary = await callClaudeForWeeklyHighlights(prompt);

  if (!summary) {
    console.error(`${LOG_PREFIX} Failed to generate highlights for ${groupName}`);
    return false;
  }

  console.log(`${LOG_PREFIX} Generated highlights: ${summary.length} chars`);
  return await sendMessage(groupId, summary);
}

/**
 * Process master channel weekly highlights
 */
async function processMasterHighlights(masterChannelId: string, groupIds: string[]): Promise<boolean> {
  console.log(`${LOG_PREFIX} Generating master weekly highlights...`);

  const { messagesByGroup, totalCount } = await getAllGroupsMessagesLast7Days(groupIds);

  if (totalCount === 0) {
    console.log(`${LOG_PREFIX} No messages across all groups, skipping master`);
    return true;
  }

  const prompt = buildWeeklyMasterPrompt(messagesByGroup, totalCount);
  const summary = await callClaudeForWeeklyMaster(prompt);

  if (!summary) {
    console.error(`${LOG_PREFIX} Failed to generate master highlights`);
    return false;
  }

  return await sendMessage(masterChannelId, summary);
}

/**
 * Send introductory message announcing the weekly highlights feature
 */
async function sendIntroMessage(groupId: string): Promise<boolean> {
  const intro = `היי קהילה יקרה! 👋

מהשבוע הזה, לוגן ישלח *סיכום שבועי* של הנקודות הכי מעניינות וחשובות שעלו בקבוצה.

הסיכום ישלח בכל מוצאי שבת כשהקבוצה נפתחת מחדש - ככה תוכלו להתעדכן במה שפספסתם במהלך השבוע.

הנה הסיכום השבועי הראשון:`;

  return await sendMessage(groupId, intro);
}

/**
 * Run weekly highlights for all groups
 * @param isFirstRun - If true, send intro message before highlights
 */
export async function runWeeklyHighlights(isFirstRun: boolean = false): Promise<void> {
  if (!process.env.ANTHROPIC_API_KEY) {
    console.log(`${LOG_PREFIX} ANTHROPIC_API_KEY not configured, skipping`);
    return;
  }

  // Never send highlights during Shabbat/Holiday (defence in depth — the
  // intended trigger is the post-unlock callback, which fires after groups open)
  if (isCurrentlyShabbat() || areGroupsAlreadyLocked()) {
    console.log(`${LOG_PREFIX} Shabbat/Holiday active - skipping weekly highlights`);
    return;
  }

  // Broadcast guard - prevent duplicates
  const canProceed = await canBroadcast(BROADCAST_TYPE);
  if (!canProceed.canProceed) {
    console.log(`${LOG_PREFIX} Broadcast guard blocked: ${canProceed.reason}`);
    return;
  }

  const supabaseRunId = await markBroadcastStarted(BROADCAST_TYPE);
  const operationKey = getOperationKey(BROADCAST_TYPE);

  let success = false;

  try {
    const groups = ALLOWED_GROUPS.filter(g => g.id.endsWith('@g.us'));
    const masterChannel = process.env.SUMMARY_MASTER_CHANNEL;

    console.log(`${LOG_PREFIX} Starting weekly highlights for ${groups.length} groups (firstRun: ${isFirstRun})`);

    if (!isConnected() || !isStable()) {
      console.error(`${LOG_PREFIX} Not connected, aborting`);
      return;
    }

    for (const group of groups) {
      if (!isConnected()) {
        console.error(`${LOG_PREFIX} Connection lost mid-run, aborting`);
        return;
      }

      const alreadyReceived = await hasGroupReceived(BROADCAST_TYPE, group.id);
      if (alreadyReceived) {
        console.log(`${LOG_PREFIX} ${group.name} already received highlights, skipping`);
        continue;
      }

      // Send intro message on first run
      if (isFirstRun) {
        await sendIntroMessage(group.id);
        await new Promise(resolve => setTimeout(resolve, 3000));
      }

      const groupSuccess = await processGroupHighlights(group.id, group.name);

      if (groupSuccess && supabaseRunId) {
        await recordGroupSent(operationKey, supabaseRunId, group.id);
      }

      // 10s delay between groups
      if (groups.indexOf(group) < groups.length - 1) {
        await new Promise(resolve => setTimeout(resolve, 10000));
      }
    }

    // Master channel summary
    if (masterChannel) {
      if (!isConnected()) {
        console.error(`${LOG_PREFIX} Connection lost before master channel`);
        return;
      }

      await new Promise(resolve => setTimeout(resolve, 10000));
      await processMasterHighlights(masterChannel, groups.map(g => g.id));
    }

    success = true;
    console.log(`${LOG_PREFIX} Weekly highlights complete`);

    // Update state
    const state = readState();
    state.lastSentAt = new Date().toISOString();
    state.firstRunDone = true;
    writeState(state);
  } finally {
    if (supabaseRunId) {
      if (success) {
        await markBroadcastCompleted(operationKey, supabaseRunId);
      } else {
        await markBroadcastFailed(operationKey, supabaseRunId, 'Weekly highlights did not complete');
      }
    }
  }
}

/**
 * Check if first run intro is needed and trigger it
 * Called from startup after connection stabilizes
 */
export async function checkAndRunFirstWeeklyHighlights(): Promise<void> {
  const state = readState();

  if (state.firstRunDone) {
    console.log(`${LOG_PREFIX} First run already done (last sent: ${state.lastSentAt})`);
    return;
  }

  console.log(`${LOG_PREFIX} First run not done yet - sending intro + highlights`);
  await runWeeklyHighlights(true);
}

/**
 * Check if weekly highlights feature is enabled
 */
export function isWeeklyHighlightsEnabled(): boolean {
  return process.env.WEEKLY_HIGHLIGHTS_ENABLED === 'true' && !!process.env.ANTHROPIC_API_KEY;
}
