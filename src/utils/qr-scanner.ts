/**
 * QR Code Scanner
 *
 * Spammers moved from pasting chat.whatsapp.com links (which the strict
 * group-link rule kills on sight) to posting the SAME invite as a QR code
 * image with an innocent-looking caption. This decodes QR codes out of
 * WhatsApp image messages so the payload can be fed through the exact same
 * link rules as text.
 *
 * Pure JS on purpose - jsQR + jpeg-js + pngjs have no native build step, so a
 * broken platform binary can never take the bot down. Every dependency is
 * loaded lazily inside try/catch: if a module is missing, QR scanning degrades
 * to "no payloads found" and text-based detection still runs.
 */

import { downloadMessageMedia, WAMessage, WAMessageContent } from '../whatsapp';

// Scanning is on by default; set SPAM_QR_SCAN=false to disable entirely.
const QR_SCAN_ENABLED = process.env.SPAM_QR_SCAN !== 'false';

// Guard rails - a spam QR is a small generated image, never a 20MB photo.
const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
// Above this pixel count we downscale before decoding (pure-JS decode cost).
const MAX_PIXELS = 2_000_000;
// A hanging CDN fetch must never stall the message pipeline.
const DOWNLOAD_TIMEOUT_MS = 10_000;

interface RgbaImage {
  data: Uint8ClampedArray;
  width: number;
  height: number;
}

/** Pull the imageMessage out of any wrapper form (view-once / ephemeral). */
function getImageNode(message: WAMessage): WAMessageContent | null {
  const msg = message.message;
  if (!msg) return null;
  return (
    msg.imageMessage ||
    msg.viewOnceMessage?.message?.imageMessage ||
    msg.viewOnceMessageV2?.message?.imageMessage ||
    msg.viewOnceMessageV2Extension?.message?.imageMessage ||
    msg.ephemeralMessage?.message?.imageMessage ||
    null
  );
}

export function messageHasImage(message: WAMessage): boolean {
  return getImageNode(message) !== null;
}

/** Decode JPEG/PNG/WebP bytes into raw RGBA. Returns null for unsupported input. */
function decodeToRgba(buffer: Buffer, mimetype: string | null | undefined): RgbaImage | null {
  const mime = (mimetype || '').toLowerCase();

  // PNG: magic bytes are authoritative, mimetype is not always accurate
  const isPng = buffer.length > 8 && buffer.readUInt32BE(0) === 0x89504e47;
  if (isPng || mime.includes('png')) {
    try {
      const { PNG } = require('pngjs');
      const png = PNG.sync.read(buffer);
      return { data: new Uint8ClampedArray(png.data), width: png.width, height: png.height };
    } catch (error) {
      console.error(`[${new Date().toISOString()}] [QR] PNG decode failed:`, (error as Error).message);
      return null;
    }
  }

  // Default to JPEG - WhatsApp re-encodes almost every shared image to JPEG
  try {
    const jpeg = require('jpeg-js');
    const raw = jpeg.decode(buffer, { useTArray: true, formatAsRGBA: true });
    return { data: new Uint8ClampedArray(raw.data), width: raw.width, height: raw.height };
  } catch (error) {
    console.error(`[${new Date().toISOString()}] [QR] JPEG decode failed:`, (error as Error).message);
    return null;
  }
}

/** Nearest-neighbour downscale - plenty for locating a QR finder pattern. */
function downscale(image: RgbaImage, factor: number): RgbaImage {
  const width = Math.max(1, Math.floor(image.width / factor));
  const height = Math.max(1, Math.floor(image.height / factor));
  const data = new Uint8ClampedArray(width * height * 4);

  for (let y = 0; y < height; y++) {
    const srcY = Math.min(image.height - 1, Math.floor(y * factor));
    for (let x = 0; x < width; x++) {
      const srcX = Math.min(image.width - 1, Math.floor(x * factor));
      const src = (srcY * image.width + srcX) * 4;
      const dst = (y * width + x) * 4;
      data[dst] = image.data[src];
      data[dst + 1] = image.data[src + 1];
      data[dst + 2] = image.data[src + 2];
      data[dst + 3] = image.data[src + 3];
    }
  }

  return { data, width, height };
}

/**
 * Decode every QR payload found in a WhatsApp image message.
 * Never throws - any failure returns an empty array so the caller's spam
 * pipeline continues on text signals alone.
 */
export async function scanImageForQrCodes(message: WAMessage): Promise<string[]> {
  if (!QR_SCAN_ENABLED) return [];

  const imageNode = getImageNode(message);
  if (!imageNode) return [];

  const declaredSize = Number(imageNode.fileLength || 0);
  if (declaredSize > MAX_IMAGE_BYTES) {
    console.log(`[${new Date().toISOString()}] [QR] Image too large (${declaredSize} bytes) - skipping scan`);
    return [];
  }

  const startedAt = Date.now();

  try {
    const buffer = (await Promise.race([
      downloadMessageMedia(message),
      new Promise((_, reject) =>
        setTimeout(() => reject(new Error('media download timed out')), DOWNLOAD_TIMEOUT_MS),
      ),
    ])) as Buffer;
    if (!buffer || buffer.length === 0 || buffer.length > MAX_IMAGE_BYTES) return [];

    let image = decodeToRgba(buffer, imageNode.mimetype);
    if (!image) return [];

    if (image.width * image.height > MAX_PIXELS) {
      const factor = Math.ceil(Math.sqrt((image.width * image.height) / MAX_PIXELS));
      image = downscale(image, factor);
    }

    const jsQR = require('jsqr').default || require('jsqr');
    const result = jsQR(image.data, image.width, image.height, { inversionAttempts: 'attemptBoth' });

    const elapsed = Date.now() - startedAt;
    if (!result?.data) {
      console.log(`[${new Date().toISOString()}] [QR] No QR code found (${elapsed}ms, ${image.width}x${image.height})`);
      return [];
    }

    console.log(`[${new Date().toISOString()}] [QR] Decoded QR payload in ${elapsed}ms: ${result.data.substring(0, 120)}`);
    return [result.data];
  } catch (error) {
    console.error(`[${new Date().toISOString()}] [QR] Scan failed:`, (error as Error).message);
    return [];
  }
}
