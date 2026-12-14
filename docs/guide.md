# Logan - Unofficial WhatsApp AI Bot 🤖

> **Note**: This is an **unofficial, community-maintained** implementation of a WhatsApp AI bot. It is not affiliated with or endorsed by WhatsApp, Meta, or any official Logan project.

A powerful, self-hosted WhatsApp bot built with Node.js on top of [WAHA](https://github.com/devlikeapro/waha) (GOWS engine) that brings AI intelligence to your WhatsApp groups. Logan provides intelligent group management, AI-powered responses, daily summaries, voice transcription, and automated Shabbat scheduling.

<p align="center">
  <img src="https://img.shields.io/badge/License-MIT-blue.svg" alt="License"/>
  <img src="https://img.shields.io/badge/Node.js-18%2B-green.svg" alt="Node.js"/>
  <img src="https://img.shields.io/badge/TypeScript-5.3%2B-blue.svg" alt="TypeScript"/>
</p>

---

## 📖 Table of Contents

- [What is Logan?](#what-is-logan)
- [Features](#features)
- [Prerequisites](#prerequisites)
- [Quick Start](#quick-start)
- [Detailed Setup Guide](#detailed-setup-guide)
- [Configuration](#configuration)
- [Security](#security)
- [API Endpoints](#api-endpoints)
- [Architecture](#architecture)
- [Troubleshooting](#troubleshooting)
- [Contributing](#contributing)
- [License](#license)

---

## What is Logan?

Logan is a **self-hosted WhatsApp bot** that runs on your own server/computer using your own WhatsApp account. Think of it as your personal AI assistant that lives inside WhatsApp groups.

### What Logan Does

- 📝 **Logs all group messages** to a database for archival and analysis
- 🤖 **Responds intelligently** when @mentioned, using AI to understand context
- 📊 **Generates daily summaries** of group discussions automatically
- 🎤 **Transcribes voice messages** so you can read instead of listen
- 🕯️ **Respects Shabbat** by automatically locking groups before Shabbat and unlocking after havdalah
- 🚫 **Detects and removes spam** using AI-powered analysis
- 🔊 **Creates voice summaries** using text-to-speech for accessibility

### Why Use Logan?

- **Privacy-First**: Your data stays on your own infrastructure (Supabase account)
- **Customizable**: Full control over behavior, scheduling, and features
- **Open Source**: Inspect, modify, and extend the code as you wish
- **Community-Driven**: Built by the community, for the community
- **Hebrew Support**: Built with Hebrew-speaking communities in mind

---

## ✨ Features

### 🤖 Core AI Features

- **AI Mention Responses** - Intelligent, context-aware responses when @mentioned using Groq API (GPT-4 class models)
- **Daily Summaries** - AI-generated summaries sent daily at a scheduled time using Claude API
- **Voice Summaries** - Optional text-to-speech summaries using ElevenLabs TTS
- **Voice Transcription** - Automatic transcription of voice messages using Whisper
- **Web Search Integration** - Real-time web search via Tavily for queries needing fresh data

### 🛡️ Group Management

- **Shabbat Auto-Lock** - 4-layer Shabbat detection (Hebcal API, cache file, lock state, timezone fallback)
  - Automatically locks groups before Shabbat/Yom Tov
  - Unlocks after havdalah with "שבוע טוב" greeting
  - All message-sending paths are Shabbat-guarded
  - Configurable candle lighting offsets per location

- **Spam Detection** - AI-powered spam detection with automatic removal
  - Pre-filter + LLM classification
  - First offense = warning, second offense = removal
  - Configurable whitelist for trusted users

- **Join Request Auto-Processing** - Automatic approval/rejection of pending join requests
  - Bot detection using profile analysis
  - Configurable group size limits
  - Daily automated processing

- **Broadcast Messages** - Send announcements to all monitored groups
  - Supabase-backed duplicate prevention
  - Atomic guards prevent double-sends on reconnects

### 🧠 Smart Features

- **Conversation History** - Context-aware responses using recent message history (15 group messages, 5 user messages)
- **Rate Limiting** - Built-in protection against WhatsApp bans (3 responses/user/minute)
- **Shabbat-Aware Scheduling** - Daily summaries sent early on Erev Shabbat
- **Message Logging** - All group messages logged to Supabase with full metadata
- **Connection Resilience** - Exponential backoff with jitter for 440 errors, Supabase-backed auth state
- **Source Validation** - Detects hallucinated URLs in LLM responses

---

## 📋 Prerequisites

Before you begin, make sure you have:

### Required

1. **Node.js 22+** - [Download here](https://nodejs.org/)
   - **Docker** - runs WAHA, the service that holds the WhatsApp connection ([Docker Desktop](https://www.docker.com/products/docker-desktop/))
2. **A spare WhatsApp account** - Cannot use your main WhatsApp on the same device
   - Get a new SIM card or Google Voice number
   - This will become the bot's WhatsApp account
3. **Supabase account** - [Sign up free](https://supabase.com)
   - Free tier includes: 500MB database, 2GB bandwidth/month
   - Used for message storage and state management
4. **API Keys** (all have free tiers):
   - [Groq API](https://console.groq.com) - For AI responses (200K tokens/day free)
   - [Anthropic API](https://console.anthropic.com) - For daily summaries ($5 credit)

### Optional

- [ElevenLabs API](https://elevenlabs.io) - For voice summaries (10K chars/month free)
- [Tavily API](https://tavily.com) - For web search (1K searches/month free)

### Technical Knowledge

- Basic command line/terminal usage
- Ability to edit configuration files
- Understanding of environment variables

---

## 🚀 Quick Start

Get Logan running in 5 minutes:

```bash
# 1. Clone the repository
git clone https://github.com/hoodini/whatsapp-logger.git
cd whatsapp-logger

# 2. Install dependencies
npm install

# 3. Create environment file
cp .env.example .env

# 4. Edit .env with your API keys (use nano, vim, or any text editor)
nano .env

# 5. Build the TypeScript code
npm run build

# 6. Start WAHA (holds the WhatsApp connection) - one time: cp waha/.env.example waha/.env and set the secrets
docker compose -f waha/docker-compose.yaml up -d

# 7. Link the bot's WhatsApp (first time only)
bash waha/qr-watch.sh
# Open waha/media/qr/qr.html in a browser, then on the bot's phone:
# Settings > Linked Devices > Link a Device, and scan the QR code

# 8. Start the bot
npm start
```

✅ **That's it!** Logan is now running and will respond when mentioned in groups.

---

## 📚 Detailed Setup Guide

### Step 1: Set Up Supabase Database

1. **Create a Supabase project** at [supabase.com](https://supabase.com)
2. **Copy your project credentials**:
   - Go to Settings > API
   - Copy `Project URL` and `anon public` key
3. **Create the database tables**:
   - Go to SQL Editor in Supabase
   - Run the following SQL:

```sql
-- Main messages table
CREATE TABLE whatsapp_messages (
  id TEXT PRIMARY KEY,
  chat_id TEXT NOT NULL,
  chat_name TEXT,
  sender_name TEXT,
  sender_number TEXT,
  message_type TEXT,
  body TEXT,
  timestamp BIGINT NOT NULL,
  from_me BOOLEAN DEFAULT FALSE,
  is_group BOOLEAN DEFAULT TRUE,
  is_content BOOLEAN DEFAULT TRUE,
  created_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE INDEX idx_messages_chat_id ON whatsapp_messages(chat_id);
CREATE INDEX idx_messages_timestamp ON whatsapp_messages(timestamp DESC);
CREATE INDEX idx_messages_is_content ON whatsapp_messages(is_content);

-- Broadcast guard table (prevents duplicate broadcasts)
CREATE TABLE IF NOT EXISTS broadcast_guard (
  id SERIAL PRIMARY KEY,
  operation_key TEXT NOT NULL,
  broadcast_type TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'started',
  started_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW(),
  completed_at TIMESTAMP WITH TIME ZONE,
  run_id TEXT NOT NULL,
  groups_sent TEXT[] DEFAULT '{}',
  error_message TEXT
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_broadcast_guard_active_lock
  ON broadcast_guard(operation_key) WHERE status = 'started';

CREATE INDEX IF NOT EXISTS idx_broadcast_guard_key ON broadcast_guard(operation_key);

-- Pending responses table (for failed message delivery)
CREATE TABLE IF NOT EXISTS pending_responses (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  group_id TEXT NOT NULL,
  sender_number TEXT NOT NULL,
  sender_name TEXT NOT NULL,
  response TEXT NOT NULL,
  response_type TEXT NOT NULL CHECK (response_type IN ('landing_page', 'video', 'agent')),
  retry_count INTEGER DEFAULT 0,
  created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_pending_responses_created_at
  ON pending_responses(created_at ASC);
```

### Step 2: Get API Keys

#### Groq API (Required - Free)

1. Go to [console.groq.com](https://console.groq.com)
2. Sign up and verify email
3. Go to API Keys section
4. Create new key, copy it (starts with `gsk_`)

#### Anthropic API (Required - $5 free credit)

1. Go to [console.anthropic.com](https://console.anthropic.com)
2. Sign up and verify email
3. Go to API Keys section
4. Create new key, copy it (starts with `sk-ant-`)

#### ElevenLabs (Optional)

1. Go to [elevenlabs.io](https://elevenlabs.io)
2. Sign up for free account
3. Go to Profile > API Keys
4. Generate new key

### Step 3: Configure Environment Variables

Edit your `.env` file with all credentials:

```env
# === SUPABASE DATABASE ===
SUPABASE_URL=https://your-project.supabase.co
SUPABASE_KEY=your-supabase-anon-key

# === AI API KEYS ===
GROQ_API_KEY=gsk_your_groq_key
ANTHROPIC_API_KEY=sk-ant-your_anthropic_key
ELEVENLABS_API_KEY=your_elevenlabs_key  # Optional

# === BOT SETTINGS ===
# Generate with: openssl rand -hex 32
API_KEY=your-secure-random-key

# Your bot's WhatsApp number (no + or dashes)
# Example: 972501234567
BOT_PHONE_NUMBER=

# API server port
API_PORT=7700

# === FEATURES ===
DAILY_SUMMARY_ENABLED=true
DAILY_SUMMARY_TIME=22:00

SHABBAT_ENABLED=true
SHABBAT_LOCK_LOCATION=281184  # Jerusalem geonameid
SHABBAT_UNLOCK_LOCATION=281184
SHABBAT_LOCK_OFFSET=-30  # Minutes before candle lighting
SHABBAT_UNLOCK_OFFSET=30  # Minutes after havdalah

SPAM_DETECTION_ENABLED=true
AUTO_PROCESS_JOIN_REQUESTS=true

LOG_LEVEL=info
```

**Finding your location geonameid for Shabbat times:**
- Jerusalem: 281184
- Tel Aviv: 293397
- Haifa: 294801
- Search for other cities at [geonames.org](https://www.geonames.org)

### Step 4: Build and Run

```bash
# Build TypeScript to JavaScript
npm run build

# Start the bot
npm start
```

**You should see:**
```
[INFO] Starting WhatsApp bot...
[INFO] API server listening on port 7700
[INFO] Connecting to WhatsApp...
```

The bot connects to WhatsApp through **WAHA**, which must be running first (see Step 5).

### Step 5: Start WAHA and Link WhatsApp

WAHA is a local Docker container that owns the WhatsApp session and reconnects it on its own.
The bot is a plain HTTP/websocket client of it, so restarting the bot never drops WhatsApp.

1. `cp waha/.env.example waha/.env` and set `WAHA_API_KEY` and the dashboard password
2. `docker compose -f waha/docker-compose.yaml up -d`
3. `bash waha/qr-watch.sh` and open `waha/media/qr/qr.html` in a browser
4. On the bot's phone: **Settings** > **Linked Devices** > **Link a Device**, and scan the QR code
5. `npm start`

Linking is needed only once; the session is stored in `waha/sessions/`.

✅ **Success!** You should see:
```
[WAHA] Session status: STARTING -> WORKING
Connected to WhatsApp (WAHA session "logan" is WORKING)
✓ Connection stable for 10s - ready for messages
```

Optional bot settings (defaults shown): `WAHA_URL=http://127.0.0.1:3100`, `WAHA_SESSION=logan`.
The bot reads the API key from `WAHA_API_KEY`, or from `waha/.env` when that is not set.

### Step 6: Add Bot to Groups

1. Add the bot's WhatsApp number to any group
2. **Make the bot an admin** (required for locking/unlocking and spam removal)
   - Tap group name > Participants
   - Find bot's number
   - Long press > "Make group admin"

### Step 7: Test the Bot

Send a message in the group:

```
@Logan שלום! מה שלומך?
```

The bot should respond with an AI-generated reply!

**Test other features:**
```bash
# Test daily summary
curl -X POST http://localhost:7700/api/summary/trigger \
  -H "x-api-key: your-api-key" \
  -H "Content-Type: application/json" \
  -d '{"groupId": "120363..."}'

# Check health
curl http://localhost:7700/api/health \
  -H "x-api-key: your-api-key"

# List groups
curl http://localhost:7700/api/groups \
  -H "x-api-key: your-api-key"
```

---

## ⚙️ Configuration

### Full Environment Variables

See [.env.example](.env.example) for complete documentation of all settings.

### Key Settings

| Variable | Required | Default | Description |
|----------|----------|---------|-------------|
| `SUPABASE_URL` | ✅ Yes | - | Your Supabase project URL |
| `SUPABASE_KEY` | ✅ Yes | - | Supabase anon/public key |
| `GROQ_API_KEY` | ✅ Yes | - | Groq API for AI responses |
| `ANTHROPIC_API_KEY` | ✅ Yes | - | Claude API for summaries |
| `BOT_PHONE_NUMBER` | ✅ Yes | - | Bot's WhatsApp number (format: 972501234567) |
| `API_KEY` | ⚠️ Recommended | - | API authentication key |
| `API_PORT` | No | 7700 | API server port |
| `ELEVENLABS_API_KEY` | No | - | For voice summaries |
| `DAILY_SUMMARY_ENABLED` | No | true | Enable daily summaries |
| `DAILY_SUMMARY_TIME` | No | 22:00 | Summary time (24h, Israel TZ) |
| `SHABBAT_ENABLED` | No | true | Enable Shabbat auto-lock |
| `SHABBAT_LOCK_OFFSET` | No | -30 | Minutes before candle lighting |
| `SHABBAT_UNLOCK_OFFSET` | No | 30 | Minutes after havdalah |
| `SPAM_DETECTION_ENABLED` | No | true | Enable spam detection |
| `SPAM_WHITELIST` | No | - | Comma-separated exempt numbers |
| `AUTO_PROCESS_JOIN_REQUESTS` | No | true | Auto-approve/reject join requests |
| `JOIN_REQUEST_BOT_THRESHOLD` | No | 3 | Bot suspicion score threshold (0-5) |
| `MAX_GROUP_SIZE` | No | 1024 | Maximum group members |
| `LOG_LEVEL` | No | info | Logging level (info/debug/warn/error) |

---

## 🔒 Security

**⚠️ CRITICAL**: This bot handles sensitive data including WhatsApp messages and API credentials.

### Security Checklist

Before deploying:
- [ ] **Never commit `.env`** - Contains all your API keys
- [ ] **Never commit `waha/.env` or `waha/sessions/`** - Anyone with these can impersonate your bot
- [ ] **Set strong `API_KEY`** - Generate with `openssl rand -hex 32`
- [ ] **Enable Supabase RLS** - Protect your database with Row Level Security
- [ ] **Run `npm audit`** - Check for vulnerable dependencies
- [ ] **Use HTTPS** - If exposing API publicly
- [ ] **Rotate keys regularly** - Especially if leaked

### What to Protect

| File/Folder | Contains | Risk if Leaked |
|-------------|----------|----------------|
| `.env` | All API keys, database credentials | Full bot takeover, API abuse charges |
| `waha/sessions/` | WhatsApp session (held by WAHA) | Anyone can impersonate your bot |
| `waha/.env` | WAHA API key and dashboard password | Full control of the WhatsApp account through WAHA |
| `shabbat_lock_state.json` | Lock state (safe) | None - just local state |
| `shabbat_times_cache.json` | Cached Shabbat times (safe) | None - just cached data |

### Supabase Row Level Security (RLS)

Protect your database with RLS policies:

```sql
-- Enable RLS
ALTER TABLE whatsapp_messages ENABLE ROW LEVEL SECURITY;
ALTER TABLE broadcast_guard ENABLE ROW LEVEL SECURITY;
ALTER TABLE pending_responses ENABLE ROW LEVEL SECURITY;

-- Allow authenticated access
CREATE POLICY "Authenticated users can read messages"
  ON whatsapp_messages FOR SELECT
  USING (auth.role() = 'authenticated');

CREATE POLICY "Service role full access"
  ON whatsapp_messages FOR ALL
  USING (auth.role() = 'service_role');
```

📖 **See [SECURITY.md](SECURITY.md) for complete security guidelines**, including:
- Incident response procedures
- API key rotation
- GDPR/privacy compliance
- Secure deployment practices

---

## 🌐 API Endpoints

All endpoints require `x-api-key` header when `API_KEY` is configured.

### Health & Status

```bash
# Health check
GET /api/health
Response: { "status": "ok", "connected": true, "timestamp": "..." }

# List monitored groups
GET /api/groups
Response: [{ "id": "120363...", "name": "My Group", "participants": 25 }]

# View message queue
GET /api/queue
Response: { "pending": 3, "processing": 0 }
```

### Messaging

```bash
# Send message to specific group
POST /api/send-message
Body: {
  "groupId": "120363000000000001@g.us",
  "message": "Hello everyone!",
  "mentionNumber": "972501234567"  # Optional
}

# Broadcast to all groups
POST /api/broadcast
Body: { "message": "Important announcement!" }
```

### Daily Summary

```bash
# Trigger immediate summary for a group
POST /api/summary/trigger
Body: { "groupId": "120363000000000001@g.us" }

# Test summary generation (dry run)
GET /api/summary/test/:groupId
```

### Shabbat Control

```bash
# Lock all groups (testing)
GET /api/test-shabbat-lock

# Unlock all groups (testing)
GET /api/test-shabbat-unlock

# Lock specific group
POST /api/group-lock
Body: { "groupId": "120363..." }

# Unlock specific group
POST /api/group-unlock
Body: { "groupId": "120363..." }
```

### Spam Management

```bash
# View whitelist
GET /api/spam/whitelist

# Add number to whitelist
POST /api/spam/whitelist
Body: { "number": "972501234567" }
```

📖 Full API documentation: See source code in [src/api.ts](src/api.ts)

---

## 🏗️ Architecture

### System Overview

```
┌─────────────────────────────────────────────────────────────────┐
│                         LOGAN BOT                                │
├─────────────────────────────────────────────────────────────────┤
│                                                                  │
│  ┌──────────────┐     ┌──────────────┐     ┌────────────────┐  │
│  │   WhatsApp   │────▶│   Message    │────▶│   Supabase     │  │
│  │ (WAHA/GOWS)  │     │   Handler    │     │   (Storage)    │  │
│  └──────────────┘     └──────┬───────┘     └────────────────┘  │
│                              │                                   │
│         ┌────────────────────┼────────────────────┐             │
│         ▼                    ▼                    ▼             │
│  ┌────────────┐      ┌────────────┐      ┌────────────────┐    │
│  │  Mention   │      │   Voice    │      │     Spam       │    │
│  │  Response  │      │  Transcribe│      │   Detection    │    │
│  │   (Groq)   │      │  (Whisper) │      │    (Groq)      │    │
│  └────────────┘      └────────────┘      └────────────────┘    │
│                                                                  │
│  ┌──────────────────────────────────────────────────────────┐  │
│  │                    Scheduled Tasks                        │  │
│  │  ┌─────────────┐  ┌─────────────┐  ┌─────────────────┐   │  │
│  │  │   Daily     │  │   Shabbat   │  │  Erev Shabbat   │   │  │
│  │  │  Summary    │  │   Locker    │  │    Summary      │   │  │
│  │  │ (22:00 IL)  │  │  (Hebcal)   │  │ (30 min before) │   │  │
│  │  └─────────────┘  └─────────────┘  └─────────────────┘   │  │
│  └──────────────────────────────────────────────────────────┘  │
│                                                                  │
│  ┌──────────────────────────────────────────────────────────┐  │
│  │                      Express API                          │  │
│  │  /api/health  /api/send-message  /api/broadcast  ...     │  │
│  └──────────────────────────────────────────────────────────┘  │
│                                                                  │
└─────────────────────────────────────────────────────────────────┘

External Services:
┌──────────┐  ┌──────────┐  ┌───────────┐  ┌──────────┐  ┌────────┐
│  Groq    │  │  Claude  │  │ ElevenLabs│  │  Hebcal  │  │ Tavily │
│  (Chat)  │  │(Summary) │  │   (TTS)   │  │  (Times) │  │(Search)│
└──────────┘  └──────────┘  └───────────┘  └──────────┘  └────────┘
```

### Project Structure

```
whatsapp-logger/
├── src/
│   ├── index.ts              # Entry point, initializes all services
│   ├── api.ts                # Express API server
│   ├── connection.ts         # WhatsApp connection management
│   ├── messageHandler.ts     # Message processing pipeline
│   ├── mentionWebhook.ts     # Mention detection & AI response
│   ├── supabase.ts           # Database operations
│   ├── shabbatLocker.ts      # Shabbat auto-lock/unlock (4-layer detection)
│   ├── broadcastGuard.ts     # Supabase-backed duplicate prevention
│   ├── spamDetector.ts       # Spam detection & removal
│   ├── joinRequestProcessor.ts # Auto-approve/reject join requests
│   ├── config.ts             # Configuration management
│   ├── types.ts              # TypeScript type definitions
│   ├── services/
│   │   ├── groq.ts           # Groq API client
│   │   ├── claude.ts         # Claude API client
│   │   ├── tavily.ts         # Web search with source validation
│   │   ├── whisper.ts        # Voice transcription
│   │   ├── elevenlabs.ts     # Text-to-speech
│   │   └── supabase-auth-state.ts  # Database-backed auth state
│   ├── features/
│   │   ├── daily-summary.ts  # Daily summary generation & scheduling
│   │   ├── mention-response.ts # AI mention responses & voice generation
│   │   └── broadcast.ts      # Group broadcast messaging
│   ├── utils/
│   │   └── botDetection.ts   # Bot detection for join requests
│   └── scripts/
│       └── shavua-tov.ts     # Manual Shavua Tov broadcast script
├── migrations/               # SQL migrations for Supabase
│   ├── 001_create_broadcast_guard.sql
│   ├── 002_add_atomic_lock_index.sql
│   └── 003_create_pending_responses.sql
├── docs/
│   ├── onboarding.md         # Complete setup guide
│   ├── phone-change.md       # Phone number change guide
│   └── SHABBAT_LOCKER.md     # Shabbat lock system documentation
├── waha/                     # WAHA container: docker-compose.yaml, qr-watch.sh, sessions/ (gitignored!)
├── .env.example              # Environment template
├── .env                      # Your config (gitignored!)
├── package.json
├── tsconfig.json
├── LICENSE
├── SECURITY.md               # Security guidelines
└── PRE_OPEN_SOURCE_CHECKLIST.md  # Open-source preparation
```

### Key Components

| Component | Purpose | Tech Stack |
|-----------|---------|------------|
| **WAHA (GOWS engine)** | WhatsApp connection | Local Docker container; the bot talks to it over REST + websocket (`src/whatsapp/`) |
| **Supabase** | Database & auth state | PostgreSQL with real-time |
| **Groq** | AI responses & spam detection | LLaMA 3.3 70B / GPT-4 class |
| **Claude** | Daily summaries | Claude 3.5 Sonnet |
| **Whisper** | Voice transcription | Groq's Whisper endpoint |
| **ElevenLabs** | Voice synthesis | Neural TTS |
| **Hebcal** | Shabbat times | Jewish calendar API |
| **Tavily** | Web search | Real-time search with citations |

---

## 🔧 Troubleshooting

### Bot Not Responding to Mentions

**Symptoms**: Bot ignores @mentions in groups

**Solutions**:
1. Verify `BOT_PHONE_NUMBER` in `.env` matches your number exactly (format: 972501234567, no + or dashes)
2. Check logs for "Bot JID" - should match your number
3. Ensure bot is actually in the group
4. Try @mentioning with the exact contact name saved in your phone

### Daily Summary Not Sending

**Symptoms**: No summary at scheduled time

**Solutions**:
1. Check `DAILY_SUMMARY_ENABLED=true` in `.env`
2. Verify `ANTHROPIC_API_KEY` is valid (test at console.anthropic.com)
3. Check bot logs at scheduled time (default 22:00 Israel time)
4. Test manually: `curl -X POST http://localhost:7700/api/summary/trigger -H "x-api-key: your-key"`
5. Ensure bot has sent at least a few messages in the group (needs context)

### Shabbat Lock Not Working

**Symptoms**: Groups not locking before Shabbat

**Solutions**:
1. Verify `SHABBAT_ENABLED=true` in `.env`
2. **Bot MUST be admin** in the group (required to change settings)
3. Check `SHABBAT_LOCK_LOCATION` is set to correct geonameid
4. Test manually: `curl http://localhost:7700/api/test-shabbat-lock -H "x-api-key: your-key"`
5. Check logs for "Shabbat lock" messages

### Connection Issues (440 Errors)

**Symptoms**: Bot keeps disconnecting, shows "Session replaced" or error 440

**Solutions**:
1. **Close ALL other WhatsApp Web sessions** - Most common cause!
   - Open WhatsApp on phone > Linked Devices
   - Log out all other sessions
2. Check for duplicate bot instances running:
   ```bash
   # Windows
   tasklist | findstr node
   # Kill extra instances

   # Linux/Mac
   ps aux | grep node
   kill <pid>
   ```
3. Check WAHA: `docker ps` should show `logan-waha`; `docker logs logan-waha --tail 50` shows why a session dropped
   - If the bot logs "waiting for a QR scan", run `bash waha/qr-watch.sh` and re-link the phone
4. Wait 5-10 minutes if rate limited (bot uses exponential backoff)
5. Ensure stable internet connection

### Voice Messages Not Transcribing

**Symptoms**: Voice messages don't get transcribed

**Solutions**:
1. Check `GROQ_API_KEY` is valid
2. Verify Groq daily quota (200K tokens/day on free tier)
3. Check logs for "Whisper" errors
4. Voice file might be corrupted - ask sender to resend

### Spam Detection False Positives

**Symptoms**: Legitimate users getting flagged as spam

**Solutions**:
1. Add them to whitelist: `SPAM_WHITELIST=972501234567,972509876543`
2. Review spam logs to understand why they were flagged
3. Adjust spam detection prompt in `src/spamDetector.ts` if needed
4. Temporarily disable: `SPAM_DETECTION_ENABLED=false`

### Database Errors

**Symptoms**: Errors about Supabase or database connection

**Solutions**:
1. Verify `SUPABASE_URL` and `SUPABASE_KEY` are correct
2. Check Supabase dashboard - project might be paused (free tier after 1 week inactivity)
3. Run migrations if tables don't exist (see Setup Step 1)
4. Check Supabase logs in dashboard for specific errors

### API Key Invalid

**Symptoms**: 401 Unauthorized errors from APIs

**Solutions**:
1. Verify each API key in respective console:
   - Groq: console.groq.com
   - Anthropic: console.anthropic.com
   - ElevenLabs: elevenlabs.io
2. Check for extra spaces in `.env` file
3. Ensure keys haven't expired or been revoked
4. Regenerate keys if needed

### Memory/Performance Issues

**Symptoms**: Bot using too much RAM or CPU

**Solutions**:
1. Increase Node.js memory limit:
   ```bash
   node --max-old-space-size=4096 dist/index.js
   ```
2. Reduce context window: Lower message history limits in code
3. Clear old messages from database periodically
4. Monitor with `pm2 monit` if using PM2

### Can't Find Group ID

**Symptoms**: Need group ID for API calls

**Solutions**:
```bash
# List all groups with IDs
curl http://localhost:7700/api/groups -H "x-api-key: your-key"

# Or check logs when bot receives a message - group ID is logged
```

---

## 🚀 Production Deployment

### Using PM2 (Recommended)

PM2 keeps your bot running 24/7 with auto-restart on crashes:

```bash
# Install PM2 globally
npm install -g pm2

# Build the project
npm run build

# Start with PM2
pm2 start dist/index.js --name logan

# Save PM2 config
pm2 save

# Enable auto-start on system boot
pm2 startup
# Follow the instructions printed

# Monitor
pm2 monit           # Real-time monitoring
pm2 logs logan      # View logs
pm2 restart logan   # Restart bot
pm2 stop logan      # Stop bot
```

### Using Docker (Alternative)

```dockerfile
# Dockerfile
FROM node:18-alpine

WORKDIR /app
COPY package*.json ./
RUN npm ci --only=production
COPY . .
RUN npm run build

CMD ["node", "dist/index.js"]
```

```bash
# Build and run
docker build -t logan-bot .
docker run -d \
  --name logan \
  --env-file .env \
  -e WAHA_URL=http://host.docker.internal:3100 \
  -p 7700:7700 \
  logan-bot
```

### Monitoring

```bash
# Health check endpoint
curl http://localhost:7700/api/health

# Check logs
pm2 logs logan

# Check system resources
pm2 monit

# Restart if needed
pm2 restart logan
```

---

## 📖 Documentation

- **[Onboarding Guide](docs/onboarding.md)** - Complete step-by-step setup
- **[Phone Change Guide](docs/phone-change.md)** - How to change bot's WhatsApp number
- **[Shabbat Lock System](docs/SHABBAT_LOCKER.md)** - Technical details of Shabbat protection
- **[Security Guidelines](SECURITY.md)** - Security best practices & incident response
- **[Open Source Prep](PRE_OPEN_SOURCE_CHECKLIST.md)** - Checklist before going public
- **[Environment Variables](.env.example)** - Complete configuration reference

---

## 🤝 Contributing

Contributions are welcome! Here's how:

### Reporting Issues

1. Check existing issues first
2. Provide:
   - Logan version (`package.json`)
   - Node.js version (`node --version`)
   - Error logs (redact sensitive info!)
   - Steps to reproduce

### Submitting Code

1. Fork the repository
2. Create a feature branch: `git checkout -b feature/your-feature`
3. Make changes and test thoroughly
4. Commit with clear messages:
   ```bash
   git commit -m "feat: Add voice summary cooldown"
   git commit -m "fix: Handle 440 errors with exponential backoff"
   ```
5. Push and create a Pull Request

### Development Setup

```bash
# Clone your fork
git clone https://github.com/yourusername/whatsapp-logger.git

# Install dependencies
npm install

# Run in development mode (hot reload)
npm run dev

# Run tests (if available)
npm test

# Build for production
npm run build
```

### Code Style

- Use TypeScript for all new code
- Follow existing code style
- Add comments for complex logic
- Update documentation if changing behavior

---

## 📄 License

MIT License - see [LICENSE](LICENSE) file for details.

This means you can:
- ✅ Use commercially
- ✅ Modify
- ✅ Distribute
- ✅ Private use

You must:
- 📝 Include license and copyright notice
- 📝 State changes made

---

## 🙏 Acknowledgments

Built with these amazing open-source projects:

- **[WAHA](https://github.com/devlikeapro/waha)** - WhatsApp HTTP API (GOWS engine)
- **[Supabase](https://supabase.com)** - Database and auth state
- **[Anthropic Claude](https://anthropic.com)** - Daily summaries
- **[Groq](https://groq.com)** - Fast LLM inference
- **[ElevenLabs](https://elevenlabs.io)** - Voice synthesis
- **[Hebcal](https://www.hebcal.com)** - Jewish calendar API
- **[Tavily](https://tavily.com)** - Web search API

---

## 💬 Community & Support

- **Issues**: [GitHub Issues](https://github.com/hoodini/whatsapp-logger/issues)
- **Discussions**: [GitHub Discussions](https://github.com/hoodini/whatsapp-logger/discussions)
- **Security**: See [SECURITY.md](SECURITY.md) for reporting vulnerabilities

---

## ⚖️ Disclaimer

This is an **unofficial, community-maintained project** not affiliated with or endorsed by WhatsApp, Meta, Facebook, or any official Logan project. Use at your own risk.

**Important**:
- Using WhatsApp bots may violate WhatsApp's Terms of Service
- Your account could be banned if detected
- This software is provided "as is" without warranty
- The authors are not responsible for any consequences of using this software

**Privacy Notice**:
- This bot logs all messages from groups it's added to
- Ensure compliance with local privacy laws (GDPR, etc.)
- Inform group members about logging
- Provide opt-out mechanisms if required by law

---

<p align="center">
  Made with ❤️ by the community
</p>

<p align="center">
  <a href="#-table-of-contents">Back to Top ↑</a>
</p>
