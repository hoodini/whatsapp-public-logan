/**
 * Audio Converter Utility
 * Converts MP3 audio to Opus/OGG format for WhatsApp compatibility
 *
 * WhatsApp on Android requires Opus codec in OGG container for PTT (voice notes).
 * iPhones are more permissive, but Android strictly enforces this format.
 */

import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import ffmpeg from 'fluent-ffmpeg';
import ffmpegPath from '@ffmpeg-installer/ffmpeg';

// Set FFmpeg path
ffmpeg.setFfmpegPath(ffmpegPath.path);

/**
 * Convert MP3 audio buffer to Opus/OGG format for WhatsApp compatibility
 * @param mp3Buffer - Input MP3 audio as Buffer
 * @returns Promise<Buffer> - Opus/OGG audio buffer
 */
export async function mp3ToOpus(mp3Buffer: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    // Create temporary input file
    const tempDir = os.tmpdir();
    const inputPath = path.join(tempDir, `voice-input-${Date.now()}.mp3`);
    const outputPath = path.join(tempDir, `voice-output-${Date.now()}.ogg`);

    try {
      // Write MP3 buffer to temp file
      fs.writeFileSync(inputPath, mp3Buffer);

      // Convert to Opus/OGG
      ffmpeg(inputPath)
        .audioCodec('libopus')
        .audioBitrate('32k') // WhatsApp voice notes use low bitrate
        .audioChannels(1) // Mono audio
        .audioFrequency(16000) // 16kHz sample rate (WhatsApp standard)
        .format('ogg')
        .on('end', () => {
          try {
            // Read output file
            const opusBuffer = fs.readFileSync(outputPath);

            // Clean up temp files
            fs.unlinkSync(inputPath);
            fs.unlinkSync(outputPath);

            console.log(`[AUDIO] Converted MP3 (${mp3Buffer.length} bytes) to Opus/OGG (${opusBuffer.length} bytes)`);
            resolve(opusBuffer);
          } catch (error) {
            reject(new Error(`Failed to read converted audio: ${error}`));
          }
        })
        .on('error', (error) => {
          // Clean up temp files on error
          try {
            if (fs.existsSync(inputPath)) fs.unlinkSync(inputPath);
            if (fs.existsSync(outputPath)) fs.unlinkSync(outputPath);
          } catch (cleanupError) {
            console.error('[AUDIO] Error cleaning up temp files:', cleanupError);
          }

          reject(new Error(`FFmpeg conversion failed: ${error.message}`));
        })
        .save(outputPath);
    } catch (error) {
      // Clean up on write error
      try {
        if (fs.existsSync(inputPath)) fs.unlinkSync(inputPath);
      } catch (cleanupError) {
        console.error('[AUDIO] Error cleaning up temp files:', cleanupError);
      }

      reject(new Error(`Failed to write input audio: ${error}`));
    }
  });
}

/**
 * Check if FFmpeg is available
 */
export function isFFmpegAvailable(): boolean {
  try {
    return fs.existsSync(ffmpegPath.path);
  } catch (error) {
    return false;
  }
}
