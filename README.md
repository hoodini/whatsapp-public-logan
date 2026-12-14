<p align="center">
  <img src="assets/hero-banner.jpg" alt="Logan - the AI guardian for your WhatsApp community" width="100%">
</p>

<h1 align="center">Logan</h1>

<p align="center">
  <b>An open-source AI bot that looks after a WhatsApp community.</b><br>
  It removes spam, answers when someone calls it, writes the daily summary, and locks the groups for Shabbat.
</p>

<p align="center">
  <a href="LICENSE"><img alt="License: MIT" src="https://img.shields.io/badge/license-MIT-17BCCF?style=flat-square"></a>
  <img alt="Node 22+" src="https://img.shields.io/badge/node-22%2B-7A6BFF?style=flat-square">
  <img alt="TypeScript" src="https://img.shields.io/badge/TypeScript-5-4645AA?style=flat-square">
  <img alt="WhatsApp via WAHA and GOWS" src="https://img.shields.io/badge/WhatsApp-WAHA%20%2B%20GOWS-17BCCF?style=flat-square">
</p>

---

Logan runs the WhatsApp communities of [Yuval Avidani](https://yuv.ai) (YUV.AI): groups with thousands of members between them, plus a channel. This repository is the same code, cleaned of private data and shared as a gift to anyone who runs a community of their own.

It is **unofficial**: it is not made, endorsed or supported by WhatsApp or Meta. Read [Before you run it](#before-you-run-it) first.

## What Logan does

<table>
  <tr>
    <td width="33%" valign="top">
      <img src="assets/feature-moderation.jpg" alt="A glass shield stopping red fragments" width="100%">
      <h3>Keeps spam out</h3>
      Every group message is checked. Spam is deleted, the sender is removed, and the number goes on a blacklist shared across all your groups. Images are scanned for QR codes, and join requests are screened before anyone gets in.
    </td>
    <td width="33%" valign="top">
      <img src="assets/feature-summaries.jpg" alt="Many chat bubbles flowing into one summary card" width="100%">
      <h3>Sums up the day</h3>
      A daily summary of what was discussed in each group, as text and as a voice note, and a weekly highlights post. People who missed the day catch up in a minute.
    </td>
    <td width="33%" valign="top">
      <img src="assets/feature-shabbat.jpg" alt="A glass padlock above a phone, with two candles" width="100%">
      <h3>Rests on Shabbat</h3>
      Groups switch to admins-only before Shabbat and holidays and reopen afterwards, with times taken from the Jewish calendar for your city. While they are locked, Logan sends nothing.
    </td>
  </tr>
</table>

And the rest:

- **Answers when called.** Mention Logan, reply to it or say its name, and it answers in the group's language with the recent conversation as context. Who may call it, and where, is yours to decide.
- **Hears voice notes.** Voice messages addressed to it are transcribed and answered.
- **Knows itself.** When the owner asks "what are you running on?" or "why didn't you lock the group?", Logan reads its own status, logs and code and answers from facts. Read-only, owner-only, secrets out of reach.
- **Relays between a Telegram channel and a WhatsApp channel**, in both directions. This part needs a small bridge service of your own and is off by default.
- **Has a small REST API** for sending messages, broadcasts, lock and unlock, and health checks.

## How it works

Logan does not contain a WhatsApp client. A [WAHA](https://github.com/devlikeapro/waha) container running the GOWS engine holds the WhatsApp session and reconnects it by itself; Logan talks to it over HTTP and a websocket. Restarting the bot never drops WhatsApp, and two copies of the bot cannot fight over the session.

```mermaid
flowchart LR
    WA([WhatsApp]) <--> WAHA["WAHA container<br/>GOWS engine<br/>owns the session"]
    WAHA -- "events (websocket)" --> L["Logan<br/>Node.js + TypeScript"]
    L -- "actions (REST)" --> WAHA
    L --> M["Moderation<br/>spam, blacklist, join requests"]
    L --> C["Conversation<br/>replies, voice, summaries"]
    L --> S["Schedule<br/>Shabbat lock, daily and weekly posts"]
    C <--> AI["Claude, with Gemini and Groq as fallbacks"]
    L <--> DB[("Supabase<br/>messages and state")]
```

Everything WhatsApp-specific lives in [`src/whatsapp/`](src/whatsapp/); the features only see a small client interface.

## Quick start

You need Node.js 22 or newer, Docker, a [Supabase](https://supabase.com) project, an [Anthropic](https://console.anthropic.com) key and a [Groq](https://console.groq.com) key, and a WhatsApp account for the bot (a separate number, not your own).

```bash
git clone https://github.com/hoodini/whatsapp-public-logan.git
cd whatsapp-public-logan
npm install

# 1. settings
cp .env.example .env                               # API keys and feature switches
cp logan.config.example.json logan.config.json     # your admin number and group IDs
cp waha/.env.example waha/.env                     # WAHA API key and dashboard password

# 2. the WhatsApp side
docker compose -f waha/docker-compose.yaml up -d
bash waha/qr-watch.sh        # open waha/media/qr/qr.html and scan it from the bot's phone

# 3. the bot
npm run build
npm start
```

Create the database tables with the SQL files in [`migrations/`](migrations/) before the first start. The full walkthrough, including where to find your group IDs, is in [docs/guide.md](docs/guide.md) and [docs/onboarding.md](docs/onboarding.md).

## Configuration

| File | What goes in it |
|---|---|
| `.env` | API keys and feature switches (spam detection, summaries, Shabbat lock, join requests). Every variable is described in [`.env.example`](.env.example). |
| `logan.config.json` | Who the admin is, which groups and channels to watch, and which groups have relaxed rules. |
| `waha/.env` | The WAHA API key and dashboard login. The bot reads the key from here by itself. |
| `src/prompts/` | Logan's personality and the summary prompts. They are written for Yuval's community, so make them yours. |

None of these files is committed: the first three are in `.gitignore`.

## Before you run it

- **WhatsApp does not allow unofficial clients.** An account used with a bot like this can be restricted or banned. Use a number you can afford to lose, keep the volume human, and do not use this for bulk messaging.
- **You are responsible for your members' data.** Logan stores group messages in your Supabase project, and its blacklist holds phone numbers. Tell your community, follow the privacy law that applies to you, and never publish a blacklist.
- **The GOWS engine is not open source.** WAHA itself is Apache-2.0, but the GOWS engine arrives as a prebuilt binary inside WAHA's Docker image.
- **Known limits:** blocking a contact is not available in the GOWS engine, and in our testing view-once media never reached the bot, so it cannot be scanned.

## Documentation

- [Full guide](docs/guide.md): setup, every feature, the API, troubleshooting
- [Blacklist and spam enforcement](docs/BLACKLIST.md)
- [Shabbat lock](docs/SHABBAT_LOCKER.md)
- [Join request screening](docs/join-request-automation.md) and [how bot accounts are scored](docs/bot-detection-logic.md)
- [Changing the bot's phone number](docs/phone-change.md)
- [Security notes](SECURITY.md)

## Contributing

Issues and pull requests are welcome. Keep changes focused, explain what you tested, and never include real phone numbers, group IDs or keys in code, docs or screenshots.

## License

[MIT](LICENSE). Built on [WAHA](https://github.com/devlikeapro/waha).

<p align="center">
  <a href="https://yuv.ai"><img src="https://yuv.ai/pi/phoenix-mark.png" alt="YUV.AI" width="34"></a><br>
  Made by <a href="https://yuv.ai">Yuval Avidani</a> · <a href="https://youtube.com/@yuv-ai">YouTube</a> · <a href="https://x.com/yuvalav">X</a> · <a href="https://www.linkedin.com/in/yuval-avidani-87081474/">LinkedIn</a> · <a href="https://github.com/hoodini">GitHub</a><br>
  <sub>LET'S FLY HIGH</sub>
</p>
