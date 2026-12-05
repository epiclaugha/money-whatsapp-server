# Money WhatsApp multi-session server

Node.js + Baileys (WhatsApp Web protocol) server for the **Money** app.
Money-app users link their **personal** WhatsApp by scanning a QR code
(or entering an 8-character pairing code, like WhatsApp Web), and the
admin operates those linked accounts from the Money admin panel through
this server's REST API.

One Baileys socket per linked account. Sessions (auth creds) are stored
in Firestore so they survive restarts and redeploys; when Firestore is
not configured or unreachable the server falls back to local JSON files
(`DATA_DIR`, ephemeral on Koyeb — sessions are then lost on redeploy).

> Honest limits: this uses WhatsApp Web's unofficial linked-device
> protocol, not the official Cloud API. WhatsApp can disconnect a linked
> device or restrict a number at any time. The server reconnects
> automatically and re-issues a QR when a session is logged out, but
> 24/7 uptime is not guaranteed by WhatsApp.

## Quick start (local)

```bash
npm install
cp .env.example .env   # fill in ADMIN_SECRET (and Firebase vars to use Firestore)
npm start              # listens on :3000
```

## Endpoints

All responses are JSON. `sessionId` is a random UUID (`ws_<uuid>`).

### Public (user-facing — the Money app calls these while a user links)

| Method | Path | Description |
|---|---|---|
| POST | `/sessions` | Create a session. Body `{phone?}` (optional Pakistani number, e.g. `03062877950`). Returns `{sessionId, qrDataUrl, pairingCode, status}`. Waits up to ~15s for the first QR so the caller usually gets it in this response. `pairingCode` is only present when a phone was given. |
| GET | `/sessions/:id/qr` | Current QR data URL (+ pairing code, if any). QRs expire and refresh — poll this until the user scans. |
| GET | `/sessions/:id/status` | `{id, phone, status, linkedAt, createdAt}`. Status is `waiting` / `connected` / `offline`. |
| POST | `/sessions/:id/pairing-code` | Request a fresh pairing code. Body `{phone?}`. Returns `{sessionId, pairingCode, status}`. Use when the first code expired before the user typed it in WhatsApp → Linked devices → "Link with phone number". |
| GET | `/health` | `{status:"ok", sessions, uptimeSec}` — also the keep-alive endpoint for a pinger. |

### Admin-only (header `x-admin-secret: <ADMIN_SECRET>`)

Without `ADMIN_SECRET` set, these return **503**. With a wrong secret, **401**.

| Method | Path | Description |
|---|---|---|
| GET | `/sessions` | List all sessions: `{id, phone, status, linkedAt, createdAt}`. |
| POST | `/sessions/:id/send` | Send a message as the linked account. Body `{to, message}` — `to` is a phone number (`0306...`, `92306...`, `+92...`) or a full JID. Returns `{ok, messageId, chatId}`. 409 when the session is not connected. |
| GET | `/sessions/:id/chats` | Recent chats: `[{id, name, lastMessage, lastMessageAt, count}]` (derived from stored messages, newest first). |
| GET | `/sessions/:id/messages?chat=<chatId>&limit=50` | Recent messages in a chat (oldest first, max 100). |
| DELETE | `/sessions/:id` | Unlink + delete the session (stored auth, metadata and messages). |

### Typical link flow (Money app)

1. User enters their WhatsApp number → app calls `POST /sessions {phone}`.
2. App shows `qrDataUrl` as an image (and/or the `pairingCode` with
   instructions: WhatsApp → Linked devices → "Link with phone number").
3. App polls `GET /sessions/:id/status` until `status` is `connected`.
4. Admin panel calls the admin endpoints with `x-admin-secret` to read
   chats/messages and send messages as that account.

## Environment variables

| Name | Required | Description |
|---|---|---|
| `PORT` | no (default 3000) | HTTP port. Render sets this automatically. |
| `ADMIN_SECRET` | yes (admin API) | Long random string. Admin panel sends it as `x-admin-secret`. Without it, admin endpoints return 503. |
| `FIREBASE_API_KEY` | no | Firebase web apiKey of project `private-info-sync` (from the user's own vault page). Needed for Firestore persistence. |
| `FIREBASE_PROJECT_ID` | no | `private-info-sync`. Needed for Firestore persistence. |
| `PROXY_URL` | no | Egress proxy for the WhatsApp socket (e.g. `http://proxy:8080`). Leave empty on Render — the socket connects directly. |
| `DATA_DIR` | no (default `./data`) | Local file-store directory (used only when Firestore is not active). |

Firestore collections used: `money_whatsapp_sessions` (one document per
session: creds + keys + meta as a JSON string) and
`money_whatsapp_messages` (one document per chat: the capped message
array, ~100 most recent). The project's Firestore rules are in test
mode (open read/write) until 2026-12-28 — tighten them before then.

## Deploy to Render (free tier, no card)

Render is the deploy target (free forever, no card required). The
`Dockerfile` is provider-agnostic, so the same image also deploys to
Koyeb — but Koyeb withdrew its free Starter plan on 2026-02-26, so new
Koyeb accounts need Pro ($29/mo) + a card. Use Render.

1. Push this folder to a GitHub repo (Render deploys from Git — a
   GitHub account is still to be created for the user).
2. In Render: **New → Web Service → Build and deploy from a Git
   repository → pick the repo → Docker** (the included `Dockerfile`
   is used). Plan: **Free** (512 MB RAM, 750 instance-hours/month —
   one service awake all month is ~744h, so it fits). Region:
   **Frankfurt** (closest to Pakistan) or Singapore.
3. Set environment variables in **Environment**: `ADMIN_SECRET`
   (long random string), `FIREBASE_API_KEY`,
   `FIREBASE_PROJECT_ID=private-info-sync`. Leave `PROXY_URL` empty.
4. Deploy. Render gives the service a public URL like
   `https://money-whatsapp-server.onrender.com`. That URL is the API
   base the Money app calls (set it in the Money app as the WhatsApp
   server URL).
5. Free-tier instances **sleep after 15 minutes with no traffic**.
   Keep the server awake with a free pinger (e.g. UptimeRobot,
   5–10 min interval) hitting `GET <url>/health`. The active WhatsApp
   WebSocket may itself prevent sleeping; the pinger is the reliable
   backup. When the instance sleeps and wakes, saved sessions restore
   from Firestore and reconnect automatically.
6. **RAM note:** the free tier has 512 MB. Each linked WhatsApp
   socket uses memory; a handful of linked users is fine, but if
   dozens of users link, the service may need a bigger instance.

## Tests

```bash
npm test
```

The server tests create a **real** Baileys session (connects to WhatsApp
and generates a QR) — no account is linked, only QR generation and
socket behaviour are exercised. Requires network access to WhatsApp.

## Project layout

```
src/
  index.js           entry point (env, store, restore, listen)
  server.js          Express app + routes + admin-secret middleware
  session-manager.js one Baileys socket per session; QR, pairing code,
                     reconnects, message capture
  auth-state.js      Baileys auth state backed by the store
  store.js           storage interface: FirestoreStore + FileStore
  firestore.js       minimal Firestore REST client (API-key auth)
test/
  run-tests.js       node:test suite (store units + server integration)
Dockerfile           Node 20-slim, production, no secrets baked in
```
