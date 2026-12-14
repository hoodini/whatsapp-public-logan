/**
 * End-to-end check of the QR decode path: generate a QR containing a
 * WhatsApp invite link, run it through the same decode pipeline the spam
 * detector uses, and assert the payload comes back.
 */
import * as QRCode from 'qrcode';
import * as jpeg from 'jpeg-js';
import { PNG } from 'pngjs';
const jsQR = require('jsqr');

const PAYLOAD = 'https://chat.whatsapp.com/ABCDEFGHIJKLMNOPQRSTUV';

(async () => {
  // 1. PNG path
  const pngBuffer = await QRCode.toBuffer(PAYLOAD, { type: 'png', width: 512, margin: 4 });
  const png = PNG.sync.read(pngBuffer);
  const pngResult = jsQR(new Uint8ClampedArray(png.data), png.width, png.height, { inversionAttempts: 'attemptBoth' });
  console.log(`PNG  ${pngResult?.data === PAYLOAD ? 'PASS' : 'FAIL'} -> ${pngResult?.data}`);

  // 2. JPEG path (what WhatsApp actually re-encodes shared images to)
  const jpegBuffer = jpeg.encode({ data: Buffer.from(png.data), width: png.width, height: png.height }, 85).data;
  const raw = jpeg.decode(jpegBuffer, { useTArray: true, formatAsRGBA: true });
  const jpegResult = jsQR(new Uint8ClampedArray(raw.data), raw.width, raw.height, { inversionAttempts: 'attemptBoth' });
  console.log(`JPEG ${jpegResult?.data === PAYLOAD ? 'PASS' : 'FAIL'} -> ${jpegResult?.data}`);

  const ok = pngResult?.data === PAYLOAD && jpegResult?.data === PAYLOAD;
  console.log(ok ? 'QR DECODE OK' : 'QR DECODE BROKEN');
  process.exit(ok ? 0 : 1);
})();
