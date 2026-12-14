import express, { Request, Response, NextFunction } from 'express';
import { getSocket, isConnected, isStable, getConnectionStats } from './connection';
import { ALLOWED_GROUPS } from './config';
import { saveMessage } from './supabase';
import { WhatsAppMessage } from './types';
import { getShabbatStatus, lockGroups, unlockGroups, isCurrentlyShabbat, areGroupsAlreadyLocked } from './shabbatLocker';
import { runDailySummary, isDailySummaryEnabled, processGroupSummary, isSummaryInProgress, isGroupInCooldown, isAllGroupsSummaryInCooldown } from './features/daily-summary';
import { sendBroadcast } from './features/broadcast';
import { textToSpeech, isElevenLabsEnabled } from './services/elevenlabs';
import { markdownToWhatsApp } from './utils/formatting';
import {
  getAllBlacklistEntries,
  getBlacklistStats,
  getHotPrefixes,
  addToBlacklist,
  removeFromBlacklist,
  sweepAllGroupsForBlacklisted,
  unblockUser,
  restoreWronglyRemovedMembers,
  executeReAddPlan,
} from './blacklist';

const app = express();
app.use(express.json());

// ============================================================================
// MESSAGE QUEUE SYSTEM
// ============================================================================

interface QueuedMessage {
  id: string;
  groupId: string;
  message: string;
  mentionNumber?: string; // Phone number to mention (e.g., "972521234567")
  imageUrl?: string; // URL to image to send with message as caption
  addedAt: number;
  status: 'pending' | 'sending' | 'sent' | 'failed';
  result?: { messageId: string | null; error?: string };
  resolve: (result: { success: boolean; messageId?: string | null; error?: string }) => void;
}

const messageQueue: QueuedMessage[] = [];
let isProcessingQueue = false;
const DELAY_BETWEEN_MESSAGES_MS = 5000; // 5 seconds between messages
const MAX_WAIT_FOR_CONNECTION_MS = 60000; // Wait up to 60 seconds for connection

// Generate unique ID for queue items
function generateId(): string {
  return `${Date.now()}-${Math.random().toString(36).substr(2, 9)}`;
}

// Wait for WhatsApp connection with timeout
async function waitForConnection(maxWaitMs: number = MAX_WAIT_FOR_CONNECTION_MS): Promise<boolean> {
  const startTime = Date.now();

  while (Date.now() - startTime < maxWaitMs) {
    if (isConnected() && getSocket()) {
      // Prefer stable, but accept connected after 30s
      if (isStable()) return true;
      if (Date.now() - startTime > 30000) return true;
    }
    await new Promise(resolve => setTimeout(resolve, 1000));
  }

  return isConnected() && getSocket() !== null;
}

