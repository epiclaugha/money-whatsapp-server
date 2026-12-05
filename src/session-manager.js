'use strict';

/**
 * SessionManager — one Baileys socket per linked WhatsApp account.
 *
 * A session is one user's linked WhatsApp. Lifecycle:
 *   waiting    — socket up, QR (or pairing code) offered, not yet linked
 *   connected  — socket open, the account is linked and usable
 *   offline    — socket closed; reconnecting with backoff (or logged out,
 *                in which case stored auth is cleared and a fresh QR is
 *                issued on the next start, like the reference bot)
 *
 * Connection pattern mirrors the reference implementation in
 * ~/workspace/whatsapp-agent-linked/index.js (Baileys v7, optional
 * egress-proxy agent, fetchLatestBaileysVersion with fallback).
 * The proxy is optional: PROXY_URL (or HTTPS_PROXY) only when set —
 * on Koyeb there is no proxy and the socket connects directly.
 *
 * Messages (incoming + outgoing) are kept in memory per chat, capped
 * at 100, and persisted through the store so they survive restarts.
 * No auto-replies: the admin operates each account through the API.
 */

const crypto = require('crypto');
const pino = require('pino');
const QRCode = require('qrcode');
const { HttpsProxyAgent } = require('https-proxy-agent');
const {
  default: makeWASocket,
  DisconnectReason,
  fetchLatestBaileysVersion,
} = require('@whiskeysockets/baileys');
const { useStoreAuthState } = require('./auth-state');
const { MAX_MESSAGES_PER_CHAT } = require('./store');

const RECONNECT_BASE_MS = 5000;
const RECONNECT_MAX_MS = 60000;
const QR_WAIT_MS = 15000;
const VERSION_FETCH_TIMEOUT_MS = 5000;

/** Cached Baileys version (fetched once per process, with a timeout, so
 * session creation is never blocked by a slow version lookup). */
let cachedVersionPromise = null;
function getBaileysVersion() {
  if (!cachedVersionPromise) {
    cachedVersionPromise = (async () => {
      try {
        const v = await Promise.race([
          fetchLatestBaileysVersion(),
          new Promise((_, reject) => setTimeout(() => reject(new Error('version fetch timeout')), VERSION_FETCH_TIMEOUT_MS)),
        ]);
        return v.version;
      } catch (err) {
        console.log('[baileys] could not fetch latest version, using built-in defaults:', err.message);
        return undefined;
      }
    })();
  }
  return cachedVersionPromise;
}

/** Normalize a phone number to digits-only international format (no '+'). */
function normalizePhone(phone) {
  const digits = String(phone || '').replace(/\D/g, '');
  if (!digits) return '';
  // Pakistani numbers given as 03XX... -> 92XX...
  if (digits.startsWith('0')) return '92' + digits.slice(1);
  return digits;
}

/** JID for a 1:1 chat from a phone number (digits or a full JID). */
function toJid(to) {
  const raw = String(to || '').trim();
  if (raw.includes('@')) return raw;
  return `${normalizePhone(raw)}@s.whatsapp.net`;
}

/** Unwrap ephemeral / view-once wrappers to the real message content. */
function unwrap(message) {
  if (!message) return null;
  if (message.ephemeralMessage) return unwrap(message.ephemeralMessage.message);
  if (message.viewOnceMessage) return unwrap(message.viewOnceMessage.message);
  if (message.viewOnceMessageV2) return unwrap(message.viewOnceMessageV2.message);
  return message;
}

/** Extract readable text from a Baileys message (or '' when there is none). */
function extractText(msg) {
  const content = unwrap(msg.message);
  if (!content) return '';
  return (
    content.conversation ||
    (content.extendedTextMessage && content.extendedTextMessage.text) ||
    (content.imageMessage && content.imageMessage.caption) ||
    (content.videoMessage && content.videoMessage.caption) ||
    (content.documentMessage && content.documentMessage.caption) ||
    ''
  );
}

function messageType(msg) {
  const content = unwrap(msg.message);
  if (!content) return 'unknown';
  return Object.keys(content)[0] || 'unknown';
}

class SessionManager {
  constructor({ store }) {
    this.store = store;
    this.sessions = new Map(); // id -> session record
  }

