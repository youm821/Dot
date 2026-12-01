# Yappin — Standalone Yapper Voting Bot

Yappin is a separate Node.js bot for Yapper. It does not require ModBot or share ModBot's data files. It uses Node.js 18+ and no npm dependencies.

## Setup
1. Install Node.js 18 or newer.
2. Copy `.env.example` to `.env` and set `TOKEN` to your Yapper bot token.
3. Run `node yappin.mjs` (or `npm start`).

## Commands
- `!vote help`
- `!vote create <title> | [description]` — server manager
- `!vote add <poll-id> <nominee name> | <image URL>` — server manager
- `!vote cast <poll-id> <nominee number>`
- `!vote list [poll-id]`
- `!vote results <poll-id>` — managers only while open
- `!vote end <poll-id>` — server manager
- `!vote delete <poll-id>` — server manager

Nominee images are currently supplied as HTTP(S) image URLs. Native attachment uploads have not been implemented because the attachment API format needs verification.

Data is stored in `yappin_data.json` next to the bot file. Keep this file persistent when deploying.