// Process the message queue
async function processQueue(): Promise<void> {
  if (isProcessingQueue) return;
  isProcessingQueue = true;

  console.log(`[${new Date().toISOString()}] Queue processor started (${messageQueue.length} messages)`);

  while (messageQueue.length > 0) {
    const item = messageQueue.find(m => m.status === 'pending');
    if (!item) break;

    item.status = 'sending';
    console.log(`[${new Date().toISOString()}] Processing queued message ${item.id} to ${item.groupId}`);

    // CRITICAL: Block message sending during Shabbat
    if (process.env.SHABBAT_ENABLED === 'true' && (isCurrentlyShabbat() || areGroupsAlreadyLocked())) {
      console.log(`[${new Date().toISOString()}] 🕯️ SHABBAT MODE - Blocking queued message ${item.id}`);
      item.status = 'failed';
      item.result = { messageId: null, error: 'Blocked: Shabbat mode active' };
      item.resolve({ success: false, error: item.result.error });
      const idx = messageQueue.indexOf(item);
      if (idx > -1) messageQueue.splice(idx, 1);
      continue;
    }

    // Wait for connection if not connected
    if (!isConnected()) {
      console.log(`[${new Date().toISOString()}] Waiting for connection before sending...`);
      const connected = await waitForConnection();
      if (!connected) {
        item.status = 'failed';
        item.result = { messageId: null, error: 'WhatsApp not connected after 60s wait' };
        item.resolve({ success: false, error: item.result.error });

        // Remove from queue
        const idx = messageQueue.indexOf(item);
        if (idx > -1) messageQueue.splice(idx, 1);
        continue;
      }
    }

    try {
      const sock = getSocket();
      if (!sock) {
        throw new Error('Socket not available');
      }

      let result;
      let messageType = 'text';

      if (item.imageUrl) {
        // Send image message with caption
        console.log(`[${new Date().toISOString()}] Sending image message to ${item.groupId}`);
        // Convert markdown formatting to WhatsApp formatting (** → *, etc.)
        const formattedCaption = item.message ? markdownToWhatsApp(item.message) : undefined;
        const imageContent: { image: { url: string }; caption?: string; mentions?: string[] } = {
          image: { url: item.imageUrl },
          caption: formattedCaption
        };

        if (item.mentionNumber) {
          const mentionJid = `${item.mentionNumber}@s.whatsapp.net`;
          imageContent.mentions = [mentionJid];
        }

        result = await sock.sendMessage(item.groupId, imageContent);
        messageType = 'image';
      } else {
        // Send regular text message
        // Convert markdown formatting to WhatsApp formatting (** → *, etc.)
        const formattedMessage = markdownToWhatsApp(item.message);
        const messageContent: { text: string; mentions?: string[] } = { text: formattedMessage };

        if (item.mentionNumber) {
          // Add mention JID (format: number@s.whatsapp.net)
          const mentionJid = `${item.mentionNumber}@s.whatsapp.net`;
          messageContent.mentions = [mentionJid];
        }

        result = await sock.sendMessage(item.groupId, messageContent);
      }

      item.status = 'sent';
      item.result = { messageId: result?.key?.id || null };
      item.resolve({ success: true, messageId: item.result.messageId });

      console.log(`[${new Date().toISOString()}] ✓ Sent ${messageType} message ${item.id}, messageId: ${item.result.messageId}`);

      // Log bot's outgoing message to Supabase
      const isGroup = item.groupId.endsWith('@g.us');
      const groupConfig = ALLOWED_GROUPS.find(g => g.id === item.groupId);
      const outgoingMessage: WhatsAppMessage = {
        id: result?.key?.id || item.id,
        chat_id: item.groupId,
        chat_name: groupConfig?.name || (isGroup ? 'Unknown Group' : 'DM'),
        sender_name: 'Logan (Bot)',
        sender_number: process.env.BOT_PHONE_NUMBER || null,
        message_type: messageType,
        body: item.imageUrl ? `${item.message || ''}\n[image: ${item.imageUrl}]` : item.message,
        timestamp: Math.floor(Date.now() / 1000),
        from_me: true,
        is_group: isGroup,
        is_content: true
      };
      await saveMessage(outgoingMessage);
    } catch (error) {
      item.status = 'failed';
      item.result = { messageId: null, error: error instanceof Error ? error.message : 'Unknown error' };
      item.resolve({ success: false, error: item.result.error });

      console.error(`[${new Date().toISOString()}] ✗ Failed to send ${item.id}: ${item.result.error}`);
    }

    // Remove processed item from queue
    const idx = messageQueue.indexOf(item);
    if (idx > -1) messageQueue.splice(idx, 1);

    // Wait before processing next message
    if (messageQueue.some(m => m.status === 'pending')) {
      console.log(`[${new Date().toISOString()}] Waiting ${DELAY_BETWEEN_MESSAGES_MS / 1000}s before next message...`);
      await new Promise(resolve => setTimeout(resolve, DELAY_BETWEEN_MESSAGES_MS));
    }
  }

  isProcessingQueue = false;
  console.log(`[${new Date().toISOString()}] Queue processor finished`);
}

// Add message to queue and return a promise that resolves when sent
function queueMessage(groupId: string, message: string, mentionNumber?: string, imageUrl?: string): Promise<{ success: boolean; messageId?: string | null; error?: string }> {
  return new Promise((resolve) => {
    const item: QueuedMessage = {
      id: generateId(),
      groupId,
      message,
      mentionNumber,
      imageUrl,
      addedAt: Date.now(),
      status: 'pending',
      resolve
    };

    messageQueue.push(item);
    const msgType = imageUrl ? 'image' : 'text';
    console.log(`[${new Date().toISOString()}] Queued ${msgType} message ${item.id} to ${groupId} (queue size: ${messageQueue.length})`);

    // Start processing if not already running
    if (!isProcessingQueue) {
      processQueue();
    }
  });
}

// ============================================================================
// EXPRESS MIDDLEWARE
// ============================================================================

// Request logging middleware
app.use((req: Request, res: Response, next: NextFunction) => {
  const timestamp = new Date().toISOString();
  console.log(`[${timestamp}] ${req.method} ${req.path} - ${req.ip}`);
  next();
});

// Optional API key authentication middleware
function apiKeyAuth(req: Request, res: Response, next: NextFunction): void {
  const apiKey = process.env.API_KEY;

  // Skip authentication if API_KEY is not set (local development)
  if (!apiKey) {
    next();
    return;
  }

  const providedKey = req.headers['x-api-key'];

  if (!providedKey || providedKey !== apiKey) {
    res.status(401).json({ success: false, error: 'Unauthorized: Invalid or missing API key' });
    return;
  }

  next();
}

// Apply API key auth to all /api routes
app.use('/api', apiKeyAuth);

// ============================================================================
// API ENDPOINTS
// ============================================================================

// Health check endpoint with detailed status
app.get('/api/health', (_req: Request, res: Response) => {
  const connected = isConnected();
  const stable = isStable();
  const queueSize = messageQueue.length;
  const processing = isProcessingQueue;

  res.json({
    status: 'ok',
    whatsapp: stable ? 'stable' : (connected ? 'connected' : 'disconnected'),
    waha: getConnectionStats(),
    queue: {
      size: queueSize,
      processing: processing
    }
  });
});

