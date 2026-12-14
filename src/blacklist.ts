import { WhatsAppClient, GroupMetadata, normalizeUserJid } from './whatsapp';
import * as fs from 'fs';
import * as path from 'path';
import { ALLOWED_GROUPS, ALLOWED_GROUP_IDS } from './config';
import { isCurrentlyShabbat, areGroupsAlreadyLocked } from './shabbatLocker';
import { getSupabaseClient } from './supabase';

// ============================================
// Configuration
// ============================================

// Enforcement is ON by default - set BLACKLIST_ENFORCEMENT_ENABLED=false to disable
const ENFORCEMENT_ENABLED = process.env.BLACKLIST_ENFORCEMENT_ENABLED !== 'false';
const SPAM_WHITELIST = (process.env.SPAM_WHITELIST || '').split(',').filter(Boolean);
const ADMIN_NOTIFY = (process.env.SPAM_ADMIN_NOTIFY || process.env.SPAM_WHITELIST || '').split(',').filter(Boolean);
// A prefix cluster is "hot" once this many blacklisted numbers share it
const HOT_PREFIX_MIN = parseInt(process.env.BLACKLIST_HOT_PREFIX_MIN || '3', 10);
// Delay between consecutive removals during a sweep (avoid rate-limit flags)
const REMOVAL_DELAY_MS = parseInt(process.env.BLACKLIST_REMOVAL_DELAY_MS || '2500', 10);

const BLACKLIST_FILE = path.join(process.cwd(), 'blacklist.json');
const REMOVAL_LEDGER_DIR = path.join(process.cwd(), 'reports', 'removals');
const REMOVAL_LEDGER_FILE = path.join(REMOVAL_LEDGER_DIR, 'removal-events.jsonl');

// ============================================
// Types
// ============================================

export type BlacklistSource =
  | 'spam_removal'          // Logan removed the user for spamming
  | 'group_link_violation'  // sent a WhatsApp group invite link without permission
  | 'join_request_rejected' // rejected as bot/spam at the door
  | 'blacklist_rejoin'      // tried to get back in while blacklisted
  | 'historical_log'        // mined from old logs/reports
  | 'manual';               // added by the operator via API/script

export interface EnforcementRecord {
  groupId: string;
  groupName: string;
  action: 'removed' | 'rejected' | 'remove_failed' | 'blocked' | 'unblocked';
  at: string;
}

export interface BlacklistEntry {
  /** Primary key: digits-only phone number if known, otherwise digits-only LID */
  key: string;
  /** Digits-only phone number (from @s.whatsapp.net / participantPn), if known */
  phone: string | null;
  /** Digits-only LID (from @lid), if known */
  lid: string | null;
  /** All raw JID forms ever observed for this user */
  jids: string[];
  sources: BlacklistSource[];
  reasons: string[];
  /** Preview of the offending message, when available */
  evidence: string | null;
  riskScore: number;
  /** Hot-prefix clusters this number belongs to (correlation flags) */
  prefixFlags: string[];
  rejoinAttempts: number;
  enforcement: EnforcementRecord[];
  addedAt: string;
  updatedAt: string;
}

interface BlacklistFile {
  version: number;
  updatedAt: string;
  entries: BlacklistEntry[];
}

export interface AddToBlacklistInput {
  /** Any identifier: full JID (@s.whatsapp.net / @lid), bare digits, or +phone */
  jid: string;
  /** Explicit phone-format identifier when known (e.g. key.participantPn) */
  phoneJid?: string | null;
  source: BlacklistSource;
  reason: string;
  evidence?: string | null;
  /** Only pass groupId/groupName when a removal from that group has actually SUCCEEDED */
  confirmedRemovalGroupId?: string;
  confirmedRemovalGroupName?: string;
}

// ============================================
// State
// ============================================

const entries = new Map<string, BlacklistEntry>();   // key -> entry
const aliasIndex = new Map<string, string>();        // any digits form -> entry key
let hotPrefixCache: Map<string, number> | null = null;
let initialized = false;
let sweepInProgress = false;
let sweepPending = false;

function log(msg: string): void {
  console.log(`[${new Date().toISOString()}] [Blacklist] ${msg}`);
}

function logError(msg: string, err?: unknown): void {
  console.error(`[${new Date().toISOString()}] [Blacklist] ${msg}`, err ?? '');
}

// ============================================
// Normalization helpers
// ============================================

/** Strip JID suffix, device suffix and '+' -> digits only. Returns '' if nothing usable. */
export function normalizeId(id: string | null | undefined): string {
  if (!id) return '';
  return id
    .replace(/@.*$/, '')
    .replace(/:\d+$/, '')
    .replace(/^\+/, '')
    .replace(/\D/g, '');
}

function isLidJid(id: string): boolean {
  return id.endsWith('@lid');
}

function isPhoneJid(id: string): boolean {
  return id.endsWith('@s.whatsapp.net');
}

/**
 * Heuristic for bare digit strings (no @suffix): real phone numbers in our
 * communities are <= 13 digits; WhatsApp LIDs are typically 13-15 digits.
 * Only used when the identifier carries no @lid / @s.whatsapp.net suffix.
 */
function looksLikeLid(digits: string): boolean {
  return digits.length >= 14;
}

/** Whitelist match on ANY identifier form (digit-normalized). */
export function isWhitelistedId(...ids: Array<string | null | undefined>): boolean {
  for (const id of ids) {
    if (!id) continue;
    const digits = normalizeId(id);
    if (!digits) continue;
    if (SPAM_WHITELIST.some(w => normalizeId(w) === digits || w === id)) return true;
  }
  return false;
}

// ============================================
// Persistence
// ============================================

function ensureInit(): void {
  if (!initialized) initBlacklist();
}

function rebuildAliasIndex(): void {
  aliasIndex.clear();
  for (const entry of entries.values()) {
    aliasIndex.set(entry.key, entry.key);
    if (entry.phone) aliasIndex.set(entry.phone, entry.key);
    if (entry.lid) aliasIndex.set(entry.lid, entry.key);
    for (const jid of entry.jids) {
      const digits = normalizeId(jid);
      if (digits) aliasIndex.set(digits, entry.key);
    }
  }
  hotPrefixCache = null;
}

function saveBlacklist(): void {
  if (!initialized) {
    // Guard against wiping blacklist.json from a code path that never loaded it
    logError('saveBlacklist called before initBlacklist - refusing to write');
    return;
  }
  try {
    const data: BlacklistFile = {
      version: 1,
      updatedAt: new Date().toISOString(),
      entries: Array.from(entries.values()),
    };
    // Per-process tmp name so a script + the bot writing concurrently
    // cannot corrupt each other's tmp file mid-write
    const tmpFile = `${BLACKLIST_FILE}.${process.pid}.tmp`;
    fs.writeFileSync(tmpFile, JSON.stringify(data, null, 2), 'utf-8');
    fs.renameSync(tmpFile, BLACKLIST_FILE);
  } catch (err) {
    logError('Failed to save blacklist file:', err);
  }
}