  /** Restore all saved sessions and reconnect them. */
  async init() {
    let saved = [];
    try {
      saved = await this.store.listSessions();
    } catch (err) {
      console.error('[sessions] could not list saved sessions:', err.message);
    }
    for (const { sessionId, meta } of saved) {
      try {
        await this.createSession(sessionId, { phone: meta && meta.phone ? meta.phone : null, restore: true });
      } catch (err) {
        console.error(`[sessions] failed to restore ${sessionId}:`, err.message);
      }
    }
    console.log(`[sessions] restored ${this.sessions.size} session(s)`);
  }

  count() {
    return this.sessions.size;
  }

  get(id) {
    return this.sessions.get(id) || null;
  }

  listSessions() {
    return [...this.sessions.values()].map((s) => ({
      id: s.id,
      phone: s.phone,
      status: s.status,
      linkedAt: s.linkedAt,
      createdAt: s.createdAt,
    }));
  }

  /** Create (or return the existing) session. `id` may be null for a new one. */
  async createSession(id, { phone, restore } = {}) {
    if (id && this.sessions.has(id)) return this.sessions.get(id);
    const sessionId = id || `ws_${crypto.randomUUID()}`;
    const session = {
      id: sessionId,
      phone: phone ? normalizePhone(phone) : null,
      status: 'waiting',
      qrDataUrl: null,
      qrAt: null,
      pairingCode: null,
      pairingCodeAt: null,
      linkedAt: null,
      createdAt: new Date().toISOString(),
      sock: null,
      saveCreds: null,
      creds: null,
      stopped: false,
      reconnectAttempts: 0,
      reconnectTimer: null,
      pairingRequested: false,
      messages: new Map(), // chatId -> [message]
      chats: new Map(), // chatId -> {id, name, lastMessage, lastMessageAt, count}
    };
    this.sessions.set(sessionId, session);

    // Restore saved meta (linked phone / linkedAt) and message history.
    if (restore) {
      const saved = await this.store.loadSession(sessionId).catch(() => null);
      if (saved && saved.meta) {
        session.phone = saved.meta.phone || session.phone;
        session.linkedAt = saved.meta.linkedAt || null;
        session.createdAt = saved.meta.createdAt || session.createdAt;
      }
    }
    await this.restoreMessages(session);
    await this.startSocket(session);
    return session;
  }

  /** Load persisted message history for all chats of a session. */
  async restoreMessages(session) {
    let chatIds = [];
    try {
      chatIds = await this.store.listChatIds(session.id);
    } catch (err) {
      console.error(`[sessions:${session.id}] could not list stored chats:`, err.message);
      return;
    }
    for (const chatId of chatIds) {
      try {
        const arr = await this.store.loadChatMessages(session.id, chatId);
        if (arr.length) {
          session.messages.set(chatId, arr);
          const last = arr[arr.length - 1];
          const other = chatId.split('@')[0];
          session.chats.set(chatId, {
            id: chatId,
            name: (!last.fromMe && last.pushName) || other,
            lastMessage: last.text || '',
            lastMessageAt: last.ts || null,
            count: arr.length,
          });
        }
      } catch (err) {
        console.error(`[sessions:${session.id}] could not restore chat ${chatId}:`, err.message);
      }
    }
  }