// Send message to specific group (queued)
// Supports both text and image messages
// Optional: mentionNumber to tag a user in the response (e.g., "972521234567")
// Optional: imageUrl to send an image with text as caption
app.post('/api/send-message', async (req: Request, res: Response) => {
  try {
    const { groupId, message, text, mentionNumber, imageUrl } = req.body;

    // Support both 'message' and 'text' fields for flexibility
    const messageText = message || text || '';

    // Validate required fields
    // For text messages: groupId and message/text required
    // For image messages: groupId and imageUrl required (text is optional caption)
    if (!groupId) {
      res.status(400).json({
        success: false,
        error: 'Missing required field: groupId is required'
      });
      return;
    }

    if (!imageUrl && !messageText) {
      res.status(400).json({
        success: false,
        error: 'Missing required field: message/text is required (or imageUrl for image messages)'
      });
      return;
    }

    // CRITICAL: Block messages during Shabbat
    if (process.env.SHABBAT_ENABLED === 'true' && (isCurrentlyShabbat() || areGroupsAlreadyLocked())) {
      console.log(`[${new Date().toISOString()}] 🕯️ SHABBAT MODE - Blocking send-message API call to ${groupId}`);
      res.status(403).json({
        success: false,
        error: 'Blocked: Shabbat mode active - no messages allowed'
      });
      return;
    }

    // Queue the message and wait for result
    const result = await queueMessage(groupId, messageText, mentionNumber, imageUrl);

    if (result.success) {
      res.json({
        success: true,
        messageId: result.messageId
      });
    } else {
      res.status(503).json({
        success: false,
        error: result.error || 'Failed to send message'
      });
    }
  } catch (error) {
    console.error(`[${new Date().toISOString()}] Error in send-message:`, error);
    res.status(500).json({
      success: false,
      error: error instanceof Error ? error.message : 'Unknown error occurred'
    });
  }
});

// Send message to all monitored groups (queued)
// Supports TTS: { "message": "text", "tts": true, "language": "he" }
app.post('/api/send-to-all-groups', async (req: Request, res: Response) => {
  try {
    const { message, tts, language } = req.body;

    // Validate required fields
    if (!message) {
      res.status(400).json({
        success: false,
        error: 'Missing required field: message is required'
      });
      return;
    }

    // CRITICAL: Block all group messages during Shabbat
    if (process.env.SHABBAT_ENABLED === 'true' && (isCurrentlyShabbat() || areGroupsAlreadyLocked())) {
      console.log(`[${new Date().toISOString()}] 🕯️ SHABBAT MODE - Blocking send-to-all-groups API call`);
      res.status(403).json({
        success: false,
        error: 'Blocked: Shabbat mode active - no messages allowed'
      });
      return;
    }

    // Check connection
    const sock = getSocket();
    if (!sock || !isStable()) {
      res.status(503).json({
        success: false,
        error: 'WhatsApp not connected'
      });
      return;
    }

    // If TTS requested, generate audio and send as voice notes
    if (tts === true) {
      console.log(`[${new Date().toISOString()}] [TTS] Generating TTS for message (${message.length} chars, language: ${language || 'default'})`);

      if (!isElevenLabsEnabled()) {
        res.status(400).json({
          success: false,
          error: 'TTS not available - ELEVENLABS_API_KEY not configured'
        });
        return;
      }

      const audioBuffer = await textToSpeech(message);
      if (!audioBuffer) {
        res.status(500).json({
          success: false,
          error: 'Failed to generate TTS audio'
        });
        return;
      }

      console.log(`[${new Date().toISOString()}] [TTS] Generated ${audioBuffer.length} bytes of audio, sending to ${ALLOWED_GROUPS.length} groups`);

      // Send voice note to all groups
      const results: { groupId: string; groupName: string; messageId: string | null; error?: string }[] = [];

      for (const group of ALLOWED_GROUPS) {
        try {
          console.log(`[${new Date().toISOString()}] [TTS] Sending voice note to ${group.name}...`);
          const result = await sock.sendMessage(group.id, {
            audio: audioBuffer,
            mimetype: 'audio/ogg; codecs=opus',
            ptt: true // Push-to-talk (voice note)
          });

          results.push({
            groupId: group.id,
            groupName: group.name,
            messageId: result?.key?.id || null
          });
          console.log(`[${new Date().toISOString()}] [TTS] ✓ Sent to ${group.name}`);

          // Log to Supabase
          const outgoingMessage: WhatsAppMessage = {
            id: result?.key?.id || `tts-${Date.now()}`,
            chat_id: group.id,
            chat_name: group.name,
            sender_name: 'Logan (Bot)',
            sender_number: process.env.BOT_PHONE_NUMBER || null,
            message_type: 'audio',
            body: `[TTS Voice Note] ${message}`,
            timestamp: Math.floor(Date.now() / 1000),
            from_me: true,
            is_group: true,
            is_content: true
          };
          await saveMessage(outgoingMessage);

          // Wait between groups to avoid rate limiting
          await new Promise(resolve => setTimeout(resolve, 3000));
        } catch (error) {
          const errorMsg = error instanceof Error ? error.message : 'Unknown error';
          console.error(`[${new Date().toISOString()}] [TTS] ✗ Failed to send to ${group.name}:`, errorMsg);
          results.push({
            groupId: group.id,
            groupName: group.name,
            messageId: null,
            error: errorMsg
          });
        }
      }

      const allSucceeded = results.every(r => !r.error);
      res.json({
        success: allSucceeded,
        tts: true,
        sent: results
      });
      return;
    }

    // Regular text message - queue for all groups
    const promises = ALLOWED_GROUPS.map(group =>
      queueMessage(group.id, message).then(result => ({
        groupId: group.id,
        groupName: group.name,
        messageId: result.messageId || null,
        error: result.error
      }))
    );

    // Wait for all messages to be sent
    const results = await Promise.all(promises);
    const allSucceeded = results.every(r => !r.error);

    res.json({
      success: allSucceeded,
      sent: results
    });
  } catch (error) {
    console.error(`[${new Date().toISOString()}] Error in send-to-all-groups:`, error);
    res.status(500).json({
      success: false,
      error: error instanceof Error ? error.message : 'Unknown error occurred'
    });
  }
});