export function initBlacklist(): void {
  if (initialized) return;
  try {
    if (fs.existsSync(BLACKLIST_FILE)) {
      const raw = fs.readFileSync(BLACKLIST_FILE, 'utf-8');
      const data = JSON.parse(raw) as BlacklistFile;
      for (const entry of data.entries || []) {
        if (entry?.key) entries.set(entry.key, entry);
      }
      rebuildAliasIndex();
      initialized = true;
      log(`Loaded ${entries.size} blacklist entries (enforcement: ${ENFORCEMENT_ENABLED ? 'ON' : 'OFF'})`);
    } else {
      initialized = true;
      log(`No blacklist file yet at ${BLACKLIST_FILE} - starting empty (enforcement: ${ENFORCEMENT_ENABLED ? 'ON' : 'OFF'})`);
    }
  } catch (err) {
    // Preserve the unreadable file before any save can overwrite it
    logError('Failed to load blacklist file:', err);
    try {
      const backup = `${BLACKLIST_FILE}.corrupt-${Date.now()}`;
      fs.copyFileSync(BLACKLIST_FILE, backup);
      logError(`Corrupt blacklist preserved at ${backup} - starting empty`);
    } catch {
      // nothing more we can do
    }
    initialized = true;
  }
}

// ============================================
// Supabase sync (best-effort backup; local file is source of truth)
// ============================================

async function syncEntriesToSupabase(toSync: BlacklistEntry[]): Promise<void> {
  const supabase = getSupabaseClient();
  if (!supabase) {
    log('Supabase client not initialized - skipping blacklist backup sync');
    return;
  }
  if (toSync.length === 0) return;

  try {
    const rows = toSync.map(e => ({
      key: e.key,
      phone: e.phone,
      lid: e.lid,
      jids: e.jids,
      sources: e.sources,
      reasons: e.reasons,
      evidence: e.evidence,
      risk_score: e.riskScore,
      prefix_flags: e.prefixFlags,
      rejoin_attempts: e.rejoinAttempts,
      enforcement: e.enforcement,
      added_at: e.addedAt,
      updated_at: e.updatedAt,
    }));
    const { error } = await supabase.from('spam_blacklist').upsert(rows, { onConflict: 'key' });
    if (error) {
      // Table may not exist yet (migration 004 not applied) - non-fatal
      logError(`Supabase sync failed (apply migrations/004_create_spam_blacklist.sql?): ${error.message}`);
    }
  } catch (err) {
    logError('Supabase sync exception:', err);
  }
}

/** Await a full backup sync of every entry (used by scripts before exit). */
export async function flushBlacklistToSupabase(): Promise<void> {
  ensureInit();
  await syncEntriesToSupabase(Array.from(entries.values()));
}

// ============================================
// Prefix correlation
// ============================================

/**
 * Extract prefix cluster keys from a phone number (digits only).
 * Israeli numbers cluster at the operator level (972XX), NANP at 1+area code,
 * everything else at generic 4/5-digit prefixes. Identifiers longer than 13
 * digits are almost certainly LIDs, which are opaque - no prefix for those.
 */
export function extractPrefixes(phone: string): string[] {
  if (!phone || phone.length < 7 || phone.length > 13) return [];
  if (phone.startsWith('972')) {
    return [phone.substring(0, 5)]; // e.g. 97256, 97259
  }
  if (phone.length === 11 && phone.startsWith('1')) {
    return [phone.substring(0, 4)]; // 1 + US/CA area code
  }
  return [phone.substring(0, 4), phone.substring(0, 5)];
}

function computeHotPrefixes(): Map<string, number> {
  if (hotPrefixCache) return hotPrefixCache;
  const counts = new Map<string, number>();
  for (const entry of entries.values()) {
    if (!entry.phone) continue; // LIDs are opaque IDs - no meaningful prefix
    for (const prefix of extractPrefixes(entry.phone)) {
      counts.set(prefix, (counts.get(prefix) || 0) + 1);
    }
  }
  const hot = new Map<string, number>();
  for (const [prefix, count] of counts) {
    if (count >= HOT_PREFIX_MIN) hot.set(prefix, count);
  }
  hotPrefixCache = hot;
  return hot;
}

/** Hot prefix clusters among blacklisted numbers, sorted by size. */
export function getHotPrefixes(): Array<{ prefix: string; count: number }> {
  ensureInit();
  return Array.from(computeHotPrefixes().entries())
    .map(([prefix, count]) => ({ prefix, count }))
    .sort((a, b) => b.count - a.count);
}

/**
 * Correlation check for a NOT-yet-blacklisted sender: does their number share a
 * prefix with a known spam cluster? Used to boost spam-detection confidence.
 */
export function getCorrelationBoost(senderId: string | null | undefined): {
  matches: string[];
  boost: number;
} {
  ensureInit();
  const digits = normalizeId(senderId);
  if (!digits || looksLikeLid(digits)) return { matches: [], boost: 0 };
  const hot = computeHotPrefixes();
  const matches = extractPrefixes(digits).filter(p => hot.has(p));
  // +0.1 confidence per hot-cluster match, capped at +0.2
  return { matches, boost: Math.min(matches.length * 0.1, 0.2) };
}

// ============================================
// Risk scoring
// ============================================

const SOURCE_BASE_SCORE: Record<BlacklistSource, number> = {
  manual: 60,
  spam_removal: 50,
  group_link_violation: 50,
  historical_log: 40,
  blacklist_rejoin: 25,
  join_request_rejected: 15,
};

const SUSPICIOUS_NUMBER_PATTERNS = [
  /^(\d)\1{8,}/,                        // repeating digits
  /^(012|123|234|345|456|567|678|789)/, // sequential patterns
];

function computeRiskScore(entry: BlacklistEntry): number {
  let score = Math.max(...entry.sources.map(s => SOURCE_BASE_SCORE[s] ?? 20), 0);
  // Correlation: membership in hot prefix clusters
  score += Math.min(entry.prefixFlags.length * 10, 20);
  // Structural suspicion of the number itself
  if (entry.phone && SUSPICIOUS_NUMBER_PATTERNS.some(p => p.test(entry.phone!))) {
    score += 5;
  }
  // Persistence: every rejoin attempt raises the score
  score += Math.min(entry.rejoinAttempts * 10, 30);
  return Math.min(score, 100);
}

/** Recompute prefix flags + risk scores for every entry (after any change). */
export function recomputeAllScores(): void {
  hotPrefixCache = null;
  const hot = computeHotPrefixes();
  for (const entry of entries.values()) {
    entry.prefixFlags = entry.phone
      ? extractPrefixes(entry.phone).filter(p => hot.has(p))
      : [];
    entry.riskScore = computeRiskScore(entry);
  }
}

// ============================================
// Core API
// ============================================

export function isBlacklisted(id: string | null | undefined): boolean {
  if (!id) return false;
  ensureInit();
  const digits = normalizeId(id);
  return digits !== '' && aliasIndex.has(digits);
}

