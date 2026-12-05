'use strict';

/**
 * Money WhatsApp multi-session server — entry point.
 *
 *   npm start
 *
 * Env vars (see README.md and .env.example):
 *   PORT               HTTP port (default 3000; Render sets PORT itself)
 *   ADMIN_SECRET       secret the admin panel sends as x-admin-secret
 *   FIREBASE_API_KEY   Firebase web apiKey for project private-info-sync
 *   FIREBASE_PROJECT_ID  (private-info-sync)
 *   PROXY_URL          optional egress proxy for the WhatsApp socket
 *   DATA_DIR           local file-store directory (fallback store only)
 *
 * No secrets are baked into the image — everything comes from env vars.
 */

require('dotenv').config();

const path = require('path');
const { createStore } = require('./store');
const { SessionManager } = require('./session-manager');
const { createApp } = require('./server');

async function main() {
  const dataDir = process.env.DATA_DIR || path.join(__dirname, '..', 'data');
  const store = await createStore({ dataDir });

  const manager = new SessionManager({ store });
  await manager.init();

  const adminSecret = (process.env.ADMIN_SECRET || '').trim();
  if (!adminSecret) {
    console.warn('[server] WARNING: ADMIN_SECRET is not set — admin endpoints will return 503');
  }
  const app = createApp(manager, { adminSecret });

  const port = parseInt(process.env.PORT || '3000', 10);
  const server = app.listen(port, () => {
    console.log(`[server] listening on :${port} (store: ${store.name}, sessions: ${manager.count()})`);
  });

  let shuttingDown = false;
  const shutdown = async (signal) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`[server] ${signal} — shutting down`);
    server.close(() => process.exit(0));
    await manager.shutdown();
    setTimeout(() => process.exit(0), 5000).unref();
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

main().catch((err) => {
  console.error('[fatal]', err);
  process.exit(1);
});