// Get queue status
app.get('/api/queue', (_req: Request, res: Response) => {
  res.json({
    size: messageQueue.length,
    processing: isProcessingQueue,
    messages: messageQueue.map(m => ({
      id: m.id,
      groupId: m.groupId,
      status: m.status,
      addedAt: new Date(m.addedAt).toISOString()
    }))
  });
});

// Get Shabbat/Holiday locker status
app.get('/api/shabbat', (_req: Request, res: Response) => {
  const status = getShabbatStatus();
  res.json({
    enabled: status.enabled,
    scheduledLock: status.scheduledLock,
    scheduledUnlock: status.scheduledUnlock,
    candleLighting: status.candleLighting,
    havdalah: status.havdalah,
    groups: ALLOWED_GROUPS.map(g => ({ id: g.id, name: g.name }))
  });
});

// Test group lock/unlock permissions
// Locks the group, waits 5 seconds, then unlocks
app.get('/api/test-lock/:groupId', async (req: Request, res: Response) => {
  const groupId = req.params.groupId as string;

  console.log(`[${new Date().toISOString()}] [TestLock] Testing lock permissions for ${groupId}`);

  const sock = getSocket();
  if (!sock || !isStable()) {
    res.status(503).json({
      success: false,
      error: 'WhatsApp not connected'
    });
    return;
  }

  let lockResult = 'ok';
  let unlockResult = 'ok';

  try {
    // Step 1: Lock the group (announcement mode)
    console.log(`[${new Date().toISOString()}] [TestLock] Locking group...`);
    await sock.groupSettingUpdate(groupId, 'announcement');
    console.log(`[${new Date().toISOString()}] [TestLock] Lock successful`);
  } catch (error) {
    const errorMsg = error instanceof Error ? error.message : 'Unknown error';
    console.error(`[${new Date().toISOString()}] [TestLock] Lock failed:`, errorMsg);

    // Check if it's a permissions error
    if (errorMsg.includes('admin') || errorMsg.includes('403') || errorMsg.includes('not-authorized')) {
      res.status(403).json({
        success: false,
        error: 'Bot is not admin in this group'
      });
      return;
    }

    lockResult = errorMsg;
  }

  // Step 2: Wait 5 seconds
  if (lockResult === 'ok') {
    console.log(`[${new Date().toISOString()}] [TestLock] Waiting 5 seconds...`);
    await new Promise(resolve => setTimeout(resolve, 5000));

    // Step 3: Unlock the group
    try {
      console.log(`[${new Date().toISOString()}] [TestLock] Unlocking group...`);
      await sock.groupSettingUpdate(groupId, 'not_announcement');
      console.log(`[${new Date().toISOString()}] [TestLock] Unlock successful`);
    } catch (error) {
      const errorMsg = error instanceof Error ? error.message : 'Unknown error';
      console.error(`[${new Date().toISOString()}] [TestLock] Unlock failed:`, errorMsg);
      unlockResult = errorMsg;
    }
  }

  const success = lockResult === 'ok' && unlockResult === 'ok';

  res.json({
    success,
    groupId,
    lockResult,
    unlockResult
  });
});

