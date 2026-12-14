import * as fs from 'fs';
import * as path from 'path';
import { AllowedGroup } from './types';

// Who and where: the admin, the monitored groups and the groups with relaxed rules
// live in logan.config.json (copy logan.config.example.json and fill in your own).
// Group order matters for the Shabbat lock - put priority groups first.
interface LoganConfig {
  /** Phone number (digits only, with country code) of the owner/admin. */
  adminNumber: string;
  /** Groups and channels to monitor - only messages from these are saved and moderated. */
  groups: AllowedGroup[];
  /** Groups where every member may talk to the bot by name (text only). */
  freeChatGroups: string[];
  /** Groups where the bot answers every member, not just the admin. */
  publicResponseGroups: string[];
  /** Group whose members may use the tool agent (video, landing pages, commands). */
  publicAgentGroup: string;
  /** Group whose members may use web search. */
  webSearchGroup: string;
}

function loadLoganConfig(): LoganConfig {
  const empty: LoganConfig = { adminNumber: '', groups: [], freeChatGroups: [], publicResponseGroups: [], publicAgentGroup: '', webSearchGroup: '' };
  const candidates = [
    process.env.LOGAN_CONFIG_FILE,
    path.resolve(process.cwd(), 'logan.config.json'),
    path.resolve(__dirname, '..', 'logan.config.json'),
  ].filter(Boolean) as string[];
  for (const file of candidates) {
    if (!fs.existsSync(file)) continue;
    try {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
      return {
        adminNumber: String(parsed.adminNumber || '').replace(/[^0-9]/g, ''),
        groups: Array.isArray(parsed.groups) ? parsed.groups.filter((g: any) => g && g.id && g.name) : [],
        freeChatGroups: Array.isArray(parsed.freeChatGroups) ? parsed.freeChatGroups : [],
        publicResponseGroups: Array.isArray(parsed.publicResponseGroups) ? parsed.publicResponseGroups : [],
        publicAgentGroup: String(parsed.publicAgentGroup || ''),
        webSearchGroup: String(parsed.webSearchGroup || ''),
      };
    } catch (err) {
      console.error(`[CONFIG] ${file} is not valid JSON: ${(err as Error).message}`);
      return empty;
    }
  }
  console.error('[CONFIG] logan.config.json not found - no groups are monitored. Copy logan.config.example.json to logan.config.json and fill it in.');
  return empty;
}

const loganConfig = loadLoganConfig();

/** The owner/admin phone number (digits only). Empty when not configured. */
export const ADMIN_NUMBER = loganConfig.adminNumber;
export const FREE_CHAT_GROUP_IDS = new Set(loganConfig.freeChatGroups);
export const PUBLIC_RESPONSE_GROUP_IDS = new Set(loganConfig.publicResponseGroups);
export const PUBLIC_AGENT_GROUP_ID = loganConfig.publicAgentGroup;
export const WEB_SEARCH_GROUP_ID = loganConfig.webSearchGroup;

// Groups and Channels to monitor - only messages from these will be saved
export const ALLOWED_GROUPS: AllowedGroup[] = loganConfig.groups;

// Set of allowed group IDs for fast lookup
export const ALLOWED_GROUP_IDS = new Set(ALLOWED_GROUPS.map(g => g.id));

// Message types that are considered content (vs system messages)
export const CONTENT_MESSAGE_TYPES = new Set([
  'text',
  'image',
  'video',
  'audio',
  'document',
  'sticker',
  'voice',
  'contact',
  'location',
  'live_location',
  'poll',
  'view_once',
  'edited',
  'button',
  'list',
  'template',
  'interactive',
  'interactive_response',
  'ephemeral',
]);


// Join Request Auto-Processing Settings
export const AUTO_PROCESS_JOIN_REQUESTS = process.env.AUTO_PROCESS_JOIN_REQUESTS === 'true';
export const JOIN_REQUEST_BOT_THRESHOLD = parseInt(process.env.JOIN_REQUEST_BOT_THRESHOLD || '3', 10);
export const MAX_GROUP_SIZE = parseInt(process.env.MAX_GROUP_SIZE || '1024', 10);
export const JOIN_REQUEST_PROCESS_TIME = process.env.JOIN_REQUEST_PROCESS_TIME || '09:00'; // Daily processing time (HH:MM)

// Group Cleanup Settings (bot/inactive member removal)
export const GROUP_CLEANUP_ENABLED = process.env.GROUP_CLEANUP_ENABLED === 'true';
export const GROUP_CLEANUP_BOT_THRESHOLD = parseInt(process.env.GROUP_CLEANUP_BOT_THRESHOLD || '4', 10);
export const GROUP_CLEANUP_DAY = parseInt(process.env.GROUP_CLEANUP_DAY || '0', 10); // 0=Sunday
export const GROUP_CLEANUP_TIME = process.env.GROUP_CLEANUP_TIME || '10:00'; // Weekly cleanup time (HH:MM)
