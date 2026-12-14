/**
 * The bot's WhatsApp layer: WAHA (GOWS engine). Import WhatsApp types and helpers from here.
 */
export {
  WAMessage,
  WAMessageKey,
  WAMessageContent,
  WhatsAppClient,
  GroupMetadata,
  GroupParticipant,
  ParticipantUpdateResult,
  WAEventMap,
} from './types';
export { normalizeUserJid, isStaleMessage } from './convert';
export { downloadMessageMedia } from './media';
export { WahaClient } from './client';
