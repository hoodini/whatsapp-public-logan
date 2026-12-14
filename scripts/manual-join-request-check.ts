#!/usr/bin/env ts-node
/**
 * Manual Join Request Processor
 * Run this to immediately process pending join requests without waiting for scheduled time
 *
 * Usage: npm run manual-join-requests
 */

import 'dotenv/config';
import { connectToWhatsApp } from '../src/connection';
import { processAllGroupJoinRequests } from '../src/joinRequestProcessor';
import * as fs from 'fs';
import * as path from 'path';

async function main() {
  console.log('='.repeat(60));
  console.log(`[${new Date().toISOString()}] Manual Join Request Processing Started`);
  console.log('='.repeat(60));

  try {
    let socketInstance: any = null;

    await connectToWhatsApp((sock) => {
      socketInstance = sock;
    });

    // Wait a bit for connection to stabilize
    await new Promise(resolve => setTimeout(resolve, 5000));

    if (!socketInstance) {
      throw new Error('Failed to get socket connection');
    }

    console.log(`[${new Date().toISOString()}] Connection established, processing join requests...`);
    console.log('\n' + '='.repeat(60));
    console.log('BOT DETECTION LOGIC');
    console.log('='.repeat(60));
    console.log('Algorithm: Multi-factor scoring system');
    console.log('  • No profile picture: +2 points');
    console.log('  • Suspicious phone pattern: +1 point');
    console.log('  • Mass join attack: +1-2 points');
    console.log('  • Threshold: Score >= 3 = Bot (auto-reject)');
    console.log('\nDecision Flow:');
    console.log('  1. Whitelisted users → Always approved (bypass checks)');
    console.log('  2. Score >= 3 → Rejected (bot detected)');
    console.log('  3. Score < 3 + room available → Approved (human verified)');
    console.log('  4. Score < 3 + group full → Waitlisted (human, no space)');
    console.log('='.repeat(60) + '\n');

    const results = await processAllGroupJoinRequests(socketInstance);

    // Create detailed report with logic explanation
    const report = {
      timestamp: new Date().toISOString(),
      logic: {
        description: 'Automated bot detection and join request processing system',
        algorithm: {
          scoring: {
            no_profile_picture: '+2 points',
            suspicious_phone_pattern: '+1 point (sequential numbers, repeated digits, known bot patterns)',
            mass_join_detected: '+1-2 points (when many requests arrive simultaneously)',
            threshold: '3 points (score >= 3 = bot, score < 3 = human)',
          },
          decisions: {
            whitelisted: 'Always approved (trusted users), bypass all checks',
            bot_detected: 'Score >= 3 → Auto-rejected permanently',
            human_with_space: 'Score < 3 + room available → Auto-approved',
            human_group_full: 'Score < 3 + group full → Waitlisted for later',
          },
          priorities: [
            '1. Check whitelist (SPAM_WHITELIST env var)',
            '2. Calculate bot score (profile pic, phone patterns, mass join)',
            '3. Apply threshold (>= 3 = bot)',
            '4. Check group capacity (MAX_GROUP_SIZE env var)',
            '5. Execute decision (approve/reject/waitlist)',
          ],
        },
        shabbat_protection: 'All processing pauses during Shabbat and Jewish holidays',
        schedule: 'Runs daily at 9:00 AM Israel time (configurable via JOIN_REQUEST_PROCESS_TIME)',
      },
      summary: {
        totalGroups: results.length,
        totalApproved: results.reduce((sum, r) => sum + r.approved.length, 0),
        totalRejected: results.reduce((sum, r) => sum + r.rejected.length, 0),
        totalWaitlisted: results.reduce((sum, r) => sum + r.waitlisted.length, 0),
        totalErrors: results.reduce((sum, r) => sum + r.errors.length, 0),
      },
      groupResults: results.map(r => ({
        groupName: r.groupName,
        approved: r.approved.length,
        rejected: r.rejected.length,
        waitlisted: r.waitlisted.length,
        errors: r.errors,
        details: {
          approvedJids: r.approved,
          rejectedJids: r.rejected,
          waitlistedJids: r.waitlisted,
        },
        // NEW: Detailed per-user decisions with reasons
        userDecisions: r.userDecisions,
      }))
    };

    // Save report to file
    const reportsDir = path.join(__dirname, '..', 'reports', 'join-requests');
    if (!fs.existsSync(reportsDir)) {
      fs.mkdirSync(reportsDir, { recursive: true });
    }

    const reportFilename = `join-request-report-${new Date().toISOString().replace(/[:.]/g, '-')}.json`;
    const reportPath = path.join(reportsDir, reportFilename);
    fs.writeFileSync(reportPath, JSON.stringify(report, null, 2));

    // Print summary
    console.log('\n' + '='.repeat(60));
    console.log('PROCESSING COMPLETE - SUMMARY');
    console.log('='.repeat(60));
    console.log(`Total Groups Processed: ${report.summary.totalGroups}`);
    console.log(`✅ Total Approved: ${report.summary.totalApproved}`);
    console.log(`❌ Total Rejected (Bots): ${report.summary.totalRejected}`);
    console.log(`⏳ Total Waitlisted: ${report.summary.totalWaitlisted}`);
    console.log(`⚠️  Total Errors: ${report.summary.totalErrors}`);
    console.log('\nDetailed Results by Group:');
    console.log('-'.repeat(60));

    results.forEach(r => {
      if (r.approved.length > 0 || r.rejected.length > 0 || r.waitlisted.length > 0 || r.errors.length > 0) {
        console.log(`\n📱 ${r.groupName}`);

        // Show approved users with reasons
        if (r.approved.length > 0) {
          console.log(`   ✅ Approved: ${r.approved.length}`);
          r.userDecisions
            .filter(u => u.decision === 'approved')
            .forEach(user => {
              console.log(`      - +${user.phone}`);
              console.log(`        ${user.explanation}`);
            });
        }

        // Show rejected users with detailed reasons
        if (r.rejected.length > 0) {
          console.log(`   ❌ Rejected: ${r.rejected.length}`);
          r.userDecisions
            .filter(u => u.decision === 'rejected')
            .forEach(user => {
              console.log(`      - +${user.phone}`);
              console.log(`        ${user.explanation}`);
            });
        }

        // Show waitlisted users with reasons
        if (r.waitlisted.length > 0) {
          console.log(`   ⏳ Waitlisted: ${r.waitlisted.length}`);
          r.userDecisions
            .filter(u => u.decision === 'waitlisted')
            .forEach(user => {
              console.log(`      - +${user.phone}`);
              console.log(`        ${user.explanation}`);
            });
        }

        if (r.errors.length > 0) {
          console.log(`   ⚠️  Errors: ${r.errors.join(', ')}`);
        }
      }
    });

    console.log('\n' + '='.repeat(60));
    console.log(`Report saved to: ${reportPath}`);
    console.log('='.repeat(60));

    process.exit(0);
  } catch (error) {
    console.error(`[${new Date().toISOString()}] Error:`, error);
    process.exit(1);
  }
}

main();
