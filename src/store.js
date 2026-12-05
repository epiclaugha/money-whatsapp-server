'use strict';

/**
 * Pluggable storage for the WhatsApp multi-session server.
 *
 * One interface, two implementations:
 *   - FirestoreStore: persists to Firestore (project private-info-sync),
 *     collections `money_whatsapp_sessions` and `money_whatsapp_messages`.
 *     This is the production store — sessions survive redeploys and the
 *     Koyeb instance scaling to zero.
 *   - FileStore: local JSON files under DATA_DIR. Used when Firebase is
 *     not configured or Firestore is unreachable (e.g. local sandbox,
 *     which blocks Firebase endpoints). On Koyeb the disk is ephemeral,
 *     so file-stored sessions are lost on redeploy — Firestore is
 *     preferred whenever it is reachable.
 *
 * Session blob (one record per session):
 *   { creds, keys, meta }
 *   creds: Baileys auth creds (Buffers revived via BufferJSON)
 *   keys:  { [type]: { [id]: value } } — Baileys signal keys
 *   meta:  { phone, status, linkedAt, createdAt }
 *
 * Messages: one record per (session, chat), an array of message objects
 * capped at 100 (most recent). The admin panel reads them through the API.
 *
 * All writes for one session are serialized through a per-session mutex
 * (a promise chain) so concurrent Baileys events cannot interleave a
 * read-modify-write.
 */

const fs = require('fs');
const path = require('path');
const { BufferJSON } = require('@whiskeysockets/baileys');
const { FirestoreClient, str } = require('./firestore');

const SESSIONS_COLLECTION = 'money_whatsapp_sessions';
const MESSAGES_COLLECTION = 'money_whatsapp_messages';
const MAX_MESSAGES_PER_CHAT = 100;

/** Serialize a session blob (creds/keys contain Buffers). */
function encodeSession(blob) {
  return JSON.stringify(blob, BufferJSON.replacer);
}

/** Parse a session blob, reviving Buffers. Returns null on bad input. */
function decodeSession(text) {
  if (!text) return null;
  try {
    return JSON.parse(text, BufferJSON.reviver);
  } catch (err) {
    console.warn('[store] corrupt session blob, ignoring:', err.message);
    return null;
  }
}

/** Document/file id for a chat's message list. */
function messageRecordId(sessionId, chatId) {
  return `${sessionId}__${encodeURIComponent(chatId)}`;
}

/** Simple per-key promise-chain mutex. */
function createMutex() {
  const chains = new Map();
  return (key, fn) => {
    const prev = chains.get(key) || Promise.resolve();
    const next = prev.then(fn, fn);
    chains.set(key, next.catch(() => {}));
    return next;
  };
}

// ---------------------------------------------------------------------------
// Firestore store
// ---------------------------------------------------------------------------

class FirestoreStore {
  constructor(apiKey, projectId) {
    this.name = 'firestore';
    this.client = new FirestoreClient({ apiKey, projectId });
    this.mutex = createMutex();
  }

  async probe() {
    return this.client.probe();
  }

  async loadSession(sessionId) {
    const doc = await this.client.getDoc(SESSIONS_COLLECTION, sessionId);
    if (!doc || !doc.fields || !doc.fields.data) return null;
    return decodeSession(doc.fields.data.stringValue);
  }

  async saveSession(sessionId, patch) {
    return this.mutex(sessionId, async () => {
      const current = (await this.loadSession(sessionId)) || {};
      const merged = { ...current, ...patch };
      await this.client.setDoc(SESSIONS_COLLECTION, sessionId, { data: str(encodeSession(merged)) });
    });
  }

  async deleteSession(sessionId) {
    return this.mutex(sessionId, async () => {
      await this.client.deleteDoc(SESSIONS_COLLECTION, sessionId);
    });
  }

  async listSessions() {
    const docs = await this.client.listDocs(SESSIONS_COLLECTION, 200);
    const out = [];
    for (const doc of docs) {
      const id = doc.name.split('/').pop();
      const blob = doc.fields && doc.fields.data ? decodeSession(doc.fields.data.stringValue) : null;
      out.push({ sessionId: id, meta: (blob && blob.meta) || null });
    }
    return out;
  }

  async saveChatMessages(sessionId, chatId, messages) {
    const recordId = messageRecordId(sessionId, chatId);
    await this.client.setDoc(MESSAGES_COLLECTION, recordId, {
      data: str(JSON.stringify(messages.slice(-MAX_MESSAGES_PER_CHAT))),
      sessionId: str(sessionId),
      chatId: str(chatId),
    });
  }

  async loadChatMessages(sessionId, chatId) {
    const doc = await this.client.getDoc(MESSAGES_COLLECTION, messageRecordId(sessionId, chatId));
    if (!doc || !doc.fields || !doc.fields.data) return [];
    try {
      const arr = JSON.parse(doc.fields.data.stringValue);
      return Array.isArray(arr) ? arr : [];
    } catch {
      return [];
    }
  }

