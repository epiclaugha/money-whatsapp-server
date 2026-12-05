'use strict';

/**
 * Tests for the Money WhatsApp multi-session server.
 *
 *   npm test
 *
 * The server test creates a REAL Baileys session (connects to WhatsApp
 * and generates a QR) — no account is linked, only QR generation and
 * socket stability are exercised. Requires network access to WhatsApp.
 * Firestore tests are skipped unless FIREBASE_API_KEY + FIREBASE_PROJECT_ID
 * are set AND reachable (the local sandbox blocks Firebase endpoints,
 * so the file-store fallback is what gets exercised here).
 */

const assert = require('node:assert');
const { describe, it, before, after } = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { FileStore, createStore } = require('../src/store');
const { SessionManager } = require('../src/session-manager');
const { createApp } = require('../src/server');

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'mws-test-'));
}

// ---------------------------------------------------------------------------
// FileStore unit tests
// ---------------------------------------------------------------------------

describe('FileStore', () => {
  it('round-trips a session blob with Buffers', async () => {
    const store = new FileStore(tmpDir());
    const creds = { me: { id: '923001234567@s.whatsapp.net' }, noiseKey: Buffer.from('abc123'), registered: false };
    const keys = { session: { abc: Buffer.from('keydata') } };
    await store.saveSession('s1', { creds, keys, meta: { phone: null, status: 'waiting' } });
    const loaded = await store.loadSession('s1');
    assert.deepStrictEqual(loaded.creds.me, creds.me);
    assert.ok(Buffer.isBuffer(loaded.creds.noiseKey), 'noiseKey revived as Buffer');
    assert.strictEqual(loaded.creds.noiseKey.toString(), 'abc123');
    assert.ok(Buffer.isBuffer(loaded.keys.session.abc));
    assert.strictEqual(loaded.meta.status, 'waiting');
    const list = await store.listSessions();
    assert.strictEqual(list.length, 1);
    assert.strictEqual(list[0].sessionId, 's1');
    await store.deleteSession('s1');
    assert.strictEqual(await store.loadSession('s1'), null);
  });

  it('stores and caps chat messages at 100', async () => {
    const store = new FileStore(tmpDir());
    const msgs = Array.from({ length: 120 }, (_, i) => ({ id: `m${i}`, text: `msg ${i}`, ts: i }));
    await store.saveChatMessages('s1', '923001234567@s.whatsapp.net', msgs);
    const loaded = await store.loadChatMessages('s1', '923001234567@s.whatsapp.net');
    assert.strictEqual(loaded.length, 100);
    assert.strictEqual(loaded[0].id, 'm20');
    assert.strictEqual(loaded[99].id, 'm119');
    const chats = await store.listChatIds('s1');
    assert.deepStrictEqual(chats, ['923001234567@s.whatsapp.net']);
    await store.deleteAllMessages('s1');
    assert.deepStrictEqual(await store.loadChatMessages('s1', '923001234567@s.whatsapp.net'), []);
  });
});

describe('createStore', () => {
  it('falls back to the file store when Firestore is unreachable', async () => {
    // NOTE: the API key alone is not what gates access in this sandbox —
    // Firestore accepted even a bogus key. An invalid project id is what
    // makes the probe fail (HTTP 403), so that is what triggers fallback.
    const prevKey = process.env.FIREBASE_API_KEY;
    const prevProject = process.env.FIREBASE_PROJECT_ID;
    process.env.FIREBASE_API_KEY = 'bogus-key-for-test';
    process.env.FIREBASE_PROJECT_ID = 'definitely-not-a-real-project-12345';
    try {
      const store = await createStore({ dataDir: tmpDir() });
      assert.strictEqual(store.name, 'file');
    } finally {
      if (prevKey === undefined) delete process.env.FIREBASE_API_KEY;
      else process.env.FIREBASE_API_KEY = prevKey;
      if (prevProject === undefined) delete process.env.FIREBASE_PROJECT_ID;
      else process.env.FIREBASE_PROJECT_ID = prevProject;
    }
  });
});