  /** Start (or restart) the Baileys socket for a session. */
  async startSocket(session) {
    if (session.stopped) return;
    session.pairingRequested = false;

    const version = await getBaileysVersion();

    const { state, saveCreds } = await useStoreAuthState(this.store, session.id);
    session.saveCreds = saveCreds;
    session.creds = state.creds;

    const proxyUrl =
      process.env.PROXY_URL || process.env.HTTPS_PROXY || process.env.https_proxy || process.env.HTTP_PROXY || '';
    const proxyAgent = proxyUrl ? new HttpsProxyAgent(proxyUrl) : undefined;
    if (proxyAgent) console.log(`[sessions:${session.id}] using proxy agent for the WhatsApp socket`);

    const sock = makeWASocket({
      version,
      auth: state,
      logger: pino({ level: 'silent' }),
      browser: ['Money App', 'Chrome', '1.0'],
      syncFullHistory: false,
      markOnlineOnConnect: false,
      printQRInTerminal: false,
      agent: proxyAgent,
      options: {
        headers: {
          'User-Agent':
            'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36',
        },
      },
    });
    session.sock = sock;

    sock.ev.on('creds.update', saveCreds);

    sock.ev.on('connection.update', async (update) => {
      const { connection, lastDisconnect, qr } = update;

      if (qr) {
        try {
          session.qrDataUrl = await QRCode.toDataURL(qr);
          session.qrAt = Date.now();
        } catch (err) {
          console.error(`[sessions:${session.id}] failed to render QR:`, err.message);
        }
        session.status = 'waiting';
        if (session.phone && !state.creds.registered) {
          await this.requestPairingCode(session);
        }
      }

      if (connection === 'open') {
        session.status = 'connected';
        session.reconnectAttempts = 0;
        session.qrDataUrl = null;
        session.pairingCode = null;
        const userId = sock.user && sock.user.id ? sock.user.id : '';
        const number = userId.split('@')[0].split(':')[0];
        if (number) session.phone = number;
        session.linkedAt = new Date().toISOString();
        console.log(`[sessions:${session.id}] CONNECTED as ${userId || '(unknown)'}`);
        await this.store
          .saveSession(session.id, {
            meta: { phone: session.phone, status: 'connected', linkedAt: session.linkedAt, createdAt: session.createdAt },
          })
          .catch((err) => console.error(`[sessions:${session.id}] failed to save meta:`, err.message));
      }

      if (connection === 'close') {
        const statusCode =
          lastDisconnect && lastDisconnect.error && lastDisconnect.error.output
            ? lastDisconnect.error.output.statusCode
            : null;
        const loggedOut = statusCode === DisconnectReason.loggedOut;
        console.log(`[sessions:${session.id}] closed (status ${statusCode || 'unknown'})${loggedOut ? ' — LOGGED OUT' : ''}`);
        session.status = 'offline';
        session.sock = null;
        if (loggedOut) {
          // Session was unlinked from the phone: clear stored auth so a
          // fresh QR is issued on restart (same pattern as the reference bot).
          await this.store.deleteSession(session.id).catch(() => {});
          session.phone = null;
          session.linkedAt = null;
          session.qrDataUrl = null;
          session.pairingCode = null;
        }
        if (!session.stopped) {
          const delay = Math.min(RECONNECT_BASE_MS * Math.pow(2, session.reconnectAttempts), RECONNECT_MAX_MS);
          session.reconnectAttempts += 1;
          console.log(`[sessions:${session.id}] reconnecting in ${Math.round(delay / 1000)}s...`);
          session.reconnectTimer = setTimeout(() => this.startSocket(session), delay);
        }
      }
    });

    sock.ev.on('messages.upsert', async ({ messages, type }) => {
      if (type !== 'notify') return;
      for (const msg of messages) {
        try {
          if (!msg.message) continue;
          const chatId = msg.key && msg.key.remoteJid;
          if (!chatId || chatId === 'status@broadcast') continue;
          const entry = {
            id: msg.key.id,
            chatId,
            fromMe: !!msg.key.fromMe,
            sender: msg.key.participant || chatId,
            pushName: msg.pushName || null,
            text: extractText(msg),
            type: messageType(msg),
            ts: msg.messageTimestamp ? Number(msg.messageTimestamp) * 1000 : Date.now(),
          };
          this.addMessage(session, entry);
        } catch (err) {
          console.error(`[sessions:${session.id}] error handling message:`, err.message);
        }
      }
    });
  }

  /** Request a pairing code for the session's phone (once per QR). */
  async requestPairingCode(session) {
    if (session.pairingRequested) return session.pairingCode;
    if (!session.phone || !session.sock) return null;
    if (session.creds && session.creds.registered) return null;
    session.pairingRequested = true;
    try {
      const code = await session.sock.requestPairingCode(session.phone);
      session.pairingCode = String(code).trim();
      session.pairingCodeAt = Date.now();
      console.log(`[sessions:${session.id}] pairing code issued for ${session.phone}`);
      return session.pairingCode;
    } catch (err) {
      console.error(`[sessions:${session.id}] failed to get pairing code:`, err.message);
      session.pairingRequested = false; // allow a retry on the next QR refresh
      return null;
    }
  }

  /** Request a fresh pairing code (admin/user action). */
  async requestFreshPairingCode(session, phone) {
    if (phone) session.phone = normalizePhone(phone);
    if (!session.phone) throw new Error('no phone number for this session');
    if (session.status === 'connected') throw new Error('session is already linked');
    if (!session.sock) throw new Error('socket is not running');
    session.pairingRequested = false;
    const code = await this.requestPairingCode(session);
    if (!code) throw new Error('pairing code could not be issued (socket not ready — try again in a few seconds)');
    return code;
  }