  async listChatIds(sessionId) {
    const docs = await this.client.listDocs(MESSAGES_COLLECTION, 200);
    const prefix = `${sessionId}__`;
    const ids = [];
    for (const doc of docs) {
      const recordId = doc.name.split('/').pop();
      if (recordId.startsWith(prefix)) {
        try {
          ids.push(decodeURIComponent(recordId.slice(prefix.length)));
        } catch {
          // ignore undecodable ids
        }
      }
    }
    return ids;
  }

  async deleteAllMessages(sessionId) {
    const docs = await this.client.listDocs(MESSAGES_COLLECTION, 200);
    const prefix = `${sessionId}__`;
    for (const doc of docs) {
      const recordId = doc.name.split('/').pop();
      if (recordId.startsWith(prefix)) {
        await this.client.deleteDoc(MESSAGES_COLLECTION, recordId).catch(() => {});
      }
    }
  }
}

// ---------------------------------------------------------------------------
// File store (local JSON files)
// ---------------------------------------------------------------------------

class FileStore {
  constructor(dataDir) {
    this.name = 'file';
    this.dataDir = dataDir;
    this.sessionsDir = path.join(dataDir, 'sessions');
    this.messagesDir = path.join(dataDir, 'messages');
    fs.mkdirSync(this.sessionsDir, { recursive: true });
    fs.mkdirSync(this.messagesDir, { recursive: true });
    this.mutex = createMutex();
  }

  _sessionPath(sessionId) {
    return path.join(this.sessionsDir, `${encodeURIComponent(sessionId)}.json`);
  }

  _messagePath(sessionId, chatId) {
    return path.join(this.messagesDir, `${messageRecordId(sessionId, chatId)}.json`);
  }

  async loadSession(sessionId) {
    try {
      return decodeSession(await fs.promises.readFile(this._sessionPath(sessionId), 'utf-8'));
    } catch {
      return null;
    }
  }

  async saveSession(sessionId, patch) {
    return this.mutex(sessionId, async () => {
      const current = (await this.loadSession(sessionId)) || {};
      const merged = { ...current, ...patch };
      await fs.promises.writeFile(this._sessionPath(sessionId), encodeSession(merged), 'utf-8');
    });
  }

  async deleteSession(sessionId) {
    return this.mutex(sessionId, async () => {
      await fs.promises.unlink(this._sessionPath(sessionId)).catch(() => {});
    });
  }

  async listSessions() {
    const files = await fs.promises.readdir(this.sessionsDir).catch(() => []);
    const out = [];
    for (const file of files) {
      if (!file.endsWith('.json')) continue;
      const sessionId = decodeURIComponent(file.slice(0, -'.json'.length));
      const blob = await this.loadSession(sessionId);
      out.push({ sessionId, meta: (blob && blob.meta) || null });
    }
    return out;
  }

  async saveChatMessages(sessionId, chatId, messages) {
    await fs.promises.writeFile(
      this._messagePath(sessionId, chatId),
      JSON.stringify(messages.slice(-MAX_MESSAGES_PER_CHAT)),
      'utf-8'
    );
  }

  async loadChatMessages(sessionId, chatId) {
    try {
      const arr = JSON.parse(await fs.promises.readFile(this._messagePath(sessionId, chatId), 'utf-8'));
      return Array.isArray(arr) ? arr : [];
    } catch {
      return [];
    }
  }

  async listChatIds(sessionId) {
    const files = await fs.promises.readdir(this.messagesDir).catch(() => []);
    const prefix = `${sessionId}__`;
    const ids = [];
    for (const file of files) {
      if (!file.startsWith(prefix) || !file.endsWith('.json')) continue;
      try {
        ids.push(decodeURIComponent(file.slice(prefix.length, -'.json'.length)));
      } catch {
        // ignore undecodable ids
      }
    }
    return ids;
  }

  async deleteAllMessages(sessionId) {
    const files = await fs.promises.readdir(this.messagesDir).catch(() => []);
    const prefix = `${sessionId}__`;
    for (const file of files) {
      if (file.startsWith(prefix)) {
        await fs.promises.unlink(path.join(this.messagesDir, file)).catch(() => {});
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Factory: prefer Firestore when configured AND reachable, else file store.
// ---------------------------------------------------------------------------

async function createStore({ dataDir }) {
  const apiKey = (process.env.FIREBASE_API_KEY || '').trim();
  const projectId = (process.env.FIREBASE_PROJECT_ID || '').trim();
  if (apiKey && projectId) {
    const firestoreStore = new FirestoreStore(apiKey, projectId);
    try {
      await firestoreStore.probe();
      console.log('[store] using Firestore (project %s)', projectId);
      return firestoreStore;
    } catch (err) {
      console.warn('[store] Firestore unreachable (%s) — falling back to file store', err.message);
    }
  } else {
    console.log('[store] FIREBASE_API_KEY / FIREBASE_PROJECT_ID not set — using file store');
  }
  const fileStore = new FileStore(dataDir);
  console.log('[store] using file store at %s (sessions are lost on redeploy)', dataDir);
  return fileStore;
}

module.exports = { createStore, FirestoreStore, FileStore, MAX_MESSAGES_PER_CHAT };
