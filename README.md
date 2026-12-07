# Yappin — Standalone Yapper Art Voting Bot

Yappin is a separate Node.js bot for Yapper. It does not share ModBot's commands or data files. Node.js 18+ and no npm dependencies required.

## Setup
1. Install Node.js 18 or newer.
2. Copy `.env.example` to `.env` and set `TOKEN` to your Yapper bot token.
3. Run `node yappin.mjs` (or `npm start`).

## Submission and voting workflow
1. Managers configure channels using `!vote setup <submission-channel-id> <voting-channel-id>`.
2. Yappin posts a **Submit Art** button in the submissions channel.
3. Clicking it opens a popup form: a contest dropdown (open contests only), artist name, artwork title, and optional description. If Yapper rejects the dropdown, the form falls back to a contest-number text box.
4. Either paste an **Image link** in the form (posts straight away), or leave it blank: Yappin replies with a private **upload link** (a web page with a file picker, drag and drop and a preview). The link works once and expires after 10 minutes. You can still upload the image or paste a link as the next message in the submissions channel instead.
   The upload link needs `PUBLIC_URL` (or Render's `RENDER_EXTERNAL_URL`) so Yappin knows its own address; without it, Yappin falls back to the channel upload.
   Note: embed pictures only render for Yapin' uploads and Yapper's allowed image hosts (e.g. imgur).
5. Yappin posts an art embed in the voting channel with a Vote button.
6. Each user can vote once per contest. Votes are persisted; the entry embed's vote count updates.

## Commands
- `!vote help`
- `!vote setup <submission-channel-id> <voting-channel-id>` — server manager (re-running replaces the old Submit Art panel)
- `!vote create <title> | [description] | [length]` — server manager. Length is optional, e.g. `3d`, `12h`, `30m`; the contest then closes and announces the winner automatically. Example: `!vote create Spring Art | | 7d`
- `!vote submit <poll-id> Artist | Title | [image link]` — text alternative to the Submit Art button
- `!vote cancel` — cancel your own pending submission
- `!vote add <poll-id> <nominee name> | <image URL>` — server manager, legacy/manual option
- `!vote remove <poll-id> <artwork number>` — server manager; deletes the entry post and frees its voters to vote again
- `!vote cast <poll-id> <nominee number>` — legacy/manual option
- `!vote list [poll-id]`
- `!vote results <poll-id>` — managers only while open; shows percentages and bars
- `!vote end <poll-id>` — server manager; posts results and the winner (ties are announced)
- `!vote delete <poll-id>` — server manager; also deletes the poll's posts

## Behaviour notes
- Each user can submit up to `MAX_ENTRIES_PER_USER` entries per contest (default 3, set in `.env`). A contest holds at most 25 entries.
- Uploaded files must look like images (PNG, JPG, GIF, WebP...). Files attached in Yapper arrive as `attachment_path` values, which Yappin turns into `https://files.yapper.website/attachments/...` links.
- Closing a contest removes the Vote buttons from all entry posts.
- A corrupt `yappin_data.json` is copied to `yappin_data.json.corrupt-<time>` rather than overwritten.

Keep `yappin_data.json` persistent when deploying. Entry posts and the Submit Art panel send their buttons in the same message, and vote counts update through Yapper's `update` interaction callback (falling back to editing the message).

## Website / Render hosting
Yappin serves a landing page with live status, so it runs as a Render **Web Service**.
- Homepage: `/` (file: `public/index.html`)
- Health check: `/health`
- JSON status: `/api/status`

### Deploy
1. Push this folder to a GitHub repo.
2. In Render choose **New > Blueprint** (uses `render.yaml`), or **New > Web Service** with Build `npm install` and Start `npm start`.
3. Set `TOKEN` in Environment.

### Admin panel
Set `ADMIN_PASSWORD` (10+ characters) and open `/admin`. You can set channels, create contests, end or delete them, and remove entries. It stays off if the variable is unset. Login is rate-limited and sessions last 12 hours.

### Uploading artwork files
In the admin panel, open any open contest and click **Upload an artwork file**. Pick a PNG, JPG, GIF or WebP (up to 8 MB), enter the artist name and title, and Yappin posts it to the voting channel like any other entry. The bot hosts the image itself at `/uploads/<name>`, so it always renders in the embed. Files are checked by content, not just by name, and are deleted when the entry or contest is removed.
- Uploads are stored next to the data file (override with `YAPPIN_UPLOADS`). Set `PUBLIC_URL` if the image links should use a different address than `RENDER_EXTERNAL_URL`.
- On Render's free plan local files are wiped on restart. If Upstash is configured, uploads of 700 KB or less are also backed up there and restored on demand; larger files need a persistent disk (`YAPPIN_DATA` and `YAPPIN_UPLOADS` under `/var/data`).

### Keeping it alive on the free plan
- Free web services sleep after about 15 minutes without incoming web traffic. Yappin pings its own `RENDER_EXTERNAL_URL/health` every 9 minutes (turn off with `KEEPALIVE=0`).
- For extra reliability, add a free monitor (UptimeRobot or cron-job.org) that requests `https://YOUR-APP.onrender.com/health` every 5 minutes.
- The free plan wipes local files on every restart or deploy. To keep contests and votes, create a free Upstash Redis database and set `UPSTASH_REDIS_REST_URL` and `UPSTASH_REDIS_REST_TOKEN`. Yappin backs up after every change and restores on start. (On a paid plan you can use a persistent disk with `YAPPIN_DATA` instead.)

## API host
The bot talks to `https://bots.yapper.website/api/bot/v1` (per Yapper's docs). If that host is unreachable and `YAPPER_API_URL` isn't set, it automatically retries `https://www.yapper.website/api/bot/v1`. Set `YAPPER_API_URL` to force a specific host.
