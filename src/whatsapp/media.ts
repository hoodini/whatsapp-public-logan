/**
 * Media download for incoming messages.
 *
 * WAHA downloads and decrypts media itself and serves the file over HTTP;
 * downloadMessageMedia(message) fetches that file as a Buffer.
 */
import { getWahaConfig, wahaDownload, wahaRequest, WahaError } from './waha-http';
import { getWahaExtras, serializeMessageKey, toWahaChatId } from './convert';
import { WAMessage } from './types';

/** Ask WAHA to (re)download the media of a stored message and return its file URL. */
async function requestMediaUrl(message: WAMessage): Promise<string | null> {
  const { session } = getWahaConfig();
  const chatId = toWahaChatId(message.key.remoteJid || '');
  const messageId = getWahaExtras(message)?.id || serializeMessageKey(message.key);
  if (!chatId || !messageId) return null;
  const res = await wahaRequest<any>(
    'GET',
    `/api/${encodeURIComponent(session)}/chats/${encodeURIComponent(chatId)}/messages/${encodeURIComponent(messageId)}`,
    undefined,
    { query: { downloadMedia: true }, timeoutMs: 90_000 },
  );
  return res?.media?.url || null;
}

export async function downloadMessageMedia(message: WAMessage): Promise<Buffer> {
  const extras = getWahaExtras(message);
  const readyUrl = extras?.media?.url || null;

  if (readyUrl) {
    try {
      return await wahaDownload(readyUrl);
    } catch (err) {
      // WAHA deletes downloaded files after a few minutes - fall through and ask for a fresh copy
      if (!(err instanceof WahaError) || (err.status !== 404 && err.status !== 410)) throw err;
    }
  }

  const freshUrl = await requestMediaUrl(message);
  if (!freshUrl) throw new Error('Media is not available from WAHA for this message');
  if (extras) extras.media = { ...(extras.media || {}), url: freshUrl };
  return wahaDownload(freshUrl);
}