/**
 * Evidence tiers. STRONG sources prove actual spamming (a spam message was
 * deleted / the user was removed for spamming / the operator said so).
 * join_request_rejected is a WEAK heuristic (no profile picture + mass-join
 * modifier can flag real humans) and blacklist_rejoin is derivative of
 * whatever put the user on the list in the first place.
 *
 * Policy: WEAK-only entries are rejected at the door (join requests) but are
 * NEVER removed if they are already members of a group, never blocked, and
 * their messages are not auto-flagged. Being a current member in good
 * standing outranks a one-time door rejection.
 */
const STRONG_SOURCES: BlacklistSource[] = ['spam_removal', 'group_link_violation', 'manual', 'historical_log'];

function entryHasStrongEvidence(entry: BlacklistEntry): boolean {
  return entry.sources.some(s => STRONG_SOURCES.includes(s));
}

/** True only when the id is blacklisted WITH strong (removal-grade) evidence. */
export function isRemovalEnforced(id: string | null | undefined): boolean {
  if (!id) return false;
  const entry = getBlacklistEntry(id);
  return entry !== null && entryHasStrongEvidence(entry);
}

export function getBlacklistEntry(id: string): BlacklistEntry | null {
  ensureInit();
  const digits = normalizeId(id);
  const key = aliasIndex.get(digits);
  return key ? entries.get(key) ?? null : null;
}

export function getAllBlacklistEntries(): BlacklistEntry[] {
  ensureInit();
  return Array.from(entries.values()).sort((a, b) => b.riskScore - a.riskScore);
}

export function getBlacklistStats(): {
  total: number;
  withPhone: number;
  lidOnly: number;
  hotPrefixes: Array<{ prefix: string; count: number }>;
  enforcementEnabled: boolean;
} {
  ensureInit();
  const all = Array.from(entries.values());
  return {
    total: all.length,
    withPhone: all.filter(e => e.phone).length,
    lidOnly: all.filter(e => !e.phone).length,
    hotPrefixes: getHotPrefixes(),
    enforcementEnabled: ENFORCEMENT_ENABLED,
  };
}

/**
 * Shared upsert core for single adds and bulk import.
 * Does NOT save/sync - callers handle persistence.
 */
function upsertEntry(input: AddToBlacklistInput): { entry: BlacklistEntry | null; isNew: boolean } {
  const rawJid = input.jid;
  const digits = normalizeId(rawJid);
  if (!digits) {
    logError(`upsertEntry called with unusable id: "${rawJid}"`);
    return { entry: null, isNew: false };
  }
  if (isWhitelistedId(rawJid, input.phoneJid)) {
    log(`Refusing to blacklist whitelisted user ${digits}`);
    return { entry: null, isNew: false };
  }

  const phoneDigits = input.phoneJid ? normalizeId(input.phoneJid)
    : isPhoneJid(rawJid) ? digits
    : (!isLidJid(rawJid) && !looksLikeLid(digits)) ? digits
    : '';
  const lidDigits = isLidJid(rawJid) || looksLikeLid(digits) ? digits : '';

  const existingKey = aliasIndex.get(digits)
    || (phoneDigits && aliasIndex.get(phoneDigits))
    || (lidDigits && aliasIndex.get(lidDigits));
  const now = new Date().toISOString();
  let entry: BlacklistEntry;
  let isNew = false;

  if (existingKey && entries.has(existingKey)) {
    entry = entries.get(existingKey)!;
    if (!entry.sources.includes(input.source)) entry.sources.push(input.source);
    if (input.reason && !entry.reasons.includes(input.reason)) entry.reasons.push(input.reason);
    if (input.evidence && !entry.evidence) entry.evidence = input.evidence.substring(0, 300);
    if (phoneDigits && !entry.phone) entry.phone = phoneDigits;
    if (lidDigits && !entry.lid) entry.lid = lidDigits;
    if (!entry.jids.includes(rawJid)) entry.jids.push(rawJid);
    if (input.source === 'blacklist_rejoin') entry.rejoinAttempts += 1;
    entry.updatedAt = now;
  } else {
    isNew = true;
    entry = {
      key: phoneDigits || digits,
      phone: phoneDigits || null,
      lid: lidDigits || null,
      jids: [rawJid],
      sources: [input.source],
      reasons: input.reason ? [input.reason] : [],
      evidence: input.evidence ? input.evidence.substring(0, 300) : null,
      riskScore: 0,
      prefixFlags: [],
      rejoinAttempts: input.source === 'blacklist_rejoin' ? 1 : 0,
      enforcement: [],
      addedAt: now,
      updatedAt: now,
    };
    entries.set(entry.key, entry);
  }

  // Record enforcement ONLY when the caller confirms a removal already happened
  if (input.confirmedRemovalGroupId) {
    entry.enforcement.push({
      groupId: input.confirmedRemovalGroupId,
      groupName: input.confirmedRemovalGroupName || input.confirmedRemovalGroupId,
      action: 'removed',
      at: now,
    });
  }

  rebuildAliasIndex();
  return { entry, isNew };
}

/**
 * Add (or merge into) a blacklist entry. Never blacklists whitelisted users.
 * Returns the entry and whether it was newly created.
 */
export function addToBlacklist(input: AddToBlacklistInput): { entry: BlacklistEntry | null; isNew: boolean } {
  ensureInit();
  const result = upsertEntry(input);
  if (!result.entry) return result;

  // Recompute ALL scores - this addition may have pushed a prefix cluster
  // over the hot threshold, which affects other entries' flags too
  recomputeAllScores();
  saveBlacklist();
  void syncEntriesToSupabase([result.entry]);
  log(`${result.isNew ? 'Added' : 'Updated'} ${result.entry.key} (risk ${result.entry.riskScore}, sources: ${result.entry.sources.join(',')})`);
  return result;
}

/** Remove an entry. Returns the removed entry (so callers can unblock its JIDs). */
export function removeFromBlacklist(id: string): BlacklistEntry | null {
  ensureInit();
  const digits = normalizeId(id);
  const key = aliasIndex.get(digits);
  if (!key || !entries.has(key)) return null;
  const entry = entries.get(key)!;
  entries.delete(key);
  rebuildAliasIndex();
  recomputeAllScores();
  saveBlacklist();
  log(`Removed ${key} from blacklist`);
  // Best-effort delete from Supabase backup
  const supabase = getSupabaseClient();
  if (supabase) {
    supabase.from('spam_blacklist').delete().eq('key', key)
      .then(({ error }) => { if (error) logError(`Supabase delete failed: ${error.message}`); })
      .then(undefined, (err: unknown) => logError('Supabase delete exception:', err));
  }
  return entry;
}

/**
 * Bulk import (used by scripts/build-blacklist.ts). Single save at the end.
 */
