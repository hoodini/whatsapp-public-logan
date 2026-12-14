# Spam Blacklist & Strict Group-Link Enforcement

## What it does

1. **Strict group-link rule** — ANY WhatsApp group invite link (`chat.whatsapp.com/...`)
   posted by someone who is not a group admin / whitelisted is treated as spam with
   confidence 0.99: the message is deleted, the sender is removed, blacklisted,
   blocked on WhatsApp, and swept out of **all** monitored groups.
   Disable with `SPAM_STRICT_GROUP_LINKS=false` (falls back to older heuristics).

2. **Cross-group blacklist** (`blacklist.json`, mirrored to Supabase `spam_blacklist`):
   - Every spam removal adds the user to the blacklist (both LID and phone forms when known).
   - Adding to the blacklist triggers a background sweep that removes the user from every
     other monitored group ("removed from group A ⇒ removed from B, C, ...").
   - A `group-participants.update` watcher removes blacklisted users the moment anyone
     adds them back to a group, and raises their risk score on every attempt.
   - Join requests from blacklisted users are rejected instantly (realtime + batch),
     and bot-rejected join requests are added to the blacklist.
   - A startup sweep runs ~45s after the connection stabilizes (throttled to once per 6h).

3. **Prefix correlation ("bad points")** — blacklisted phone numbers are clustered by
   prefix (Israeli operator prefixes like `97256`/`97259`, NANP `1`+area code, generic
   4-5 digit prefixes elsewhere). A cluster with ≥ `BLACKLIST_HOT_PREFIX_MIN` (default 3)
   members is "hot": new senders sharing a hot prefix get +0.1 confidence per match
   (max +0.2) on LLM spam verdicts, and blacklisted members of hot clusters get higher
   risk scores. LIDs are opaque IDs and are excluded from prefix analysis.

## Evidence tiers (added after the 2026-07-17 incident)

Not all blacklist entries are equal:

- **STRONG** (`spam_removal`, `group_link_violation`, `manual`, `historical_log`) — proof of
  actual spamming. Full enforcement: removed from all groups, removed on join, messages
  flagged on sight, blocked.
- **WEAK** (`join_request_rejected` only) — a one-time door heuristic (no profile picture
  + mass-join modifier can flag real humans). Door policy ONLY: join requests are rejected,
  but existing members are **never** removed, never blocked, messages never auto-flagged.
  Membership in good standing outranks a door rejection.

**Incident note:** the first enforcement sweep (2026-07-17) removed 43 real users whose only
"evidence" was a historical join-request rejection. They were auto-restored the same day
(`POST /api/blacklist/restore-weak`): un-blacklisted, unblocked, and DMed an apology with
invite links back to their groups (WhatsApp privacy settings prevent direct re-adds by
non-contacts, so invite links are the reliable path).

## Safety rails

- Whitelisted users (`SPAM_WHITELIST`) can never be blacklisted or removed.
- Group admins are never auto-removed (flagged for manual review instead).
- The bot never acts on itself.
- Removals during Shabbat are allowed (protective action), but all notification
  *messages* are suppressed while Shabbat/holiday lock is active.
- False positive? `DELETE /api/blacklist/:number` removes an entry.

## Files & persistence

| File | Purpose |
|---|---|
| `blacklist.json` | Source of truth (atomic writes, committed to the private repo) |
| Supabase `spam_blacklist` | Best-effort mirror — apply `migrations/004_create_spam_blacklist.sql` |
| `reports/spam/spam-event-*.json` | Durable report for every spam removal |
| `reports/removals/removal-events.jsonl` | Append-only ledger of every participant add/remove |
| `reports/blacklist/blacklist-build-*.json` | Historical import build reports |

## Env flags

| Var | Default | Meaning |
|---|---|---|
| `BLACKLIST_ENFORCEMENT_ENABLED` | `true` | Master switch for removal/sweep enforcement |
| `SPAM_STRICT_GROUP_LINKS` | `true` | Any group link from non-admin = instant removal |
| `BLACKLIST_HOT_PREFIX_MIN` | `3` | Cluster size at which a prefix becomes "hot" |
| `BLACKLIST_REMOVAL_DELAY_MS` | `2500` | Delay between removals during a sweep |

## API

- `GET /api/blacklist` — full list + stats
- `GET /api/blacklist/correlations` — hot prefix clusters
- `POST /api/blacklist` `{ "id": "9725...", "reason": "..." }` — add + sweep
- `DELETE /api/blacklist/:id` — un-blacklist
- `POST /api/blacklist/sweep` — force a cross-group sweep now
- `POST /api/blacklist/restore-weak` — undo enforcement removals of weak-evidence users
  (un-blacklist + unblock + re-add / invite-link apology DM)

## Rebuild from history

```bash
npm run build-blacklist   # idempotent; merges logs + join-request reports
```

## Known limitations

- WhatsApp has no true "report spam to WhatsApp" API; "report" is implemented as
  admin DM notification + durable JSON reports + `updateBlockStatus` (blocks DMs to the bot).
- Blocking cannot prevent a user from being re-added to a group by another admin —
  the participants watcher handles that by removing them immediately.
- Historical entries are LID-only (old reports never recorded phone numbers), so prefix
  correlation builds up from new removals onward.
