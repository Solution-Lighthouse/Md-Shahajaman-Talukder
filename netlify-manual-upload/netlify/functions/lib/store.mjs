/*
 * Storage adapter.
 *
 * Priority:
 *   1. Postgres (DATABASE_URL)  -> kv_store/blob_store tables from database/schema.sql
 *   2. Netlify Blobs            -> zero setup on Netlify
 *   3. Local JSON files         -> `node dev-server.mjs` / scripts/local-api.mjs
 *
 * Everything is stored as JSON documents. A "blob" is a JSON document with a
 * base64 field, which keeps the three adapters behaviourally identical.
 */

import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { BackendConfigError, isProduction, isProtectedSnapshotKey } from './util.mjs';

let cached = null;
let blobsModule = null;
let lastStorageError = '';
let lastEventHasBlobs = false;

export function storeDiagnostics() {
  return {
    mode: cached?.mode || null,
    lastError: lastStorageError,
    blobsContext: lastEventHasBlobs,
  };
}

/* Netlify Functions in Lambda compatibility mode do not auto-configure the
 * Blobs environment. connectLambda(event) must run before getStore(), and it
 * must run on every warm invocation because the event changes per request. */
export async function connectStore(event) {
  if (!event) return;
  lastEventHasBlobs = Boolean(event.blobs);
  // In Lambda compatibility mode Netlify injects `event.blobs`; use it even if
  // the usual Netlify environment flags are absent.
  if (!event.blobs &&
      !(process.env.NETLIFY || process.env.NETLIFY_BLOBS || process.env.AWS_LAMBDA_FUNCTION_NAME)) return;
  try {
    if (!blobsModule) blobsModule = await import('@netlify/blobs');
    const connectLambda = blobsModule.connectLambda || blobsModule.default?.connectLambda;
    if (typeof connectLambda === 'function') connectLambda(event);
  } catch (error) {
    lastStorageError = `Blobs context: ${error.message}`;
  }
}

function hashKey(key) {
  return crypto.createHash('sha256').update(String(key)).digest('hex');
}

// Creating a client is not enough: Netlify Blobs (and some Postgres proxies)
// can fail only on the first real operation. Probe before caching the adapter
// so a broken backend falls through to the next one instead of crashing every
// request with an opaque 502.
async function probeAdapter(adapter, mode, onError) {
  try {
    await adapter.get('__probe__' + crypto.randomBytes(6).toString('hex'));
    return adapter;
  } catch (error) {
    if (onError) onError(error);
    console.warn(`[store] ${mode} probe failed:`, error.message);
    return null;
  }
}

async function withStore(label, operation) {
  try {
    return await operation();
  } catch (error) {
    if (error instanceof BackendConfigError) throw error;
    throw new BackendConfigError(`Storage error (${label}): ${error.message}`);
  }
}

