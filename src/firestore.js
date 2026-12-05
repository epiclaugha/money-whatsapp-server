'use strict';

/**
 * Minimal Firestore REST client (v1 API, API-key auth).
 *
 * Uses only the API key — the project's Firestore rules are in test mode
 * (open read/write), so no OAuth token is needed. All values are stored
 * as JSON strings inside a single string field per document, which keeps
 * the wire format trivial and avoids Firestore field-type mapping for
 * nested Baileys auth data (which contains Buffers).
 *
 * Docs: https://firebase.google.com/docs/firestore/use-rest-api
 */

const REQUEST_TIMEOUT_MS = 10000;

class FirestoreClient {
  constructor({ apiKey, projectId }) {
    if (!apiKey || !projectId) throw new Error('FirestoreClient needs apiKey and projectId');
    this.apiKey = apiKey;
    this.projectId = projectId;
    this.base = `https://firestore.googleapis.com/v1/projects/${projectId}/databases/(default)/documents`;
  }

  /**
   * One request with retries on transient network failures (the sandbox
   * egress is occasionally flaky). Retries are safe: every call used
   * here (GET / PATCH-upsert / DELETE) is idempotent.
   */
  async _req(method, path, body, attempt = 0) {
    const sep = path.includes('?') ? '&' : '?';
    const url = `${this.base}${path}${sep}key=${encodeURIComponent(this.apiKey)}`;
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), REQUEST_TIMEOUT_MS);
    try {
      const res = await fetch(url, {
        method,
        headers: { 'Content-Type': 'application/json' },
        body: body ? JSON.stringify(body) : undefined,
        signal: ctrl.signal,
      });
      const text = await res.text();
      if (res.status === 404) return null;
      if (!res.ok) {
        throw new Error(`Firestore ${method} ${path} failed: HTTP ${res.status} ${text.slice(0, 200)}`);
      }
      return text ? JSON.parse(text) : null;
    } catch (err) {
      const isNetworkError =
        err && (err.name === 'TypeError' || /fetch failed|aborted|ECONNRESET|ETIMEDOUT/i.test(err.message || ''));
      if (isNetworkError && attempt < 2) {
        await new Promise((r) => setTimeout(r, 500 * (attempt + 1)));
        return this._req(method, path, body, attempt + 1);
      }
      throw err;
    } finally {
      clearTimeout(timer);
    }
  }

  /** GET a document. Returns the document object or null when missing. */
  async getDoc(collection, docId) {
    return this._req('GET', `/${encodeURIComponent(collection)}/${encodeURIComponent(docId)}`);
  }

  /** Create or replace a document (PATCH upserts). `fields` is the Firestore wire-format fields object. */
  async setDoc(collection, docId, fields) {
    return this._req('PATCH', `/${encodeURIComponent(collection)}/${encodeURIComponent(docId)}`, { fields });
  }

  /** Delete a document. Missing documents are ignored. */
  async deleteDoc(collection, docId) {
    try {
      await this._req('DELETE', `/${encodeURIComponent(collection)}/${encodeURIComponent(docId)}`);
    } catch (err) {
      if (!/HTTP 404/.test(err.message)) throw err;
    }
  }

  /** List documents in a collection (first page only). Returns an array of document objects. */
  async listDocs(collection, pageSize = 100) {
    const res = await this._req('GET', `/${encodeURIComponent(collection)}?pageSize=${pageSize}`);
    return (res && res.documents) || [];
  }

  /** Cheap reachability check: list one document from a collection. */
  async probe() {
    await this.listDocs('money_whatsapp_sessions', 1);
    return true;
  }
}

/** Firestore wire-format helper: a plain string field. */
function str(value) {
  return { stringValue: String(value) };
}

module.exports = { FirestoreClient, str };
