'use strict';

/**
 * REST API for the Money WhatsApp multi-session server.
 *
 * Public (user-facing — the Money app calls these while a user links
 * their WhatsApp; no secret needed, the sessionId is a random UUID):
 *   POST /sessions                 create a session (QR + optional pairing code)
 *   GET  /sessions/:id/qr         current QR data URL (+ pairing code, if any)
 *   GET  /sessions/:id/status     connection status
 *   POST /sessions/:id/pairing-code  request a fresh pairing code {phone?}
 *   GET  /health                  {status:"ok"}
 *
 * Admin-only (require header `x-admin-secret` == ADMIN_SECRET env var;
 * 503 when no ADMIN_SECRET is configured, 401 on mismatch):
 *   GET  /sessions                list all sessions
 *   POST /sessions/:id/send       send a message as the linked account
 *   GET  /sessions/:id/chats      recent chats of the account
 *   GET  /sessions/:id/messages?chat=<chatId>&limit=50
 *   DELETE /sessions/:id          unlink + delete the session
 */

const express = require('express');
const { QR_WAIT_MS } = require('./session-manager');

function createApp(manager, { adminSecret }) {
  const app = express();
  app.use(express.json({ limit: '1mb' }));

  // CORS: the Money app (a static page on another origin) calls this API
  // from the browser. Allow any origin; admin endpoints are protected by
  // the x-admin-secret header, not by origin. Handle OPTIONS preflight.
  app.use((req, res, next) => {
    res.header('Access-Control-Allow-Origin', '*');
    res.header('Access-Control-Allow-Headers', 'Content-Type, x-admin-secret');
    res.header('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
    if (req.method === 'OPTIONS') return res.sendStatus(204);
    next();
  });

  const requireAdmin = (req, res, next) => {
    if (!adminSecret) return res.status(503).json({ error: 'admin secret not configured' });
    if (req.header('x-admin-secret') !== adminSecret) {
      return res.status(401).json({ error: 'unauthorized' });
    }
    next();
  };

  const findSession = (req, res) => {
    const session = manager.get(req.params.id);
    if (!session) {
      res.status(404).json({ error: 'session not found' });
      return null;
    }
    return session;
  };

  app.get('/health', (req, res) => {
    res.json({ status: 'ok', sessions: manager.count(), uptimeSec: Math.floor(process.uptime()) });
  });

  // ---- user-facing: create a session and get its QR / pairing code ----
  app.post('/sessions', async (req, res) => {
    try {
      const phone = req.body && req.body.phone ? String(req.body.phone) : null;
      const session = await manager.createSession(null, { phone });
      // Wait briefly for the first QR (and pairing code when a phone was
      // given) so the caller usually gets them in this same response.
      await manager.waitForQr(session, QR_WAIT_MS);
      res.status(201).json({
        sessionId: session.id,
        qrDataUrl: session.qrDataUrl,
        pairingCode: session.pairingCode || null,
        status: session.status,
      });
    } catch (err) {
      console.error('[api] POST /sessions failed:', err.message);
      res.status(500).json({ error: err.message });
    }
  });

  app.get('/sessions', requireAdmin, (req, res) => {
    res.json(manager.listSessions());
  });

  app.get('/sessions/:id/qr', (req, res) => {
    const session = findSession(req, res);
    if (!session) return;
    res.json({
      sessionId: session.id,
      qrDataUrl: session.qrDataUrl,
      pairingCode: session.pairingCode || null,
      status: session.status,
    });
  });

  app.get('/sessions/:id/status', (req, res) => {
    const session = findSession(req, res);
    if (!session) return;
    res.json({
      id: session.id,
      phone: session.phone,
      status: session.status,
      linkedAt: session.linkedAt,
      createdAt: session.createdAt,
    });
  });

  app.post('/sessions/:id/pairing-code', async (req, res) => {
    const session = findSession(req, res);
    if (!session) return;
    try {
      const phone = req.body && req.body.phone ? String(req.body.phone) : null;
      const code = await manager.requestFreshPairingCode(session, phone);
      res.json({ sessionId: session.id, pairingCode: code, status: session.status });
    } catch (err) {
      console.error(`[api] pairing-code for ${session.id} failed:`, err.message);
      res.status(409).json({ error: err.message });
    }
  });

  // ---- admin-only ----
  app.post('/sessions/:id/send', requireAdmin, async (req, res) => {
    const session = findSession(req, res);
    if (!session) return;
    const to = req.body && req.body.to ? String(req.body.to) : '';
    const message = req.body && req.body.message ? String(req.body.message) : '';
    if (!to || !message.trim()) {
      return res.status(400).json({ error: 'to and message are required' });
    }
    try {
      const sent = await manager.sendMessage(session, to, message);
      res.json({ ok: true, messageId: sent.id, chatId: sent.chatId });
    } catch (err) {
      console.error(`[api] send for ${session.id} failed:`, err.message);
      res.status(409).json({ error: err.message });
    }
  });

  app.get('/sessions/:id/chats', requireAdmin, (req, res) => {
    const session = findSession(req, res);
    if (!session) return;
    res.json(manager.getChats(session));
  });

  app.get('/sessions/:id/messages', requireAdmin, (req, res) => {
    const session = findSession(req, res);
    if (!session) return;
    const chatId = req.query.chat ? String(req.query.chat) : '';
    if (!chatId) return res.status(400).json({ error: 'query param chat is required' });
    res.json(manager.getMessages(session, chatId, req.query.limit));
  });

  app.delete('/sessions/:id', requireAdmin, async (req, res) => {
    const ok = await manager.deleteSession(req.params.id);
    if (!ok) return res.status(404).json({ error: 'session not found' });
    res.json({ ok: true });
  });

  // Unknown routes / errors
  app.use((req, res) => res.status(404).json({ error: 'not found' }));
  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, next) => {
    console.error('[api] error:', err.message);
    res.status(500).json({ error: 'internal error' });
  });

  return app;
}

module.exports = { createApp };