// ---------------------------------------------------------------------------
// Server integration tests (real Baileys session, no account linked)
// ---------------------------------------------------------------------------

describe('server', { timeout: 120000 }, () => {
  let server;
  let base;
  let manager;
  let sessionId;

  before(async () => {
    const store = new FileStore(tmpDir());
    manager = new SessionManager({ store });
    await manager.init();
    const app = createApp(manager, { adminSecret: 'test-secret' });
    server = app.listen(0);
    await new Promise((resolve) => server.once('listening', resolve));
    base = `http://127.0.0.1:${server.address().port}`;
  });

  after(async () => {
    await manager.shutdown();
    await new Promise((resolve) => server.close(resolve));
  });

  it('GET /health returns ok', async () => {
    const res = await fetch(`${base}/health`);
    assert.strictEqual(res.status, 200);
    const body = await res.json();
    assert.strictEqual(body.status, 'ok');
  });

  it('POST /sessions creates a session with a QR data URL', async () => {
    const res = await fetch(`${base}/sessions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    assert.strictEqual(res.status, 201);
    const body = await res.json();
    assert.ok(body.sessionId, 'sessionId present');
    assert.ok(
      typeof body.qrDataUrl === 'string' && body.qrDataUrl.startsWith('data:image/png;base64,'),
      'qrDataUrl is a PNG data URL'
    );
    assert.strictEqual(body.status, 'waiting');
    sessionId = body.sessionId;
  });

  it('GET /sessions/:id/status reports waiting', async () => {
    const res = await fetch(`${base}/sessions/${sessionId}/status`);
    assert.strictEqual(res.status, 200);
    const body = await res.json();
    assert.strictEqual(body.status, 'waiting');
    assert.strictEqual(body.phone, null);
  });

  it('GET /sessions/:id/qr returns the current QR', async () => {
    const res = await fetch(`${base}/sessions/${sessionId}/qr`);
    assert.strictEqual(res.status, 200);
    const body = await res.json();
    assert.ok(body.qrDataUrl && body.qrDataUrl.startsWith('data:image/png;base64,'));
  });

  it('admin endpoints require the secret', async () => {
    const noSecret = await fetch(`${base}/sessions`);
    assert.strictEqual(noSecret.status, 401);
    const withSecret = await fetch(`${base}/sessions`, {
      headers: { 'x-admin-secret': 'test-secret' },
    });
    assert.strictEqual(withSecret.status, 200);
    const list = await withSecret.json();
    assert.ok(Array.isArray(list));
    assert.ok(list.some((s) => s.id === sessionId));
  });

  it('POST /sessions/:id/send requires the secret and a connected session', async () => {
    const noSecret = await fetch(`${base}/sessions/${sessionId}/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ to: '923001234567', message: 'hi' }),
    });
    assert.strictEqual(noSecret.status, 401);
    const withSecret = await fetch(`${base}/sessions/${sessionId}/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-admin-secret': 'test-secret' },
      body: JSON.stringify({ to: '923001234567', message: 'hi' }),
    });
    // Session is waiting (not linked), so sending must fail cleanly, not crash.
    assert.strictEqual(withSecret.status, 409);
  });

  it('GET /sessions/:id/chats returns an empty list for a fresh session', async () => {
    const res = await fetch(`${base}/sessions/${sessionId}/chats`, {
      headers: { 'x-admin-secret': 'test-secret' },
    });
    assert.strictEqual(res.status, 200);
    assert.deepStrictEqual(await res.json(), []);
  });

  it('DELETE /sessions/:id removes the session', async () => {
    const res = await fetch(`${base}/sessions/${sessionId}`, {
      method: 'DELETE',
      headers: { 'x-admin-secret': 'test-secret' },
    });
    assert.strictEqual(res.status, 200);
    const after = await fetch(`${base}/sessions/${sessionId}/status`);
    assert.strictEqual(after.status, 404);
  });
});