  /** Wait for the first QR (and pairing code when a phone was given). */
  async waitForQr(session, timeoutMs = QR_WAIT_MS) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (session.qrDataUrl && (!session.phone || session.pairingCode)) return true;
      if (session.status === 'connected') return true;
      await new Promise((r) => setTimeout(r, 500));
    }
    return !!session.qrDataUrl;
  }

  /** Record a message in memory + persist the chat's capped history. */
  addMessage(session, entry) {
    const arr = session.messages.get(entry.chatId) || [];
    if (arr.some((m) => m.id === entry.id)) return;
    arr.push(entry);
    arr.sort((a, b) => a.ts - b.ts);
    if (arr.length > MAX_MESSAGES_PER_CHAT) arr.splice(0, arr.length - MAX_MESSAGES_PER_CHAT);
    session.messages.set(entry.chatId, arr);

    const other = entry.chatId.split('@')[0];
    const prev = session.chats.get(entry.chatId);
    const name = !entry.fromMe && entry.pushName ? entry.pushName : prev ? prev.name : other;
    session.chats.set(entry.chatId, {
      id: entry.chatId,
      name,
      lastMessage: entry.text || '',
      lastMessageAt: entry.ts,
      count: arr.length,
    });

    this.store.saveChatMessages(session.id, entry.chatId, arr).catch((err) => {
      console.error(`[sessions:${session.id}] failed to persist messages for ${entry.chatId}:`, err.message);
    });
  }

  /** Send a WhatsApp message as the linked account. */
  async sendMessage(session, to, text) {
    if (!session.sock || session.status !== 'connected') {
      throw new Error('session is not connected');
    }
    const body = String(text || '').trim();
    if (!body) throw new Error('message is empty');
    const jid = toJid(to);
    const sent = await session.sock.sendMessage(jid, { text: body });
    const entry = {
      id: (sent && sent.key && sent.key.id) || `out_${Date.now()}`,
      chatId: jid,
      fromMe: true,
      sender: session.phone ? `${session.phone}@s.whatsapp.net` : jid,
      pushName: null,
      text: body,
      type: 'conversation',
      ts: Date.now(),
    };
    this.addMessage(session, entry);
    return entry;
  }

  /** Recent chats of a session (derived from stored messages). */
  getChats(session) {
    return [...session.chats.values()].sort((a, b) => (b.lastMessageAt || 0) - (a.lastMessageAt || 0)).slice(0, 50);
  }

  /** Recent messages in a chat, oldest first. */
  getMessages(session, chatId, limit = 50) {
    const arr = session.messages.get(chatId) || [];
    const n = Math.max(1, Math.min(100, parseInt(limit, 10) || 50));
    return arr.slice(-n);
  }

  /** Unlink + delete a session (local auth and stored data included). */
  async deleteSession(id) {
    const session = this.sessions.get(id);
    if (!session) return false;
    session.stopped = true;
    if (session.reconnectTimer) clearTimeout(session.reconnectTimer);
    const sock = session.sock;
    session.sock = null;
    if (sock) {
      try {
        if (session.status === 'connected' && typeof sock.logout === 'function') {
          await sock.logout();
        }
      } catch (err) {
        console.error(`[sessions:${id}] logout failed (continuing with local delete):`, err.message);
      }
      try {
        if (typeof sock.end === 'function') sock.end();
      } catch {
        // ignore
      }
    }
    await this.store.deleteSession(id).catch((err) => {
      console.error(`[sessions:${id}] failed to delete stored data:`, err.message);
    });
    await this.store.deleteAllMessages(id).catch((err) => {
      console.error(`[sessions:${id}] failed to delete stored messages:`, err.message);
    });
    this.sessions.delete(id);
    console.log(`[sessions:${id}] deleted`);
    return true;
  }

  /** Stop a session's socket without deleting any stored data. */
  stopSocket(session) {
    session.stopped = true;
    if (session.reconnectTimer) {
      clearTimeout(session.reconnectTimer);
      session.reconnectTimer = null;
    }
    const sock = session.sock;
    session.sock = null;
    if (sock) {
      try {
        if (typeof sock.end === 'function') sock.end();
      } catch {
        // ignore
      }
    }
  }

  /** Stop all sockets (used on shutdown). Stored data is kept so
   * sessions restore on the next start — nothing is deleted here. */
  async shutdown() {
    for (const session of [...this.sessions.values()]) {
      this.stopSocket(session);
    }
  }
}

module.exports = { SessionManager, normalizePhone, toJid, QR_WAIT_MS };