async function openAdapter() {
  if (cached) return cached;

  // ---------- Postgres ----------
  if (process.env.DATABASE_URL) {
    try {
      const pg = await import('pg');
      const Pool = pg.Pool || pg.default?.Pool;
      // Never disable certificate verification based on the hostname. If a
      // provider uses a private CA, supply it explicitly via DATABASE_CA.
      const ca = process.env.DATABASE_CA
        ? process.env.DATABASE_CA.replace(/\\n/g, '\n')
        : undefined;
      const pool = new Pool({
        connectionString: process.env.DATABASE_URL,
        ssl: ca ? { ca } : true,
        max: 3,
      });
      const adapter = {
        mode: 'postgres',
        async get(key) {
          const { rows } = await pool.query(
            'select value from kv_store where key=$1 and (expires_at is null or expires_at > now())',
            [key]
          );
          return rows.length ? rows[0].value : null;
        },
        async set(key, value, ttlSeconds = 0) {
          const expires = ttlSeconds > 0
            ? new Date(Date.now() + ttlSeconds * 1000).toISOString()
            : null;
          await pool.query(
            `insert into kv_store (key, value, expires_at, updated_at)
             values ($1, $2::jsonb, $3, now())
             on conflict (key) do update set value=excluded.value, expires_at=excluded.expires_at, updated_at=now()`,
            [key, JSON.stringify(value), expires]
          );
          return value;
        },
        async del(key) {
          await pool.query('delete from kv_store where key=$1', [key]);
        },
        async keys(prefix = '') {
          const { rows } = await pool.query(
            "select key from kv_store where ($1 = '' or left(key, length($1)) = $1) order by key",
            [prefix]
          );
          return rows.map((row) => row.key);
        },
      };
      const usable = await probeAdapter(adapter, 'postgres', (error) => {
        lastStorageError = `Postgres probe failed: ${error.message}`;
      });
      if (usable) {
        lastStorageError = '';
        cached = usable;
        return usable;
      }
      if (!lastStorageError.startsWith('Postgres probe failed:')) {
        lastStorageError = 'Postgres probe failed';
      }
    } catch (error) {
      lastStorageError = `Postgres: ${error.message}`;
      console.warn('[store] Postgres unavailable, trying next adapter:', error.message);
    }
  }

  // ---------- Netlify Blobs ----------
  if (process.env.NETLIFY || process.env.NETLIFY_BLOBS || process.env.AWS_LAMBDA_FUNCTION_NAME) {
    try {
      if (!blobsModule) blobsModule = await import('@netlify/blobs');
      const getStore = blobsModule.getStore || blobsModule.default?.getStore;
      if (typeof getStore !== 'function') throw new Error('@netlify/blobs has no getStore export');
      // Lambda-compatible `connectLambda()` provides edgeURL + token but no
      // uncachedEdgeURL. A store-level `consistency:'strong'` therefore throws
      // BlobsConsistencyError on every read. Site-wide default (eventual) reads
      // work; the signed stateless session cookie already covers short lags.
      const store = getStore({ name: 'shahajaman-site' });
      const adapter = {
        mode: 'blobs',
        async get(key) {
          const value = await store.get(key, { type: 'json' });
          return value ?? null;
        },
        async set(key, value, ttlSeconds = 0) {
          // Netlify Blobs has no server-side TTL. Keep a metadata expiry so
          // operators/tools can see it; access control is enforced by the
          // expiresAt field checked in blobGet().
          const options = ttlSeconds > 0
            ? { metadata: { expiration: Date.now() + ttlSeconds * 1000 } }
            : {};
          await store.setJSON(key, value, options);
          return value;
        },
        async del(key) {
          await store.delete(key);
        },
        async keys(prefix = '') {
          const result = await store.list(prefix ? { prefix } : {});
          return (result.blobs || []).map((entry) => entry.key);
        },
      };
      const usable = await probeAdapter(adapter, 'blobs', (error) => {
        lastStorageError = `Blobs probe failed: ${error.message}`;
      });
      if (usable) {
        lastStorageError = '';
        cached = usable;
        return usable;
      }
      if (!lastStorageError.startsWith('Blobs probe failed:')) {
        lastStorageError = 'Blobs probe failed';
      }
    } catch (error) {
      lastStorageError = `Blobs: ${error.message}`;
      console.warn('[store] Netlify Blobs unavailable, using local fallback:', error.message);
    }
  }

  // ---------- Local files ----------
  // Netlify's function bundle is often read-only. If Blobs is unavailable on a
  // manual Drop deploy, use a writable temp directory rather than crashing
  // with EROFS. This fallback is ephemeral: configure Netlify Blobs or
  // DATABASE_URL for durable production storage.
  const defaultRoot = isProduction()
    ? path.join(os.tmpdir(), 'shahajaman-site-data')
    : path.join(process.cwd(), '.data');
  const root = path.resolve(process.env.LOCAL_DATA_DIR || process.env.DATA_DIR || defaultRoot);
  const kvDir = path.join(root, 'kv');
  try {
    await fs.mkdir(kvDir, { recursive: true });
  } catch (error) {
    throw new BackendConfigError(
      'No writable storage is available. Enable Netlify Blobs or set DATABASE_URL. ' + error.message
    );
  }
  const localAdapter = {
    mode: 'local',
    async get(key) {
      try {
        const raw = await fs.readFile(path.join(kvDir, hashKey(key) + '.json'), 'utf8');
        const doc = JSON.parse(raw);
        if (doc.expiresAt && Date.parse(doc.expiresAt) < Date.now()) {
          await this.del(key);
          return null;
        }
        return doc.value;
      } catch (error) {
        if (error.code === 'ENOENT') return null;
        // A corrupt file from an older interrupted write is treated as a miss.
        if (error instanceof SyntaxError) {
          await this.del(key);
          return null;
        }
        throw error;
      }
    },
    async set(key, value, ttlSeconds = 0) {
      const doc = {
        key,
        value,
        expiresAt: ttlSeconds > 0 ? new Date(Date.now() + ttlSeconds * 1000).toISOString() : null,
      };
      // Write to a unique temp file then rename: parallel requests can never
      // leave a half-written JSON document behind. Windows can briefly reject
      // the rename while another request replaces the same file, so retry.
      const target = path.join(kvDir, hashKey(key) + '.json');
      const temp = target + '.' + process.pid + '.' + crypto.randomBytes(6).toString('hex') + '.tmp';
      const data = JSON.stringify(doc);
      await fs.writeFile(temp, data, 'utf8');
      let written = false;
      for (let attempt = 0; attempt < 25 && !written; attempt += 1) {
        try {
          await fs.rename(temp, target);
          written = true;
        } catch (error) {
          if (!['EPERM', 'EBUSY', 'EACCES'].includes(error.code) || attempt === 24) {
            await fs.unlink(temp).catch(() => {});
            throw error;
          }
          await new Promise((resolve) => setTimeout(resolve, 20 * Math.min(attempt + 1, 5)));
        }
      }
      return value;
    },
    async del(key) {
      await fs.unlink(path.join(kvDir, hashKey(key) + '.json')).catch(() => {});
    },
    async keys(prefix = '') {
      const names = await fs.readdir(kvDir);
      const found = [];
      for (const name of names) {
        if (!name.endsWith('.json')) continue;
        try {
          const doc = JSON.parse(await fs.readFile(path.join(kvDir, name), 'utf8'));
          if (!prefix || String(doc.key).startsWith(prefix)) found.push(doc.key);
        } catch (_) { /* ignore corrupted temp files */ }
      }
      return found.sort();
    },
  };
  const usable = await probeAdapter(localAdapter, 'local');
  if (!usable) {
    throw new BackendConfigError('Local storage is not writable. Enable Netlify Blobs or set DATABASE_URL.');
  }
  cached = usable;
  return usable;
}

