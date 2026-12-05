'use strict';

/**
 * Baileys auth state backed by the pluggable store (Firestore or files).
 *
 * Mirrors `useMultiFileAuthState` from @whiskeysockets/baileys, but the
 * creds + signal keys live in the store instead of a folder of JSON
 * files, so sessions survive restarts and redeploys.
 *
 * Returns { state, saveCreds } where state = { creds, keys } matches
 * Baileys' AuthenticationState. The keys store follows Baileys'
 * SignalKeyStore interface: get(type, ids) / set(data).
 * `app-state-sync-key` values are converted with
 * proto.Message.AppStateSyncKeyData.fromObject on read, exactly like
 * useMultiFileAuthState does.
 */

const { initAuthCreds, proto } = require('@whiskeysockets/baileys');

async function useStoreAuthState(store, sessionId) {
  const saved = (await store.loadSession(sessionId)) || {};
  const creds = saved.creds || initAuthCreds();
  const keysCache = saved.keys || {};

  const keys = {
    get: async (type, ids) => {
      const data = {};
      for (const id of ids) {
        let value = keysCache[type] ? keysCache[type][id] : undefined;
        if (type === 'app-state-sync-key' && value) {
          value = proto.Message.AppStateSyncKeyData.fromObject(value);
        }
        data[id] = value === undefined ? null : value;
      }
      return data;
    },
    set: async (data) => {
      for (const type of Object.keys(data)) {
        if (!keysCache[type]) keysCache[type] = {};
        for (const id of Object.keys(data[type])) {
          const value = data[type][id];
          if (value) keysCache[type][id] = value;
          else delete keysCache[type][id];
        }
      }
      await store.saveSession(sessionId, { creds, keys: keysCache });
    },
  };

  return {
    state: { creds, keys },
    saveCreds: async () => {
      await store.saveSession(sessionId, { creds, keys: keysCache });
    },
  };
}

module.exports = { useStoreAuthState };
