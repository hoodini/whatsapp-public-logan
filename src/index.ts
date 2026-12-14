import 'dotenv/config';
import { connectToWhatsApp, setOnStabilityCallback, getSocket, isStable } from './connection';
import { initBlacklist, sweepAllGroupsForBlacklisted, isBlacklistEnforcementEnabled } from './blacklist';
import { initSupabase } from './supabase';
import { setupMessageHandler } from './messageHandler';
import { startApiServer } from './api';
import { startShabbatLocker, stopShabbatLocker, setOnUnlockCallback } from './shabbatLocker';
import { startDailySummary, stopDailySummary } from './features/daily-summary';
import { startJoinRequestScheduler, stopJoinRequestScheduler } from './features/join-request-scheduler';
import { startGroupCleanupScheduler, stopGroupCleanupScheduler } from './features/group-cleanup-scheduler';
import { processPendingResponses } from './features/mention-response';
import { startTgRelay, stopTgRelay } from './features/tg-channel-relay';
import { logWaInboundConfig } from './features/wa-channel-inbound';
import { checkAndRunFirstWeeklyHighlights, runWeeklyHighlights, isWeeklyHighlightsEnabled } from './features/weekly-highlights';

// Optional deployment-specific relay. The file is not part of the open-source
// release; when it is absent the bot simply runs without it.
let privateRelay: { start: () => void; stop: () => void } | null = null;
try {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  privateRelay = require('./features/private-relay');
} catch {
  privateRelay = null;
}

async function main(): Promise<void> {
  console.log('='.repeat(60));
  console.log(`[${new Date().toISOString()}] WhatsApp Message Logger Starting...`);
  console.log('='.repeat(60));

  // Initialize Supabase
  try {
    initSupabase();
  } catch (err) {
    console.error(`[${new Date().toISOString()}] Failed to initialize Supabase:`, err);
    process.exit(1);
  }

  // Load the spam blacklist into memory before anything can send/receive
  initBlacklist();

  // Register callback to process pending responses when connection becomes stable
  // This ensures landing page URLs that couldn't be delivered due to connection issues
  // will be sent when the connection is restored
  let lastBlacklistSweepAt = 0;
  const BLACKLIST_SWEEP_MIN_INTERVAL_MS = 6 * 60 * 60 * 1000; // at most every 6h per process
  setOnStabilityCallback(async () => {
    await processPendingResponses();

    // Blacklist enforcement sweep: remove blacklisted users from ALL groups.
    // Runs 45s after stability so the connection settles first; throttled so
    // frequent reconnects don't hammer WhatsApp with metadata queries.
    // The throttle timestamp is only stamped when a sweep actually starts -
    // a dead socket or a coalesced sweep does not burn the 6h window.
    if (isBlacklistEnforcementEnabled() && Date.now() - lastBlacklistSweepAt > BLACKLIST_SWEEP_MIN_INTERVAL_MS) {
      setTimeout(async () => {
        try {
          const sock = getSocket();
          if (!sock || !isStable()) {
            console.log(`[${new Date().toISOString()}] Startup blacklist sweep skipped - connection not stable (will retry on next stability)`);
            return;
          }
          if (Date.now() - lastBlacklistSweepAt <= BLACKLIST_SWEEP_MIN_INTERVAL_MS) return;
          const result = await sweepAllGroupsForBlacklisted(sock, 'startup');
          if (!result.skipped) {
            lastBlacklistSweepAt = Date.now();
          }
        } catch (err) {
          console.error(`[${new Date().toISOString()}] Startup blacklist sweep error:`, err);
        }
      }, 45000); // 45s after stability
    }

    // Check if first weekly highlights needs to be sent
    if (isWeeklyHighlightsEnabled()) {
      // Delay to let other services settle first
      setTimeout(async () => {
        try {
          await checkAndRunFirstWeeklyHighlights();
        } catch (err) {
          console.error(`[${new Date().toISOString()}] First weekly highlights error:`, err);
        }
      }, 30000); // 30s after stability
    }
  });

  // Start API server
  startApiServer();

  // Start Shabbat/Holiday locker service
  startShabbatLocker();

  // Register weekly highlights to run after Shabbat unlock
  if (isWeeklyHighlightsEnabled()) {
    setOnUnlockCallback(async () => {
      console.log(`[${new Date().toISOString()}] Running weekly highlights after Shabbat unlock...`);
      await runWeeklyHighlights();
    });
    console.log(`[${new Date().toISOString()}] Weekly highlights: ENABLED (will run after Shabbat unlock)`);
  } else {
    console.log(`[${new Date().toISOString()}] Weekly highlights: DISABLED (WEEKLY_HIGHLIGHTS_ENABLED not set)`);
  }

  // Start Daily Summary scheduler
  startDailySummary();

  // Start Join Request Auto-Processing scheduler
  startJoinRequestScheduler();

  // Start Group Cleanup scheduler (weekly bot/inactive removal)
  startGroupCleanupScheduler();

  // Start the Telegram -> WhatsApp channel relay
  startTgRelay();
  logWaInboundConfig();

  // Optional private Telegram -> WhatsApp channel relay
  privateRelay?.start();

  // Connect to WhatsApp
  try {
    await connectToWhatsApp((sock) => {
      setupMessageHandler(sock);
    });
  } catch (err) {
    console.error(`[${new Date().toISOString()}] Failed to connect to WhatsApp:`, err);
    process.exit(1);
  }
}

// Handle graceful shutdown
process.on('SIGINT', () => {
  console.log(`\n[${new Date().toISOString()}] Received SIGINT. Shutting down gracefully...`);
  stopShabbatLocker();
  stopDailySummary();
  stopJoinRequestScheduler();
  stopGroupCleanupScheduler();
  stopTgRelay();
  privateRelay?.stop();
  process.exit(0);
});

process.on('SIGTERM', () => {
  console.log(`\n[${new Date().toISOString()}] Received SIGTERM. Shutting down gracefully...`);
  stopShabbatLocker();
  stopDailySummary();
  stopJoinRequestScheduler();
  stopGroupCleanupScheduler();
  stopTgRelay();
  privateRelay?.stop();
  process.exit(0);
});

// Handle uncaught exceptions
process.on('uncaughtException', (err) => {
  console.error(`[${new Date().toISOString()}] Uncaught exception:`, err);
  // Don't exit - try to keep running
});

process.on('unhandledRejection', (reason, promise) => {
  console.error(`[${new Date().toISOString()}] Unhandled rejection at:`, promise, 'reason:', reason);
  // Don't exit - try to keep running
});

// Start the application
main().catch((err) => {
  console.error(`[${new Date().toISOString()}] Fatal error:`, err);
  process.exit(1);
});