export function importBlacklistEntries(items: AddToBlacklistInput[]): {
  added: number; merged: number; skippedWhitelisted: number; skippedInvalid: number;
} {
  ensureInit();
  let added = 0, merged = 0, skippedWhitelisted = 0, skippedInvalid = 0;
  for (const item of items) {
    const digits = normalizeId(item.jid);
    if (!digits) { skippedInvalid++; continue; }
    if (isWhitelistedId(item.jid, item.phoneJid)) { skippedWhitelisted++; continue; }
    const { entry, isNew } = upsertEntry(item);
    if (!entry) { skippedInvalid++; continue; }
    if (isNew) added++; else merged++;
  }
  recomputeAllScores();
  saveBlacklist();
  log(`Import complete: ${added} added, ${merged} merged, ${skippedWhitelisted} whitelisted skipped, ${skippedInvalid} invalid`);
  return { added, merged, skippedWhitelisted, skippedInvalid };
}

// ============================================
// Removal ledger (append-only record of every participant change we see)
// ============================================

export function logRemovalEvent(event: {
  type: string;
  groupId: string;
  groupName?: string;
  participant: string;
  author?: string;
  detail?: string;
}): void {
  try {
    if (!fs.existsSync(REMOVAL_LEDGER_DIR)) {
      fs.mkdirSync(REMOVAL_LEDGER_DIR, { recursive: true });
    }
    fs.appendFileSync(
      REMOVAL_LEDGER_FILE,
      JSON.stringify({ at: new Date().toISOString(), ...event }) + '\n',
      'utf-8'
    );
  } catch (err) {
    logError('Failed to write removal ledger:', err);
  }
}

// ============================================
// Enforcement
// ============================================

function isSelf(sock: WhatsAppClient, id: string): boolean {
  const digits = normalizeId(id);
  if (!digits) return false;
  const botJid = normalizeId(sock.user?.id);
  const botLid = normalizeId((sock.user as any)?.lid);
  return digits === botJid || (botLid !== '' && digits === botLid);
}

/**
 * Remove a participant and verify per-participant status: the call resolves
 * successfully even when the server rejects the removal (status != 200 in the
 * result array), so a plain try/catch is NOT enough.
 */
async function removeParticipantChecked(sock: WhatsAppClient, groupId: string, jid: string): Promise<boolean> {
  const results = await sock.groupParticipantsUpdate(groupId, [jid], 'remove');
  const status = Array.isArray(results) && results.length > 0 ? String((results[0] as any).status ?? '') : '';
  if (status && status !== '200') {
    logError(`Removal of ${jid} from ${groupId} rejected with status ${status}`);
    return false;
  }
  return true;
}

export interface BlockResult {
  blocked: boolean;
  attempts: string[];
  lastError: string | null;
}

/**
 * Block a user on WhatsApp, trying every identifier form the account is known by.
 *
 * AUDIT FINDING (npm run analyze:removals, 2026-08-25): this failed on 64 of 64
 * removals - a 100% silent failure rate over five weeks. Every attempt came
 * back `bad-request`, for the LID form AND the raw phone JID. The likely cause
 * is an unresolved/non-canonical JID, so we now normalise the JID (stripping
 * any device suffix) and resolve the phone number through onWhatsApp() to get
 * the server's canonical JID + LID before trying.
 *
 * The failure is no longer silent: the reason is returned to the caller so it
 * reaches the spam report and the admin notification.
 */
export async function blockUser(sock: WhatsAppClient, ...ids: Array<string | null | undefined>): Promise<BlockResult> {
  const candidates: string[] = [];
  const add = (jid: string | null | undefined) => {
    if (!jid) return;
    try {
      const normalized = normalizeUserJid(jid);
      if (normalized && !candidates.includes(normalized)) candidates.push(normalized);
    } catch {
      if (!candidates.includes(jid)) candidates.push(jid);
    }
  };

  // Phone JIDs first - blocking is a contact-level operation, and a bare LID
  // is the form most likely to be rejected.
  for (const id of ids) {
    if (id && !id.includes('@lid')) add(id);
  }

  // Ask the server for the canonical JID/LID of any phone number we have
  for (const id of ids) {
    const digits = normalizeId(id);
    if (!digits || id?.includes('@lid')) continue;
    try {
      const results = await sock.onWhatsApp(digits);
      for (const result of results || []) {
        if (!result?.exists) continue;
        add(result.jid);
        if ((result as any).lid) add((result as any).lid);
      }
    } catch (err) {
      logError(`onWhatsApp lookup failed for ${digits}:`, err);
    }
  }

  // LID forms last
  for (const id of ids) {
    if (id && id.includes('@lid')) add(id);
  }

  const attempts: string[] = [];
  let lastError: string | null = null;

  for (const jid of candidates) {
    try {
      await sock.updateBlockStatus(jid, 'block');
      log(`Blocked ${jid} on WhatsApp`);
      attempts.push(`${jid}: ok`);
      const entry = getBlacklistEntry(jid);
      if (entry) {
        entry.enforcement.push({ groupId: '-', groupName: '-', action: 'blocked', at: new Date().toISOString() });
        saveBlacklist();
      }
      return { blocked: true, attempts, lastError: null };
    } catch (err) {
      lastError = (err as Error)?.message || String(err);
      attempts.push(`${jid}: ${lastError}`);
      logError(`Failed to block ${jid}:`, err);
    }
  }

  if (candidates.length === 0) {
    lastError = 'no usable identifier form';
  }
  logError(`Block FAILED for [${ids.filter(Boolean).join(', ')}] - ${attempts.join(' | ') || 'no candidates'}`);
  return { blocked: false, attempts, lastError };
}

/** Best-effort unblock of every known JID form (false-positive recovery). */
export async function unblockUser(sock: WhatsAppClient, entry: BlacklistEntry): Promise<void> {
  const targets = new Set<string>(entry.jids);
  if (entry.phone) targets.add(`${entry.phone}@s.whatsapp.net`);
  if (entry.lid) targets.add(`${entry.lid}@lid`);
  for (const jid of targets) {
    try {
      await sock.updateBlockStatus(jid, 'unblock');
      log(`Unblocked ${jid}`);
    } catch (err) {
      logError(`Failed to unblock ${jid} (may not have been blocked):`, err);
    }
  }
}

async function notifyAdminsOfEnforcement(sock: WhatsAppClient, text: string): Promise<void> {
  if (ADMIN_NOTIFY.length === 0) return;
  // Never send messages during Shabbat (removals themselves are allowed - they are protective actions, not messages)
  if (isCurrentlyShabbat() || areGroupsAlreadyLocked()) {
    log('Shabbat active - skipping enforcement notification');
    return;
  }
  for (const adminPhone of ADMIN_NOTIFY) {
    try {
      const adminJid = adminPhone.includes('@') ? adminPhone : `${adminPhone}@s.whatsapp.net`;
      await sock.sendMessage(adminJid, { text });
    } catch (err) {
      logError(`Failed to notify admin ${adminPhone}:`, err);
    }
  }
}

