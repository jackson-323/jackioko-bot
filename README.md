# JACKIOKO TEC WhatsApp Bot

JACKIOKO TEC is a premium 2026 WhatsApp chatbot built with Node.js 22, CommonJS, Baileys v7, Express, Axios, dotenv, pino, fs-extra, qrcode-terminal, and node-cache.

This project contains no loader, relay server, ZIP extraction bootstrap, or concealed off-project runtime. All runtime code lives in this directory.

## Features

- QR login and pair-code login
- Multi-file Baileys authentication in `auth_info_baileys/`
- Automatic reconnect and crash-safe error handlers
- Modular command loader with hot reload for `commands/`
- Prefix, owner, permission, cooldown, and anti-spam systems
- JSON database helpers for users, groups, and settings
- JACKIOKO TEC branded message logging, command timing, memory/status metrics
- Express status routes: `/`, `/ping`, `/status`
- Auto read, react, typing, recording, contact save, welcome, goodbye, anti-delete, anti-link, anti-bot, and database backup controls

### Account-aware AI training

The web dashboard's **AI Training** section accepts WhatsApp chat exports and
labelled transcripts. It extracts user/assistant turn pairs, imports up to 100
unique pairs per request as approved examples, and skips repeated pairs. For
transcripts with custom speaker names, enter the assistant and user names so
their turns are classified correctly. Remove private details before importing.

Approved examples are isolated by logged-in account and WhatsApp number. When
an incoming message is eligible for a Cohere response, the bot ranks approved
examples by lexical relevance and adds up to four matching pairs to that
request's prompt. This is retrieval-based prompt enrichment; it does not
fine-tune Cohere's underlying model. The AI settings page can enable or disable
automatic AI replies and configure language, tone, style, and reply length for
the selected number. The Settings control centre also configures per-number
reply delays, typing indicators, follow-up pacing, quiet hours, private/group
eligibility, allow/ignore lists, duplicate protection, and conversation cooldowns.
These controls are enforced by the incoming-message reply pipeline; manual
messages and message archiving are not delayed. The default reply delay remains
randomized between 45 and 65 seconds. Settings also include dashboard refresh,
notification, preview privacy, and additional Cohere response controls.
Training examples and AI settings are stored in ignored runtime files under
`database/`.

### Message Composer and reply overrides

The authenticated dashboard's **Message Composer** uses the selected account's
existing WhatsApp session to send messages to archived conversations. AI Assist
uses that account's personality, language/style settings, approved examples,
and recent conversation context; generated text is only a draft in the editor
until you send it.

You can also configure one pending **Override Next Reply** per conversation.
Exact-message overrides preserve the supplied text; instruction overrides use
Cohere and can require approval before sending. Overrides are scoped to the
logged-in account, WhatsApp number, and conversation, and support editing,
cancellation, and expiry. Pausing replies for a conversation suppresses both
normal AI replies and overrides there. Manual and automatic sends share the
existing session manager and outgoing archive path. Delivery still depends on
the selected WhatsApp session being connected.

## Installation

```bash
npm install
cp .env.example .env
npm start
```

Edit `.env` before starting in production:

```env
OWNER_NUMBER=254700000000
OWNER_NAME=JACKIOKO TEC
PREFIX=.
LOGIN_METHOD=qr
```

## Login

### QR Login

Set:

```env
LOGIN_METHOD=qr
```

Run:

```bash
npm start
```

Scan the QR code printed in the terminal with WhatsApp Linked Devices.

### Pair Code Login

Set:

```env
LOGIN_METHOD=pair
PAIRING_NUMBER=254700000000
```

Run:

```bash
npm start
```

The pair code is printed in the terminal. Enter it in WhatsApp Linked Devices.

## Commands

Commands are discovered recursively from `commands/`. Each command exports `name`, `aliases`, `category`, `description`, `usage`, `cooldown`, `owner`, `group`, `private`, and `run()`.

Installed categories include Admin, AI, Downloader, Fun, Games, Group, Media, Owner, Search, Tools, Utility, Converter, Education, and System.

## Development

```bash
npm run dev
npm run lint
npm run clean
```

Add a command by creating a new `.js` file anywhere under `commands/`. The bot reloads command files automatically.

## Deployment

### Docker

```bash
docker build -t jackioko-tec-bot .
docker run --env-file .env -p 3000:3000 -v "%cd%/auth_info_baileys:/app/auth_info_baileys" jackioko-tec-bot
```

### Railway

Create a Railway service from this folder, set the variables from `.env.example`, and use:

```bash
npm start
```

### Render

Use a Web Service or Background Worker with Node 22. Set environment variables in the Render dashboard and start with:

```bash
npm start
```

### Heroku

This repository includes `app.json`, `heroku.yml`, and a Dockerfile.

```bash
heroku stack:set container
heroku config:set OWNER_NUMBER=254700000000 LOGIN_METHOD=qr
git push heroku main
```

### Ubuntu VPS

```bash
curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
sudo apt-get install -y nodejs ffmpeg
npm install
npm start
```

### Windows

Install Node.js 22 or newer, open PowerShell in the project folder, then run:

```powershell
npm install
npm start
```

### Termux

```bash
pkg update
pkg install nodejs ffmpeg
npm install
npm start
```

### PM2

```bash
npm install -g pm2
pm2 start index.js --name whatsapp-bot
pm2 save
pm2 startup
```

## Status API

- `GET /` returns a plain-text bot status.
- `GET /ping` returns uptime JSON.
- `GET /status` returns detailed runtime JSON.

## Data

JSON database files live in `database/`. Backups are written to `database/backups/`. Session files live in `auth_info_baileys/`; keep them private.

### Turso database foundation

The Turso/libSQL client and versioned schema are available for future persistent
data features. Configure `TURSO_DATABASE_URL` and `TURSO_AUTH_TOKEN` as server
environment variables; never place either value in frontend code. The WhatsApp
bot does not connect to Turso automatically, and existing JSON archives are not
migrated by this foundation.
Account repository calls are scoped by owner, account kind, and WhatsApp number;
the owner identity must come from trusted server-side authentication state.
The repository also provides an atomic `archiveMessage` operation with idempotent
message insertion and conversation latest-timestamp updates. It is not connected
to live WhatsApp handlers.

Schema migration version 2 rebuilds the `messages` and `media` tables so
`messages.sent_at_ms` can be `NULL` when WhatsApp provides no valid timestamp.
The rebuild preserves existing message and media rows and restores their indexes.
This migration has only been verified with an in-memory database; it has not
been applied to the live Turso database.

The database health check and schema migration runner are explicit operations:

```js
const turso = require('./lib/turso');
const { runMigrations } = require('./lib/turso-migrations');

await turso.checkHealth();
await runMigrations();
```

For local database tests, run `npm run test:database`.

The JSON archive migration tool defaults to a read-only dry-run:

```bash
npm run migrate:archives -- --dry-run
```

Review the report before any real import. The explicit `--apply` mode writes
account, conversation, message, and migration-run records to Turso; it never
changes or deletes source JSON files. The command exits with status 2 when
records are skipped, fail validation, or have unresolved account ownership:

```bash
npm run migrate:archives -- --apply
```

## Branding

All menus, help cards, info cards, owner responses, welcome and goodbye messages, sticker metadata, logs, and default footers are branded as JACKIOKO TEC.

Every WhatsApp reply ends with:

```text
━━━━━━━━━━━━━━━━━━

JACKIOKO TEC

Building the Future of WhatsApp Bots

━━━━━━━━━━━━━━━━━━
```