// Lock a group (announcement mode - admins only can post)
// POST body: { "groupId": "120363000000000001@g.us" }
app.post('/api/group-lock', async (req: Request, res: Response) => {
  const { groupId } = req.body;

  if (!groupId) {
    res.status(400).json({ success: false, error: 'groupId is required' });
    return;
  }

  console.log(`[${new Date().toISOString()}] [Lock] Locking group ${groupId}`);

  const sock = getSocket();
  if (!sock || !isStable()) {
    res.status(503).json({ success: false, error: 'WhatsApp not connected' });
    return;
  }

  try {
    await sock.groupSettingUpdate(groupId, 'announcement');
    console.log(`[${new Date().toISOString()}] [Lock] ✓ Locked ${groupId}`);
    res.json({ success: true, groupId, locked: true });
  } catch (error) {
    const errorMsg = error instanceof Error ? error.message : 'Unknown error';
    console.error(`[${new Date().toISOString()}] [Lock] ✗ Failed:`, errorMsg);
    res.status(500).json({ success: false, error: errorMsg });
  }
});

// Unlock a group (everyone can post)
// POST body: { "groupId": "120363000000000001@g.us" }
app.post('/api/group-unlock', async (req: Request, res: Response) => {
  const { groupId } = req.body;

  if (!groupId) {
    res.status(400).json({ success: false, error: 'groupId is required' });
    return;
  }

  console.log(`[${new Date().toISOString()}] [Unlock] Unlocking group ${groupId}`);

  const sock = getSocket();
  if (!sock || !isStable()) {
    res.status(503).json({ success: false, error: 'WhatsApp not connected' });
    return;
  }

  try {
    await sock.groupSettingUpdate(groupId, 'not_announcement');
    console.log(`[${new Date().toISOString()}] [Unlock] ✓ Unlocked ${groupId}`);
    res.json({ success: true, groupId, locked: false });
  } catch (error) {
    const errorMsg = error instanceof Error ? error.message : 'Unknown error';
    console.error(`[${new Date().toISOString()}] [Unlock] ✗ Failed:`, errorMsg);
    res.status(500).json({ success: false, error: errorMsg });
  }
});

// Test Shabbat lock - locks all monitored groups with Shabbat message
app.get('/api/test-shabbat-lock', async (_req: Request, res: Response) => {
  console.log(`[${new Date().toISOString()}] [TestShabbatLock] Manual trigger requested`);

  if (!isConnected() || !isStable()) {
    res.status(503).json({
      success: false,
      error: 'WhatsApp not connected'
    });
    return;
  }

  // Run async and return immediately
  res.json({
    success: true,
    message: 'Shabbat lock started. Check logs for progress.'
  });

  // Run the lock process in the background
  lockGroups().catch(err => {
    console.error(`[${new Date().toISOString()}] [TestShabbatLock] Error:`, err);
  });
});

// Test Shabbat unlock - unlocks all monitored groups with welcome back message
app.get('/api/test-shabbat-unlock', async (_req: Request, res: Response) => {
  console.log(`[${new Date().toISOString()}] [TestShabbatUnlock] Manual trigger requested`);

  if (!isConnected() || !isStable()) {
    res.status(503).json({
      success: false,
      error: 'WhatsApp not connected'
    });
    return;
  }

  // Run async and return immediately
  res.json({
    success: true,
    message: 'Shabbat unlock started. Check logs for progress.'
  });

  // Run the unlock process in the background
  unlockGroups().catch(err => {
    console.error(`[${new Date().toISOString()}] [TestShabbatUnlock] Error:`, err);
  });
});

// Test daily summary - runs immediately for all groups
// Use ?force=true to bypass Shabbat check
app.get('/api/test-daily-summary', async (req: Request, res: Response) => {
  const forceRun = req.query.force === 'true';
  console.log(`[${new Date().toISOString()}] [TestDailySummary] Manual trigger requested (force=${forceRun})`);

  if (!isDailySummaryEnabled()) {
    res.status(400).json({
      success: false,
      error: 'Daily summary is not enabled. Set DAILY_SUMMARY_ENABLED=true and ANTHROPIC_API_KEY'
    });
    return;
  }

  if (!isConnected() || !isStable()) {
    res.status(503).json({
      success: false,
      error: 'WhatsApp not connected'
    });
    return;
  }

  // Run async and return immediately
  res.json({
    success: true,
    message: `Daily summary started${forceRun ? ' (force mode)' : ''}. Check logs for progress.`
  });

  // Run the summary process in the background
  runDailySummary(false, forceRun).catch(err => {
    console.error(`[${new Date().toISOString()}] [TestDailySummary] Error:`, err);
  });
});

