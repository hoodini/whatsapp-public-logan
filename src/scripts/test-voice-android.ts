/**
 * Test Voice Message Script for Android Compatibility
 * Sends a single TTS test to one group (CLI argument, or the first configured group)
 *
 * IMPORTANT: Stop the main bot before running this to avoid session conflicts.
 * Usage: npm run build && node dist/scripts/test-voice-android.js
 */

import 'dotenv/config';
import { initSupabase } from '../supabase';
import { ALLOWED_GROUPS } from '../config';
import { connectToWhatsApp, getSocket, isConnected, waitForStability } from '../connection';
import { textToSpeech } from '../services/elevenlabs';

// Target group: first CLI argument, or the first group in logan.config.json
const WEEV_CODING_GROUP = process.argv[2] || ALLOWED_GROUPS.find(g => g.id.endsWith('@g.us'))?.id || '';

async function sendTestVoiceMessage(): Promise<void> {
  console.log('[TEST] Starting Android voice message test...');

  // Initialize Supabase
  await initSupabase();

  // Connect to WhatsApp (with dummy message handler)
  console.log('[TEST] Connecting to WhatsApp...');
  await connectToWhatsApp(async () => {
    // Dummy handler - we don't need to process messages for this test
  });

  // Wait for connection stability
  console.log('[TEST] Waiting for stable connection...');
  await waitForStability();

  // Check connection
  if (!isConnected()) {
    console.error('[TEST] WhatsApp not connected');
    process.exit(1);
  }

  const sock = getSocket();
  if (!sock) {
    console.error('[TEST] Socket not available');
    process.exit(1);
  }

  // Check ElevenLabs configuration
  if (!process.env.ELEVENLABS_API_KEY) {
    console.error('[TEST] ELEVENLABS_API_KEY not configured');
    process.exit(1);
  }

  try {
    // Generate test message (simple Hebrew message)
    const testText = 'היי חברים, זה מסר בדיקה להקלטות קוליות. אם אתם שומעים את זה באנדרואיד, התיקון עובד!';

    console.log('[TEST] Generating voice message...');
    console.log(`[TEST] Text: ${testText}`);

    // Convert to speech (this now returns Opus/OGG format)
    const audioBuffer = await textToSpeech(testText);

    if (!audioBuffer) {
      console.error('[TEST] Failed to generate audio');
      process.exit(1);
    }

    console.log(`[TEST] Audio generated: ${audioBuffer.length} bytes`);
    console.log(`[TEST] Sending to ${WEEV_CODING_GROUP}...`);

    // Send voice message with new Opus/OGG mimetype
    const result = await sock.sendMessage(WEEV_CODING_GROUP, {
      audio: audioBuffer,
      mimetype: 'audio/ogg; codecs=opus',
      ptt: true // Push-to-talk (voice note)
    });

    console.log('[TEST] ✅ Voice message sent successfully!');
    console.log(`[TEST] Message ID: ${result?.key?.id || 'unknown'}`);
    console.log('[TEST] Please check Android devices to confirm playback works');

    process.exit(0);
  } catch (error) {
    console.error('[TEST] ❌ Failed to send voice message:', error);
    process.exit(1);
  }
}

// Run test
sendTestVoiceMessage();
