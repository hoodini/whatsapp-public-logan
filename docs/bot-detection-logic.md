# Bot Detection Logic & Reporting

## Overview

The join request auto-processing system uses a multi-factor scoring algorithm to distinguish between bots and real humans. This document explains the detection logic, scoring system, and how to interpret reports.

---

## Detection Algorithm

### Scoring System

Each pending join request is evaluated and assigned a **bot suspicion score** from 0-5:

| Factor | Points | Description |
|--------|--------|-------------|
| **No Profile Picture** | +2 | Account has no profile picture set |
| **Suspicious Phone Pattern** | +1 | Phone number matches known bot patterns (sequential numbers, repeated digits, etc.) |
| **Mass Join Attack** | +1-2 | Many requests arrive simultaneously (indicates coordinated attack) |

**Threshold**: Score **≥ 3** = Bot (auto-rejected)

---

## Decision Flow

The system processes each join request through this decision tree:

```
1. Is user whitelisted? (SPAM_WHITELIST)
   YES → ✅ APPROVE (bypass all checks)
   NO → Continue to step 2

2. Calculate bot score
   - Check profile picture (+2 if missing)
   - Check phone patterns (+1 if suspicious)
   - Check mass join modifier (+1-2 if detected)

3. Is score >= 3?
   YES → ❌ REJECT (bot detected)
   NO → Continue to step 4

4. Is room available in group?
   YES → ✅ APPROVE (human verified)
   NO → ⏳ WAITLIST (human, but group full)
```

---

## Suspicious Phone Patterns

The system detects these common bot phone number patterns:

- **Sequential numbers**: `123456789`, `987654321`
- **Repeated digits**: `111111111`, `999999999`
- **Alternating patterns**: `12121212`, `10101010`
- **Known bot prefixes**: Specific country codes commonly used by bot farms

---

## Mass Join Detection

When multiple join requests arrive simultaneously (within a short time window), the system increases suspicion scores:

- **5-10 requests**: +1 point to all scores
- **11+ requests**: +2 points to all scores

This helps protect against coordinated bot attacks where many fake accounts request to join at once.

---

## Report Structure

### JSON Report Format

```json
{
  "timestamp": "2026-02-13T10:22:37.720Z",
  "logic": {
    "description": "Automated bot detection and join request processing system",
    "algorithm": {
      "scoring": {
        "no_profile_picture": "+2 points",
        "suspicious_phone_pattern": "+1 point",
        "mass_join_detected": "+1-2 points",
        "threshold": "3 points"
      },
      "decisions": {
        "whitelisted": "Always approved",
        "bot_detected": "Score >= 3 → Auto-rejected",
        "human_with_space": "Score < 3 + room available → Auto-approved",
        "human_group_full": "Score < 3 + group full → Waitlisted"
      }
    }
  },
  "summary": {
    "totalGroups": 6,
    "totalApproved": 0,
    "totalRejected": 84,
    "totalWaitlisted": 17,
    "totalErrors": 2
  },
  "groupResults": [
    {
      "groupName": "קבוצת הדיונים",
      "approved": 0,
      "rejected": 84,
      "waitlisted": 10,
      "errors": [],
      "userDecisions": [
        {
          "jid": "972501234567@s.whatsapp.net",
          "phone": "972501234567",
          "decision": "rejected",
          "score": 4,
          "reasons": ["no_profile_picture", "mass_join_detected(+2)"],
          "explanation": "❌ BOT DETECTED (Score: 4/3 threshold) - No profile picture (+2 points), Mass join attack detected (+2 points)"
        },
        {
          "jid": "972509876543@s.whatsapp.net",
          "phone": "972509876543",
          "decision": "waitlisted",
          "score": 2,
          "reasons": ["mass_join_detected(+2)"],
          "explanation": "⏳ WAITLISTED - Human verified (Score: 2/3), but group is full (1025/1024)"
        }
      ]
    }
  ]
}
```

### Per-User Decision Explanations

Each user in the report includes:

- **jid**: WhatsApp identifier
- **phone**: Phone number (without @s.whatsapp.net)
- **decision**: `approved`, `rejected`, or `waitlisted`
- **score**: Final bot suspicion score (after mass join modifier)
- **reasons**: Array of all scoring factors applied
- **explanation**: Human-readable reason for the decision

---

## Example Explanations

### ❌ Rejected (Bot)
```
❌ BOT DETECTED (Score: 4/3 threshold) - No profile picture (+2 points), Mass join attack detected (+2 points)
```

### ✅ Approved (Human with Space)
```
✅ APPROVED - Human verified (Score: 2/3), room available
```

### ⏳ Waitlisted (Human, Group Full)
```
⏳ WAITLISTED - Human verified (Score: 2/3), but group is full (1025/1024)
```

### ✅ Whitelisted (Trusted User)
```
✅ WHITELISTED - Trusted user, auto-approved despite score 4
```

---

## Configuration

### Environment Variables

```env
# Enable/disable auto-processing
AUTO_PROCESS_JOIN_REQUESTS=true

# Bot threshold (0-5)
# Higher = more strict, catches fewer bots but has fewer false positives
# Lower = more lenient, catches more bots but may have false positives
JOIN_REQUEST_BOT_THRESHOLD=3

# Maximum group size
MAX_GROUP_SIZE=1024

# Daily processing time (HH:MM, Israel timezone)
JOIN_REQUEST_PROCESS_TIME=09:00

# Whitelist (comma-separated phone numbers)
# These users always get approved, bypassing all checks
SPAM_WHITELIST=972501234567,972509876543

# Admin notifications
JOIN_REQUEST_NOTIFY_ADMINS=972501234567
```

---

## Tuning the Threshold

The default threshold of **3** provides a good balance:

- **Threshold = 2**: More aggressive, may catch some real users
- **Threshold = 3**: ✅ **Recommended** - Good balance
- **Threshold = 4**: More lenient, may let some bots through

**Test your settings** with `npm run manual-join-requests` before relying on daily automation.

---

## Report Locations

All reports are saved to:
```
reports/join-requests/join-request-report-YYYY-MM-DDTHH-MM-SS-MMMZ.json
```

Each report includes:
- Full logic explanation
- Summary statistics
- Per-group results
- Per-user decisions with detailed reasons

---

## Best Practices

1. **Review reports regularly** - Check for false positives/negatives
2. **Maintain whitelist** - Add trusted users who lack profile pictures
3. **Monitor mass join events** - Large rejection counts may indicate bot attacks
4. **Adjust threshold if needed** - Based on your group's needs
5. **Check waitlisted users** - Real humans waiting for space

---

## Shabbat Protection

⚠️ **IMPORTANT**: All join request processing automatically pauses during:
- Shabbat (Friday candle lighting → Saturday Havdalah)
- Jewish holidays (Yom Tov)

This is controlled by the Shabbat locker system and cannot be overridden.