// Trigger summary for a specific group
// GET /api/summary/:groupId
app.get('/api/summary/:groupId', async (req: Request, res: Response) => {
  const groupId = req.params.groupId as string;
  console.log(`[${new Date().toISOString()}] [Summary] Manual trigger for group: ${groupId}`);

  // Find group in allowed groups
  const group = ALLOWED_GROUPS.find(g => g.id === groupId);
  if (!group) {
    res.status(404).json({
      success: false,
      error: `Group ${groupId} not found in ALLOWED_GROUPS`
    });
    return;
  }

  if (!isDailySummaryEnabled()) {
    res.status(400).json({
      success: false,
      error: 'Daily summary is not enabled. Set DAILY_SUMMARY_ENABLED=true and ANTHROPIC_API_KEY'
    });
    return;
  }

  if (!isConnected() || !isStable()) {
    res.status(503).json({
      success: false,
      error: 'WhatsApp not connected'
    });
    return;
  }

  // Block summaries during Shabbat/Holiday
  if (process.env.SHABBAT_ENABLED === 'true' && (isCurrentlyShabbat() || areGroupsAlreadyLocked())) {
    console.log(`[${new Date().toISOString()}] 🕯️ SHABBAT MODE - Blocking summary API call for ${groupId}`);
    res.status(403).json({
      success: false,
      error: 'Blocked: Shabbat/Holiday mode active - no summaries allowed'
    });
    return;
  }

  // Check cooldown FIRST (persistent, survives restarts/crashes)
  const cooldown = isGroupInCooldown(groupId);
  if (cooldown.inCooldown) {
    const remainingMinutes = Math.ceil(cooldown.remainingMs / 60000);
    res.status(429).json({
      success: false,
      error: `Summary for ${group.name} is in cooldown. Last sent: ${cooldown.lastSentAt?.toISOString()}. Try again in ${remainingMinutes} minutes.`,
      cooldown: {
        lastSentAt: cooldown.lastSentAt?.toISOString(),
        remainingMinutes
      }
    });
    return;
  }

  // Check if summary is already in progress for this group (in-memory)
  if (isSummaryInProgress(groupId)) {
    res.status(409).json({
      success: false,
      error: `Summary already in progress for ${group.name}. Please wait for it to complete.`
    });
    return;
  }

  // Run async and return immediately
  res.json({
    success: true,
    message: `Summary started for ${group.name}. Check logs for progress.`
  });

  // Run the summary process in the background
  processGroupSummary(groupId, group.name).catch(err => {
    console.error(`[${new Date().toISOString()}] [Summary] Error for ${group.name}:`, err);
  });
});

// Delete a previously sent message (delete-for-everyone).
// Works only for messages the bot itself sent (fromMe) or when the bot is group admin.
// POST body: { "groupId": "...@g.us", "messageId": "3EB0..." }
app.post('/api/delete-message', async (req: Request, res: Response) => {
  const { groupId, messageId } = req.body;

  if (!groupId || !messageId) {
    res.status(400).json({ success: false, error: 'groupId and messageId are required' });
    return;
  }

  const sock = getSocket();
  if (!sock || !isStable()) {
    res.status(503).json({ success: false, error: 'WhatsApp not connected' });
    return;
  }

  try {
    await sock.sendMessage(groupId, {
      delete: { remoteJid: groupId, fromMe: true, id: messageId },
    });
    console.log(`[${new Date().toISOString()}] [DeleteMessage] ✓ Deleted ${messageId} in ${groupId}`);
    res.json({ success: true, groupId, messageId });
  } catch (error) {
    const errorMsg = error instanceof Error ? error.message : 'Unknown error';
    console.error(`[${new Date().toISOString()}] [DeleteMessage] ✗ Failed:`, errorMsg);
    res.status(500).json({ success: false, error: errorMsg });
  }
});

// Find and delete a sender's messages whose keys were never stored (spam
// messages are not saved to Supabase, so a failed enforcement loses the key).
// Searches the messages WAHA has stored for the group, matches the sender by
// any identifier form, and deletes each hit with its real key.
// POST /api/purge-sender-messages
// { groupId, senderIds: string[], anchor?: { timestamp }, hours?, count? }
//   anchor.timestamp (unix seconds): only messages at or before this time; default now
//   hours: how far back to look from the anchor; default 48
//   count: max stored messages to scan; default 500, max 2000
app.post('/api/purge-sender-messages', async (req: Request, res: Response) => {
  const { groupId, senderIds, anchor, count, hours } = req.body || {};
  if (!groupId || !Array.isArray(senderIds) || senderIds.length === 0) {
    res.status(400).json({ success: false, error: 'groupId and senderIds[] are required' });
    return;
  }

  const sock = getSocket();
  if (!sock || !isStable()) {
    res.status(503).json({ success: false, error: 'WhatsApp not connected' });
    return;
  }

  const digits = (s: string | null | undefined) => (s || '').split('@')[0].split(':')[0].replace(/\D/g, '');
  const targets = new Set(senderIds.map((s: string) => digits(s)).filter(Boolean));
  const isTarget = (key: any) =>
    [key?.participant, key?.participantAlt, key?.participantPn, key?.participantLid].some(j => j && targets.has(digits(j)));

  const toTimestamp = Number(anchor?.timestamp) || Math.floor(Date.now() / 1000);
  const fromTimestamp = toTimestamp - Math.max(1, Number(hours) || 48) * 3600;
  const limit = Math.min(Math.max(Number(count) || 500, 1), 2000);

  let scanned = 0;
  let found: any[] = [];
  try {
    const stored = await sock.fetchStoredMessages(groupId, { limit, fromTimestamp, toTimestamp });
    scanned = stored.length;
    found = stored.filter(m => !m.key.fromMe && isTarget(m.key));
  } catch (error) {
    res.status(500).json({ success: false, error: error instanceof Error ? error.message : 'Unknown error' });
    return;
  }

  const results = [];
  for (const m of found) {
    try {
      await sock.sendMessage(groupId, { delete: m.key });
      console.log(`[${new Date().toISOString()}] [PurgeSender] ✓ Deleted ${m.key.id} in ${groupId}`);
      results.push({ id: m.key.id, deleted: true });
    } catch (error) {
      results.push({ id: m.key.id, deleted: false, error: error instanceof Error ? error.message : String(error) });
    }
  }

  res.json({ success: true, scanned, matched: found.length, results });
});