function delay(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

/** Every identifier form a participant record can expose (LID-mode groups
 *  populate alternate jid/lid/phoneNumber fields, and hybrid metadata can even
 *  list the same user twice - once per addressing form). */
function participantIdForms(p: GroupMetadata['participants'][number]): string[] {
  return [p.id, (p as any).jid, (p as any).lid, (p as any).phoneNumber].filter(Boolean) as string[];
}

export function isBotAdminInGroup(metadata: GroupMetadata, sock: WhatsAppClient): boolean {
  // LID-mode metadata may carry MORE THAN ONE row for the bot (phone row +
  // lid row) with the admin flag on only one of them - a find()-first lookup
  // can land on the flagless row. Accept ANY self row that carries the flag.
  const selfRows = metadata.participants.filter(p =>
    participantIdForms(p).some(id => isSelf(sock, id))
  );
  const isAdmin = selfRows.some(p => p.admin === 'admin' || p.admin === 'superadmin');
  if (!isAdmin) {
    const botJid = normalizeId(sock.user?.id);
    const botLid = normalizeId((sock.user as any)?.lid);
    const rows = selfRows.length === 0
      ? `no self row found among ${metadata.participants.length} participants`
      : selfRows.map(p => `${p.id} admin=${p.admin ?? 'none'}`).join(', ');
    log(`Admin check failed in ${metadata.subject} (bot jid=${botJid} lid=${botLid}): ${rows}`);
  }
  return isAdmin;
}

/**
 * Remove every blacklisted participant from one group (if the bot is admin there).
 * Also learns identifier aliases: when a participant record carries both LID and
 * phone forms and one is blacklisted, the other form is merged into the entry.
 */
export async function enforceBlacklistOnGroup(
  sock: WhatsAppClient,
  groupId: string,
  groupName: string
): Promise<{ removed: string[]; failed: string[]; skipped: string[] }> {
  ensureInit();
  const result = { removed: [] as string[], failed: [] as string[], skipped: [] as string[] };
  if (!ENFORCEMENT_ENABLED) return result;

  let metadata: GroupMetadata;
  try {
    metadata = await sock.groupMetadata(groupId);
  } catch (err) {
    logError(`Cannot fetch metadata for ${groupName}:`, err);
    return result;
  }

  if (!isBotAdminInGroup(metadata, sock)) {
    log(`Not admin in ${groupName} - cannot enforce`);
    return result;
  }

  for (const participant of metadata.participants) {
    // Check every identifier form the roster exposes for this participant.
    // Only STRONG-evidence entries are removed - weak (door-rejection-only)
    // entries never justify removing an existing member.
    const candidateIds = participantIdForms(participant);
    const matchedId = candidateIds.find(id => isRemovalEnforced(id));
    if (!matchedId) continue;

    // Hard safety rails: never touch self, whitelisted users, or group admins
    if (candidateIds.some(id => isSelf(sock, id)) || isWhitelistedId(...candidateIds)) {
      result.skipped.push(participant.id);
      continue;
    }
    if (participant.admin === 'admin' || participant.admin === 'superadmin') {
      log(`SKIPPING blacklisted user ${participant.id} - they are an admin in ${groupName} (manual review needed)`);
      result.skipped.push(participant.id);
      continue;
    }

    // Alias learning: merge any alternate identifier forms INTO the matched
    // entry (never as standalone entries - the alias is derivative, not
    // independent evidence)
    const entry = getBlacklistEntry(matchedId);
    if (entry) {
      let aliasChanged = false;
      for (const id of candidateIds) {
        const digits = normalizeId(id);
        if (!digits) continue;
        if (!entry.jids.includes(id)) { entry.jids.push(id); aliasChanged = true; }
        if (isPhoneJid(id) && !entry.phone) { entry.phone = digits; aliasChanged = true; }
        if (isLidJid(id) && !entry.lid) { entry.lid = digits; aliasChanged = true; }
      }
      if (aliasChanged) {
        entry.updatedAt = new Date().toISOString();
        rebuildAliasIndex();
      }
    }

    try {
      const removed = await removeParticipantChecked(sock, groupId, participant.id);
      if (removed) {
        result.removed.push(participant.id);
        log(`Enforced: removed ${participant.id} from ${groupName}`);
        logRemovalEvent({ type: 'blacklist_enforcement', groupId, groupName, participant: participant.id, detail: 'sweep' });
        const freshEntry = getBlacklistEntry(participant.id) || entry;
        if (freshEntry) {
          freshEntry.enforcement.push({ groupId, groupName, action: 'removed', at: new Date().toISOString() });
          freshEntry.updatedAt = new Date().toISOString();
        }
      } else {
        result.failed.push(participant.id);
      }
      await delay(REMOVAL_DELAY_MS);
    } catch (err) {
      result.failed.push(participant.id);
      logError(`Failed to remove ${participant.id} from ${groupName}:`, err);
    }
  }

  if (result.removed.length > 0 || result.failed.length > 0) {
    saveBlacklist();
  }
  return result;
}

/**
 * Sweep ALL monitored groups and remove every blacklisted member.
 * This is what guarantees "removed from group A => removed from groups B, C, ...".
 * Concurrent requests are coalesced: if a sweep is already running, one
 * follow-up sweep runs when it finishes (so no request is silently lost).
 */
export async function sweepAllGroupsForBlacklisted(
  sock: WhatsAppClient,
  trigger: string
): Promise<{ removed: string[]; failed: string[]; skipped: boolean }> {
  ensureInit();
  const total = { removed: [] as string[], failed: [] as string[], skipped: false };
  if (!ENFORCEMENT_ENABLED) {
    log('Enforcement disabled - skipping sweep');
    total.skipped = true;
    return total;
  }
  if (sweepInProgress) {
    log(`Sweep already in progress - queuing follow-up (trigger: ${trigger})`);
    sweepPending = true;
    total.skipped = true;
    return total;
  }
  if (entries.size === 0) {
    return total;
  }

  sweepInProgress = true;
  try {
    do {
      sweepPending = false;
      log(`Starting cross-group sweep (trigger: ${trigger}, ${entries.size} blacklisted)`);
      for (const group of ALLOWED_GROUPS) {
        if (!group.id.endsWith('@g.us')) continue; // channels have no participants to sweep
        const result = await enforceBlacklistOnGroup(sock, group.id, group.name);
        total.removed.push(...result.removed);
        total.failed.push(...result.failed);
        await delay(1500);
      }
    } while (sweepPending);

    if (total.removed.length > 0) {
      await notifyAdminsOfEnforcement(
        sock,
        [
          `🛡️ *אכיפת רשימה שחורה (${trigger})*`,
          ``,
          `הוסרו ${total.removed.length} משתמשים חסומים מהקבוצות:`,
          ...total.removed.slice(0, 10).map(j => `• ${normalizeId(j)}`),
          total.removed.length > 10 ? `... ועוד ${total.removed.length - 10}` : '',
          total.failed.length > 0 ? `⚠️ נכשלו: ${total.failed.length}` : '',
        ].filter(Boolean).join('\n')
      );
    }
    log(`Sweep done: ${total.removed.length} removed, ${total.failed.length} failed`);
  } finally {
    sweepInProgress = false;
  }
  return total;
}

// ============================================
// group-participants.update watcher
// ============================================

/**
 * Real-time watcher: the moment a blacklisted user is added to any monitored
 * group, remove them again and raise their risk score. Also keeps an
 * append-only ledger of every participant change for future correlation.
 */
export async function handleGroupParticipantsUpdate(
  sock: WhatsAppClient,
  event: { id: string; author: string; participants: string[]; action: string }
): Promise<void> {
  try {
    ensureInit();
    if (!ALLOWED_GROUP_IDS.has(event.id)) return;
    const group = ALLOWED_GROUPS.find(g => g.id === event.id);
    const groupName = group?.name || event.id;

    // Ledger: record adds/removes for future forensics (who removed whom)
    if (event.action === 'add' || event.action === 'remove') {
      for (const participant of event.participants) {
        logRemovalEvent({
          type: `participant_${event.action}`,
          groupId: event.id,
          groupName,
          participant,
          author: event.author,
        });
      }
    }

    if (event.action !== 'add' || !ENFORCEMENT_ENABLED) return;

    // The event may carry either addressing form (pn/lid depending on the
    // group's addressingMode). If a direct match fails, resolve the
    // participant's alternate identifiers from group metadata.
    let metadataCache: GroupMetadata | null = null;
    const resolveAliases = async (jid: string): Promise<string[]> => {
      try {
        if (!metadataCache) metadataCache = await sock.groupMetadata(event.id);
        const digits = normalizeId(jid);
        const record = metadataCache.participants.find(p =>
          normalizeId(p.id) === digits ||
          normalizeId((p as any).jid) === digits ||
          normalizeId((p as any).lid) === digits
        );
        if (!record) return [jid];
        return [record.id, (record as any).jid, (record as any).lid, jid].filter(Boolean) as string[];
      } catch {
        return [jid];
      }
    };

    for (const participant of event.participants) {
      // Removal-on-join applies only to STRONG-evidence entries; weak
      // (door-rejection-only) entries may be added by admins freely.
      let ids = [participant];
      if (!isRemovalEnforced(participant)) {
        ids = await resolveAliases(participant);
        if (!ids.some(id => isRemovalEnforced(id))) continue;
      }
      if (ids.some(id => isSelf(sock, id)) || isWhitelistedId(...ids)) continue;

      // PARDON: a human admin of the group explicitly adding a blacklisted
      // user is telling us the user is legitimate - un-blacklist and let them
      // stay. Without this, an admin re-adding a false positive fought the bot
      // in an add/remove ping-pong (self-joins via invite link have the
      // joiner as author and still get enforced below).
      if (event.author && !isSelf(sock, event.author)) {
        const authorDigits = normalizeId(event.author);
        const joinerDigits = ids.map(id => normalizeId(id));
        if (authorDigits && !joinerDigits.includes(authorDigits)) {
          try {
            if (!metadataCache) metadataCache = await sock.groupMetadata(event.id);
            const authorIsAdmin = metadataCache.participants.some(p => {
              const forms = participantIdForms(p).map(f => normalizeId(f));
              return forms.includes(authorDigits) && (p.admin === 'admin' || p.admin === 'superadmin');
            });
            if (authorIsAdmin) {
              const pardoned = removeFromBlacklist(participant);
              if (pardoned) {
                log(`PARDON: admin ${authorDigits} re-added blacklisted user ${participant} to ${groupName} - removed from blacklist`);
                logRemovalEvent({ type: 'blacklist_pardon', groupId: event.id, groupName, participant, author: event.author });
                await unblockUser(sock, pardoned);
                await notifyAdminsOfEnforcement(
                  sock,
                  `✅ *חנינה אוטומטית*\n\nמשתמש: ${normalizeId(participant)}\nקבוצה: ${groupName}\nהוסף ידנית ע"י מנהל: ${authorDigits}\n\nהמשתמש הוסר מהרשימה השחורה, שוחרר מחסימה ונשאר בקבוצה.`
                );
              }
              continue;
            }
          } catch (err) {
            logError(`Pardon check failed for ${participant} in ${groupName} (falling through to enforcement):`, err);
          }
        }
      }

      const addedByHumanAdmin = event.author && !isSelf(sock, event.author)
        ? ` (added by ${normalizeId(event.author)})` : '';
      log(`Blacklisted user ${participant} was added to ${groupName}${addedByHumanAdmin} - removing immediately`);
      addToBlacklist({
        jid: participant,
        source: 'blacklist_rejoin',
        reason: `attempted to rejoin ${groupName}`,
      });

      try {
        const removed = await removeParticipantChecked(sock, event.id, participant);
        if (!removed) throw new Error('removal rejected by server');
        log(`Removed rejoining blacklisted user ${participant} from ${groupName}`);
        logRemovalEvent({ type: 'blacklist_rejoin_removal', groupId: event.id, groupName, participant });
        const entry = getBlacklistEntry(participant);
        if (entry) {
          entry.enforcement.push({ groupId: event.id, groupName, action: 'removed', at: new Date().toISOString() });
          saveBlacklist();
        }
        await notifyAdminsOfEnforcement(
          sock,
          `🚨 *ניסיון חזרה של משתמש חסום*\n\nמשתמש: ${normalizeId(participant)}\nקבוצה: ${groupName}${addedByHumanAdmin ? `\nהוסף ע"י: ${normalizeId(event.author)}` : ''}\nסטטוס: הוסר אוטומטית ✅\n\nאם זו טעות והמשתמש לגיטימי: DELETE /api/blacklist/${normalizeId(participant)}`
        );
      } catch (err) {
        logError(`Failed to remove rejoining blacklisted user ${participant}:`, err);
        const entry = getBlacklistEntry(participant);
        if (entry) {
          entry.enforcement.push({ groupId: event.id, groupName, action: 'remove_failed', at: new Date().toISOString() });
          saveBlacklist();
        }
        await notifyAdminsOfEnforcement(
          sock,
          `⚠️ *משתמש חסום נכנס לקבוצה ולא הצלחתי להסיר אותו*\n\nמשתמש: ${normalizeId(participant)}\nקבוצה: ${groupName}\nנדרש טיפול ידני!`
        );
      }
    }
  } catch (err) {
    logError('handleGroupParticipantsUpdate error:', err);
  }
}

export function isBlacklistEnforcementEnabled(): boolean {
  return ENFORCEMENT_ENABLED;
}

// ============================================
// Re-add: physically add wrongly-removed users back by phone JID
// ============================================

interface ReAddPlan {
  users: Array<{ lid: string; phone: string; groups: Array<{ groupId: string; groupName: string }> }>;
}

/** Find a named node anywhere in a BinaryNode tree (defensive traversal). */
function findNode(node: any, tag: string): any {
  if (!node || typeof node !== 'object') return null;
  if (node.tag === tag) return node;
  const children = Array.isArray(node.content) ? node.content : [];
  for (const child of children) {
    const found = findNode(child, tag);
    if (found) return found;
  }
  return null;
}

/**
 * Execute reports/removals/readd-plan.json: for every wrongly-removed user,
 * add them back by PHONE JID (adding by @lid is a WhatsApp bad-request).
 * - success/409 => they are in.
 * - 403/408 (privacy / recently-removed) => send the NATIVE WhatsApp group
 *   invite card (admin invitation with a Join button - not a URL, and it
 *   works for users who cannot use invite links after being removed).
 * - rate-overlimit => exponential backoff and retry (up to 3 attempts).
 * Each user then gets one short apology DM with no links.
 */
export async function executeReAddPlan(getSock: () => WhatsAppClient | null): Promise<{
  users: number;
  added: number;
  inviteCardSent: number;
  alreadyMember: number;
  failed: Array<{ phone: string; groupName: string; error: string }>;
}> {
  // Always operate on a FRESH socket - the connection routinely drops and
  // reconnects mid-run, and a held reference goes dead ('Connection Closed').
  // Waits up to 10 minutes for a live socket before each operation.
  const liveSock = async (): Promise<WhatsAppClient> => {
    for (let i = 0; i < 40; i++) {
      const s = getSock();
      if (s?.user) return s;
      log('Re-add: waiting for connection...');
      await delay(15000);
    }
    throw new Error('no live connection after 10 minutes');
  };

  const planPath = path.join(REMOVAL_LEDGER_DIR, 'readd-plan.json');
  const plan = JSON.parse(fs.readFileSync(planPath, 'utf-8')) as ReAddPlan;
  const summary = { users: plan.users.length, added: 0, inviteCardSent: 0, alreadyMember: 0, failed: [] as Array<{ phone: string; groupName: string; error: string }> };
  const perUserOutcome: any[] = [];

  log(`Re-add: executing plan for ${plan.users.length} users`);

  for (const user of plan.users) {
    const phoneJid = `${user.phone}@s.whatsapp.net`;
    const outcome: any = { phone: user.phone, lid: user.lid, groups: [] };

    for (const group of user.groups) {
      if (!group.groupId) continue;
      let attempt = 0;
      let done = false;
      while (attempt < 3 && !done) {
        attempt++;
        try {
          const sock = await liveSock();
          const results = await sock.groupParticipantsUpdate(group.groupId, [phoneJid], 'add');
          const item: any = Array.isArray(results) && results.length > 0 ? results[0] : {};
          const status = String(item.status ?? '200');

          if (status === '200') {
            summary.added++;
            outcome.groups.push({ group: group.groupName, result: 'added' });
            log(`Re-add: ADDED ${user.phone} to ${group.groupName}`);
            logRemovalEvent({ type: 'readd_success', groupId: group.groupId, groupName: group.groupName, participant: phoneJid });
          } else if (status === '409') {
            summary.alreadyMember++;
            outcome.groups.push({ group: group.groupName, result: 'already_member' });
            log(`Re-add: ${user.phone} already in ${group.groupName}`);
          } else if (status === '403' || status === '408') {
            // Privacy settings / recently-removed: send the native invite card
            const addRequest = findNode(item.content, 'add_request');
            const code = addRequest?.attrs?.code;
            const expiration = addRequest?.attrs?.expiration;
            let cardSent = false;
            if (code && !(isCurrentlyShabbat() || areGroupsAlreadyLocked())) {
              try {
                await (await liveSock()).sendMessage(phoneJid, {
                  groupInvite: {
                    jid: group.groupId,
                    inviteCode: code,
                    inviteExpiration: expiration ? parseInt(expiration, 10) : Math.floor(Date.now() / 1000) + 3 * 24 * 3600,
                    subject: group.groupName,
                    text: `הזמנה חזרה לקבוצה ${group.groupName}`,
                  },
                } as any);
                cardSent = true;
                summary.inviteCardSent++;
                log(`Re-add: sent native invite card for ${group.groupName} to ${user.phone} (status ${status})`);
              } catch (err) {
                logError(`Re-add: invite card to ${user.phone} failed:`, err);
              }
            }
            if (!cardSent) {
              summary.failed.push({ phone: user.phone, groupName: group.groupName, error: `status ${status}, no invite card` });
            }
            outcome.groups.push({ group: group.groupName, result: cardSent ? 'invite_card' : `failed_${status}` });
          } else {
            summary.failed.push({ phone: user.phone, groupName: group.groupName, error: `status ${status}` });
            outcome.groups.push({ group: group.groupName, result: `failed_${status}` });
            log(`Re-add: ${user.phone} -> ${group.groupName} status ${status}`);
          }
          done = true;
        } catch (err: any) {
          const msg = String(err?.message || err);
          const retryable = msg.includes('rate-overlimit') || msg.includes('Connection Closed') || msg.includes('Timed Out');
          if (retryable && attempt < 3) {
            const backoff = 90000 * attempt;
            log(`Re-add: ${msg.substring(0, 40)} for ${user.phone} -> ${group.groupName}, backing off ${backoff / 1000}s (attempt ${attempt}/3)`);
            await delay(backoff);
          } else {
            logError(`Re-add: ${user.phone} -> ${group.groupName} failed:`, err);
            summary.failed.push({ phone: user.phone, groupName: group.groupName, error: msg });
            outcome.groups.push({ group: group.groupName, result: `error: ${msg.substring(0, 60)}` });
            done = true;
          }
        }
      }
      // VERY slow pace: a 12s pace during the first run drew a WhatsApp 401
      // anti-abuse logout mid-run. Adding non-contacts is the most heavily
      // policed operation there is - default 60s between adds.
      await delay(parseInt(process.env.BLACKLIST_READD_DELAY_MS || '60000', 10));
    }

    // One apology DM per user - NO links
    if (!(isCurrentlyShabbat() || areGroupsAlreadyLocked())) {
      try {
        await (await liveSock()).sendMessage(phoneJid, {
          text: [
            'שלום! כאן לוגן 🤖',
            '',
            'הוסרת אתמול בטעות מהקבוצה במסגרת ניקוי ספאם אוטומטי - הטעות באחריותנו ואנחנו מתנצלים מאוד 🙏',
            'הוספתי אותך חזרה לקבוצות. אם קיבלת כרטיס הזמנה בצ׳אט - לחיצה על "הצטרפות" תחזיר אותך.',
            '',
            'שוב סליחה, ותודה על הסבלנות!',
          ].join('\n'),
        });
        outcome.apologySent = true;
      } catch (err) {
        logError(`Re-add: apology DM to ${user.phone} failed:`, err);
        outcome.apologySent = false;
      }
      await delay(4000);
    }
    perUserOutcome.push(outcome);
  }

  try {
    const reportPath = path.join(REMOVAL_LEDGER_DIR, `readd-report-${new Date().toISOString().replace(/[:.]/g, '-')}.json`);
    fs.writeFileSync(reportPath, JSON.stringify({ timestamp: new Date().toISOString(), summary, perUserOutcome }, null, 2), 'utf-8');
    log(`Re-add report written to ${reportPath}`);
  } catch (err) {
    logError('Re-add: failed to write report:', err);
  }

  log(`Re-add done: ${summary.added} added, ${summary.alreadyMember} already members, ${summary.inviteCardSent} invite cards, ${summary.failed.length} failed`);
  return summary;
}

// ============================================
// Restore: undo enforcement removals of weak-evidence (likely real) users
// ============================================

export interface RestoreResult {
  scanned: number;
  restoredUsers: Array<{
    user: string;
    unblacklisted: boolean;
    groups: Array<{ groupName: string; readded: boolean; inviteSent: boolean }>;
  }>;
  skippedStrongEvidence: string[];
  errors: string[];
}

/**
 * Repair action: every user removed by blacklist enforcement whose entry has
 * NO strong evidence (i.e. they were only ever rejected once at a join-request
 * gate) is un-blacklisted, unblocked, re-added to every group they were
 * removed from, and sent a short apology DM (with an invite link for any
 * group where direct re-add failed, e.g. due to their privacy settings).
 */
export async function restoreWronglyRemovedMembers(sock: WhatsAppClient): Promise<RestoreResult> {
  ensureInit();
  const result: RestoreResult = { scanned: 0, restoredUsers: [], skippedStrongEvidence: [], errors: [] };

  // Collect enforcement removals per user from the append-only ledger
  const removedGroups = new Map<string, Map<string, string>>(); // userDigits -> (groupId -> groupName)
  const rawJidByUser = new Map<string, string>();
  try {
    const lines = fs.readFileSync(REMOVAL_LEDGER_FILE, 'utf-8').split('\n').filter(Boolean);
    for (const line of lines) {
      let ev: any;
      try { ev = JSON.parse(line); } catch { continue; }
      if (ev.type !== 'blacklist_enforcement' && ev.type !== 'blacklist_rejoin_removal') continue;
      const digits = normalizeId(ev.participant);
      if (!digits) continue;
      if (!removedGroups.has(digits)) removedGroups.set(digits, new Map());
      removedGroups.get(digits)!.set(ev.groupId, ev.groupName || ev.groupId);
      rawJidByUser.set(digits, ev.participant);
    }
  } catch (err) {
    result.errors.push('cannot read removal ledger');
    logError('Restore: cannot read removal ledger:', err);
    return result;
  }

  // Purge orphan alias entries created by the old alias-learning bug: they
  // hold the real phone numbers of swept users as standalone "entries" whose
  // only reason is the alias itself - derivative, never independent evidence.
  const orphanAliases = Array.from(entries.values()).filter(
    e => e.reasons.length === 1 && e.reasons[0] === 'alias learned during sweep'
  );
  for (const orphan of orphanAliases) {
    const removed = removeFromBlacklist(orphan.key);
    if (removed) {
      log(`Restore: purged orphan alias entry ${orphan.key}`);
      await unblockUser(sock, removed);
    }
  }

  result.scanned = removedGroups.size;
  log(`Restore: ${removedGroups.size} users were removed by enforcement - checking evidence...`);

  for (const [digits, groups] of removedGroups) {
    const entry = getBlacklistEntry(digits);
    if (!entry) continue; // already un-blacklisted manually
    if (entryHasStrongEvidence(entry)) {
      result.skippedStrongEvidence.push(digits);
      continue;
    }

    const rawJid = rawJidByUser.get(digits) || entry.jids[0] || `${digits}@lid`;
    log(`Restore: ${digits} has only weak evidence (${entry.sources.join(',')}) - restoring`);

    // 1) Off the blacklist entirely - membership outranks a door rejection
    const removedEntry = removeFromBlacklist(digits);

    // 2) Unblock every known identifier form
    if (removedEntry) {
      await unblockUser(sock, removedEntry);
    }

    // 3) Re-add to every group they were removed from
    const userResult: RestoreResult['restoredUsers'][number] = {
      user: digits,
      unblacklisted: removedEntry !== null,
      groups: [],
    };
    const failedGroups: Array<{ groupId: string; groupName: string }> = [];
    for (const [groupId, groupName] of groups) {
      let readded = false;
      try {
        const results = await sock.groupParticipantsUpdate(groupId, [rawJid], 'add');
        const status = Array.isArray(results) && results.length > 0 ? String((results[0] as any).status ?? '') : '';
        readded = !status || status === '200';
        if (!readded) {
          log(`Restore: direct re-add of ${digits} to ${groupName} returned status ${status} - will send invite link`);
          failedGroups.push({ groupId, groupName });
        } else {
          log(`Restore: re-added ${digits} to ${groupName}`);
          logRemovalEvent({ type: 'restore_readded', groupId, groupName, participant: rawJid });
        }
      } catch (err) {
        logError(`Restore: re-add of ${digits} to ${groupName} failed:`, err);
        failedGroups.push({ groupId, groupName });
      }
      userResult.groups.push({ groupName, readded, inviteSent: false });
      await delay(REMOVAL_DELAY_MS);
    }

    // 4) Apology DM (+ invite links for groups where direct re-add failed).
    //    Messages are Shabbat-gated like every other send path.
    if (!(isCurrentlyShabbat() || areGroupsAlreadyLocked())) {
      try {
        const inviteLines: string[] = [];
        for (const { groupId, groupName } of failedGroups) {
          try {
            const code = await sock.groupInviteCode(groupId);
            if (code) {
              inviteLines.push(`• ${groupName}: https://chat.whatsapp.com/${code}`);
              const g = userResult.groups.find(x => x.groupName === groupName);
              if (g) g.inviteSent = true;
            }
          } catch {
            // not admin / cannot fetch - nothing to send for this group
          }
        }
        const text = [
          'שלום! כאן לוגן 🤖',
          '',
          'הוסרת בטעות מקבוצה במסגרת ניקוי ספאם אוטומטי - מתנצלים מאוד! 🙏',
          inviteLines.length > 0
            ? 'החזרתי אותך היכן שיכולתי, ולקבוצות הבאות אפשר לחזור בקישור:'
            : 'החזרתי אותך לקבוצות באופן אוטומטי.',
          ...inviteLines,
          '',
          'סליחה על אי הנוחות!',
        ].filter(Boolean).join('\n');
        await sock.sendMessage(rawJid, { text });
        await delay(3000);
      } catch (err) {
        logError(`Restore: apology DM to ${digits} failed:`, err);
      }
    }

    result.restoredUsers.push(userResult);
  }

  // Persist a restore report
  try {
    const reportPath = path.join(REMOVAL_LEDGER_DIR, `restore-report-${new Date().toISOString().replace(/[:.]/g, '-')}.json`);
    fs.writeFileSync(reportPath, JSON.stringify({ timestamp: new Date().toISOString(), ...result }, null, 2), 'utf-8');
    log(`Restore report written to ${reportPath}`);
  } catch (err) {
    logError('Restore: failed to write report:', err);
  }

  log(`Restore done: ${result.restoredUsers.length} users restored, ${result.skippedStrongEvidence.length} kept (strong evidence)`);
  return result;
}
