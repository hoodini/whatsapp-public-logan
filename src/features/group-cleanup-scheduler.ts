/**
 * Group Cleanup Scheduler
 * Runs weekly to remove bot/inactive members from groups where Logan is admin.
 * Also runs once on startup (after connection stabilizes).
 */

import * as schedule from 'node-schedule';
import { getSocket, isStable, waitForStability } from '../connection';
import { cleanupAllGroups, isGroupCleanupEnabled } from './group-cleanup';

let cleanupJob: schedule.Job | null = null;
let startupCleanupDone = false;

// Default: Sunday at 10:00 Israel time
const CLEANUP_DAY = parseInt(process.env.GROUP_CLEANUP_DAY || '0', 10); // 0=Sunday
const CLEANUP_TIME = process.env.GROUP_CLEANUP_TIME || '10:00';

function parseTime(timeStr: string): { hour: number; minute: number } {
  const [hourStr, minuteStr] = timeStr.split(':');
  return {
    hour: parseInt(hourStr, 10),
    minute: parseInt(minuteStr, 10),
  };
}

/**
 * Start the weekly group cleanup scheduler.
 */
export function startGroupCleanupScheduler(): void {
  if (!isGroupCleanupEnabled()) {
    console.log('[GroupCleanup] Group cleanup: DISABLED (GROUP_CLEANUP_ENABLED not set to true)');
    return;
  }

  const { hour, minute } = parseTime(CLEANUP_TIME);

  // Weekly schedule
  const rule = new schedule.RecurrenceRule();
  rule.dayOfWeek = CLEANUP_DAY;
  rule.hour = hour;
  rule.minute = minute;
  rule.tz = 'Asia/Jerusalem';

  cleanupJob = schedule.scheduleJob(rule, async () => {
    console.log(`[GroupCleanup] Weekly cleanup triggered at scheduled time`);
    const sock = getSocket();
    if (!sock) {
      console.error('[GroupCleanup] No socket connection available');
      return;
    }

    try {
      await cleanupAllGroups(sock);
    } catch (error) {
      console.error('[GroupCleanup] Error during weekly cleanup:', error);
    }
  });

  const dayNames = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
  console.log(`[GroupCleanup] Group cleanup: ENABLED`);
  console.log(`[GroupCleanup] Scheduled weekly on ${dayNames[CLEANUP_DAY]} at ${hour}:${minute.toString().padStart(2, '0')} Israel time`);

  // Schedule startup cleanup (runs once after connection stabilizes)
  scheduleStartupCleanup();
}

/**
 * Run cleanup once after startup when connection is stable.
 */
async function scheduleStartupCleanup(): Promise<void> {
  if (startupCleanupDone) return;

  // Wait a bit for the bot to fully connect and stabilize
  console.log('[GroupCleanup] Will run initial cleanup after connection stabilizes...');

  // Check every 30 seconds for stability, up to 5 minutes
  const maxWaitMs = 300000;
  const checkIntervalMs = 30000;
  let elapsed = 0;

  const checkAndRun = async () => {
    if (startupCleanupDone) return;

    if (isStable()) {
      startupCleanupDone = true;
      console.log('[GroupCleanup] Connection stable - running initial cleanup in 30s...');

      // Extra 30s delay to let everything settle
      setTimeout(async () => {
        const sock = getSocket();
        if (!sock) {
          console.error('[GroupCleanup] No socket for startup cleanup');
          return;
        }
        try {
          await cleanupAllGroups(sock);
        } catch (error) {
          console.error('[GroupCleanup] Error during startup cleanup:', error);
        }
      }, 30000);
      return;
    }

    elapsed += checkIntervalMs;
    if (elapsed >= maxWaitMs) {
      console.log('[GroupCleanup] Timed out waiting for stable connection - skipping startup cleanup');
      startupCleanupDone = true;
      return;
    }

    setTimeout(checkAndRun, checkIntervalMs);
  };

  // Start checking after 60 seconds (let other services start first)
  setTimeout(checkAndRun, 60000);
}

/**
 * Stop the group cleanup scheduler.
 */
export function stopGroupCleanupScheduler(): void {
  if (cleanupJob) {
    cleanupJob.cancel();
    cleanupJob = null;
    console.log('[GroupCleanup] Cleanup scheduler stopped');
  }
}

/**
 * Trigger cleanup manually (for testing or immediate execution).
 */
export async function triggerGroupCleanup(): Promise<void> {
  const sock = getSocket();
  if (!sock) {
    throw new Error('No socket connection available');
  }

  console.log('[GroupCleanup] Manually triggered group cleanup');
  await cleanupAllGroups(sock);
}