export async function storeMode() {
  return (await openAdapter()).mode;
}

export async function kvGet(key, fallback = null) {
  const value = await withStore('read', async () => (await openAdapter()).get(key));
  return value === null || value === undefined ? fallback : value;
}

export async function kvSet(key, value, ttlSeconds = 0) {
  return withStore('write', async () => (await openAdapter()).set(key, value, ttlSeconds));
}

export async function kvDel(key) {
  return withStore('delete', async () => (await openAdapter()).del(key));
}

export async function kvKeys(prefix = '') {
  return withStore('list', async () => (await openAdapter()).keys(prefix));
}

export async function kvList(prefix = '') {
  const keys = await kvKeys(prefix);
  const out = [];
  for (const key of keys) {
    const value = await kvGet(key);
    if (value !== null) out.push({ key, value });
  }
  return out;
}

function safeBlobPath(filePath) {
  const clean = String(filePath || '').replace(/\\/g, '/').replace(/^\/+/, '');
  if (!clean || clean.includes('..') || clean.includes(':') || clean.startsWith('.git/')) {
    throw new Error('Invalid storage path');
  }
  return clean;
}

export async function blobPut(filePath, buffer, mime = 'application/octet-stream', meta = {}, ttlSeconds = 0) {
  const safe = safeBlobPath(filePath);
  const bytes = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer);
  await kvSet('blob:' + safe, {
    base64: bytes.toString('base64'),
    mime,
    sha256: crypto.createHash('sha256').update(bytes).digest('hex'),
    size: bytes.length,
    expiresAt: ttlSeconds > 0 ? new Date(Date.now() + ttlSeconds * 1000).toISOString() : null,
    ...meta,
  }, ttlSeconds);
  return {
    path: safe,
    mime,
    sizeBytes: bytes.length,
    sha256: crypto.createHash('sha256').update(bytes).digest('hex'),
  };
}

export async function blobGet(filePath) {
  const safe = safeBlobPath(filePath);
  const doc = await kvGet('blob:' + safe);
  if (!doc || typeof doc.base64 !== 'string') return null;
  if (doc.expiresAt && Date.parse(doc.expiresAt) <= Date.now()) {
    await kvDel('blob:' + safe);
    return null;
  }
  return { ...doc, data: Buffer.from(doc.base64, 'base64') };
}

export async function blobDel(filePath) {
  return kvDel('blob:' + safeBlobPath(filePath));
}

export async function blobList(prefix = '') {
  const keys = await kvKeys('blob:' + prefix.replace(/^\/+/, ''));
  return keys.map((key) => key.slice(5));
}

export async function fullSnapshot() {
  const items = await kvList('');
  // A backup must never contain older backups: that made each new backup
  // exponentially larger and left orphaned ZIPs behind when the list was cut.
  return items.filter((item) =>
    // Auth config, sessions, throttles and diary unlock state are never part
    // of a portable backup. They stay in place across a restore.
    !isProtectedSnapshotKey(item.key) &&
    !item.key.startsWith('tmp:') &&
    !item.key.startsWith('blob:tmp/') &&
    item.key !== 'collection:backups' &&
    !item.key.startsWith('blob:backups/'));
}

export async function restoreSnapshot(items) {
  const before = await fullSnapshot();
  const targetKeys = new Set(items.map((item) => item.key));
  for (const item of before) {
    if (!targetKeys.has(item.key)) await kvDel(item.key);
  }
  for (const item of items) await kvSet(item.key, item.value);
  return before;
}