// Diagnostic: dump group metadata so we can see bot's admin status + announce mode.
// GET /api/group-info/:groupId
app.get('/api/group-info/:groupId', async (req: Request, res: Response) => {
  const groupId = req.params.groupId as string;

  const sock = getSocket();
  if (!sock || !isStable()) {
    res.status(503).json({ success: false, error: 'WhatsApp not connected' });
    return;
  }

  try {
    const meta = await sock.groupMetadata(groupId);
    const botUser = (sock as any).user || {};
    const admins = meta.participants
      .filter(p => p.admin === 'admin' || p.admin === 'superadmin')
      .map(p => ({ id: p.id, admin: p.admin }));

    const includeParticipants = req.query.participants === '1';

    res.json({
      success: true,
      groupId,
      subject: meta.subject,
      announce: (meta as any).announce ?? null,
      restrict: (meta as any).restrict ?? null,
      participantCount: meta.participants.length,
      botUser: { id: botUser.id || null, lid: botUser.lid || null, name: botUser.name || null },
      admins,
      ...(includeParticipants ? { participants: meta.participants } : {}),
    });
  } catch (error) {
    const errorMsg = error instanceof Error ? error.message : 'Unknown error';
    res.status(500).json({ success: false, error: errorMsg });
  }
});

// Broadcast message to all monitored groups
// POST body: { "text": "Message text", "imageUrl": "https://..." (optional) }
app.post('/api/broadcast', async (req: Request, res: Response) => {
  try {
    const { text, imageUrl } = req.body;

    // Validate required fields
    if (!text && !imageUrl) {
      res.status(400).json({
        success: false,
        error: 'Missing required field: text or imageUrl is required'
      });
      return;
    }

    // Check WhatsApp connection
    if (!isConnected() || !isStable()) {
      res.status(503).json({
        success: false,
        error: 'WhatsApp not connected'
      });
      return;
    }

    // Send broadcast (runs in background, returns immediately after starting)
    const result = await sendBroadcast(text || '', imageUrl);

    res.json({
      success: result.success,
      sentTo: result.sentTo,
      results: result.results
    });
  } catch (error) {
    console.error(`[${new Date().toISOString()}] Error in broadcast:`, error);
    res.status(500).json({
      success: false,
      error: error instanceof Error ? error.message : 'Unknown error occurred'
    });
  }
});

// ============================================================================
// BLACKLIST MANAGEMENT
// ============================================================================

// GET /api/blacklist - full blacklist + prefix correlation stats
app.get('/api/blacklist', (req: Request, res: Response) => {
  try {
    const stats = getBlacklistStats();
    res.json({
      success: true,
      stats,
      entries: getAllBlacklistEntries(),
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      error: error instanceof Error ? error.message : 'Unknown error occurred'
    });
  }
});

// GET /api/blacklist/correlations - hot prefix clusters only
app.get('/api/blacklist/correlations', (req: Request, res: Response) => {
  try {
    res.json({ success: true, hotPrefixes: getHotPrefixes() });
  } catch (error) {
    res.status(500).json({
      success: false,
      error: error instanceof Error ? error.message : 'Unknown error occurred'
    });
  }
});

// POST /api/blacklist - add a number/JID and sweep it out of every group
// Body: { id: "972501234567" | "...@s.whatsapp.net" | "...@lid", reason?: string }
app.post('/api/blacklist', async (req: Request, res: Response) => {
  try {
    const { id, reason } = req.body;
    if (!id || typeof id !== 'string') {
      res.status(400).json({ success: false, error: 'Missing required field: id' });
      return;
    }

    const { entry, isNew } = addToBlacklist({
      jid: id,
      source: 'manual',
      reason: reason || 'manually blacklisted via API',
    });

    if (!entry) {
      res.status(400).json({ success: false, error: 'Could not blacklist this id (invalid or whitelisted)' });
      return;
    }

    // Enforce immediately across all groups (background)
    const sock = getSocket();
    if (sock && isStable()) {
      sweepAllGroupsForBlacklisted(sock, 'manual API add').catch(err =>
        console.error(`[${new Date().toISOString()}] API-triggered sweep failed:`, err)
      );
    }

    res.json({ success: true, isNew, entry, sweepStarted: !!(sock && isStable()) });
  } catch (error) {
    res.status(500).json({
      success: false,
      error: error instanceof Error ? error.message : 'Unknown error occurred'
    });
  }
});

// DELETE /api/blacklist/:id - un-blacklist a number (false positive recovery)
// Also unblocks every known JID form of the user on WhatsApp (best-effort).
app.delete('/api/blacklist/:id', async (req: Request, res: Response) => {
  try {
    const removedEntry = removeFromBlacklist(req.params.id as string);
    if (!removedEntry) {
      res.status(404).json({ success: false, error: 'Not found in blacklist' });
      return;
    }

    let unblocked = false;
    const sock = getSocket();
    if (sock && isStable()) {
      await unblockUser(sock, removedEntry);
      unblocked = true;
    }

    res.json({ success: true, unblocked, entry: removedEntry });
  } catch (error) {
    res.status(500).json({
      success: false,
      error: error instanceof Error ? error.message : 'Unknown error occurred'
    });
  }
});

// POST /api/blacklist/restore-weak - undo enforcement removals of users whose
// only evidence is a join-request rejection: un-blacklist, unblock, re-add to
// the groups they were removed from, and send an apology DM.
app.post('/api/blacklist/restore-weak', async (req: Request, res: Response) => {
  try {
    const sock = getSocket();
    if (!sock || !isStable()) {
      res.status(503).json({ success: false, error: 'WhatsApp not connected' });
      return;
    }
    // Long-running (rate-limited adds + DMs) - respond immediately
    restoreWronglyRemovedMembers(sock)
      .then(result => console.log(`[${new Date().toISOString()}] Restore finished: ${result.restoredUsers.length} restored`))
      .catch(err => console.error(`[${new Date().toISOString()}] Restore failed:`, err));
    res.json({ success: true, message: 'Restore started. Check logs and reports/removals/ for the report.' });
  } catch (error) {
    res.status(500).json({
      success: false,
      error: error instanceof Error ? error.message : 'Unknown error occurred'
    });
  }
});

// POST /api/blacklist/execute-readd - run reports/removals/readd-plan.json:
// physically re-add wrongly-removed users by phone JID (native invite card
// fallback for privacy-blocked adds) + apology DM without links.
app.post('/api/blacklist/execute-readd', async (req: Request, res: Response) => {
  try {
    const sock = getSocket();
    if (!sock || !isStable()) {
      res.status(503).json({ success: false, error: 'WhatsApp not connected' });
      return;
    }
    executeReAddPlan(getSocket)
      .then(s => console.log(`[${new Date().toISOString()}] Re-add finished: ${s.added} added, ${s.inviteCardSent} cards, ${s.failed.length} failed`))
      .catch(err => console.error(`[${new Date().toISOString()}] Re-add failed:`, err));
    res.json({ success: true, message: 'Re-add started (slow-paced, ~15 min). Check logs and reports/removals/.' });
  } catch (error) {
    res.status(500).json({
      success: false,
      error: error instanceof Error ? error.message : 'Unknown error occurred'
    });
  }
});

// POST /api/blacklist/sweep - run a cross-group enforcement sweep now
app.post('/api/blacklist/sweep', async (req: Request, res: Response) => {
  try {
    const sock = getSocket();
    if (!sock || !isStable()) {
      res.status(503).json({ success: false, error: 'WhatsApp not connected' });
      return;
    }
    // Run in background - sweeps take a while (rate-limited removals)
    sweepAllGroupsForBlacklisted(sock, 'manual API sweep').catch(err =>
      console.error(`[${new Date().toISOString()}] API-triggered sweep failed:`, err)
    );
    res.json({ success: true, message: 'Sweep started. Check logs for results.' });
  } catch (error) {
    res.status(500).json({
      success: false,
      error: error instanceof Error ? error.message : 'Unknown error occurred'
    });
  }
});

// ============================================================================
// SERVER STARTUP
// ============================================================================

export function startApiServer(): void {
  const port = parseInt(process.env.API_PORT || '7700', 10);

  const server = app.listen(port, () => {
    console.log(`[${new Date().toISOString()}] API server running on port ${port}`);
    console.log(`[${new Date().toISOString()}] Message queue enabled with ${DELAY_BETWEEN_MESSAGES_MS / 1000}s delay between messages`);
    if (!process.env.API_KEY) {
      console.log(`[${new Date().toISOString()}] WARNING: API_KEY not set - API authentication is disabled`);
    }
  });

  // Single-instance guard: the API port doubles as the lock. A second copy of
  // the bot would receive every WAHA event too and answer / moderate twice, and
  // it used to keep running silently without an API. Refuse to start instead.
  server.on('error', (err: NodeJS.ErrnoException) => {
    if (err.code === 'EADDRINUSE') {
      console.error(`[${new Date().toISOString()}] FATAL: port ${port} is already in use - another copy of the bot is running. Stop it first. Exiting.`);
      process.exit(1);
    }
    console.error(`[${new Date().toISOString()}] API server error:`, err);
  });
}
