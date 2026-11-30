/*
 * Secure admin + public API for the personal site.
 *
 * One Netlify Function handles every route. It works with Postgres when
 * DATABASE_URL is set, Netlify Blobs on Netlify with zero setup, and local
 * JSON files when running `node dev-server.mjs`.
 *
 * Never returns passwords, password hashes, session tokens or private diary
 * plaintext to unauthorised callers.
 */

import crypto from 'node:crypto';
import zlib from 'node:zlib';
import {
  BackendConfigError,
  COLLECTIONS,
  MAX_CHUNK_BYTES,
  MAX_UPLOAD_BYTES,
  SESSION_COOKIE,
  SESSION_TTL,
  adminConfigIssue,
  adminEnvConfig,
  adminSetupHint,
  bcryptHashLooksValid,
  binary,
  cleanText,
  clearCookieHeader,
  clientIp,
  cookieHeader,
  decryptText,
  emailValid,
  encryptText,
  fail,
  getBcrypt,
  inputError,
  getJsZip,
  isProtectedSnapshotKey,
  isSafeMediaPath,
  json,
  makeExcerpt,
  mediaUrl,
  nowIso,
  ok,
  parseBody,
  parseCookies,
  queryOf,
  routeOf,
  safeEqual,
  safeUrl,
  sessionSecret,
  signSessionToken,
  sha256,
  verifySessionToken,
  slugify,
  token,
  uid,
} from './lib/util.mjs';
import {
  blobDel,
  blobGet,
  blobPut,
  connectStore,
  fullSnapshot,
  kvGet,
  kvSet,
  restoreSnapshot,
  storeMode,
} from './lib/store.mjs';
import { ensureSeed } from './lib/seed.mjs';

// A throwaway bcrypt hash used only to equalise login timing for unknown
// users. Its plaintext is random and discarded; it is never an admin password.
const TIMING_HASH = '$2a$12$nKnB23nYNLiEwAi71aYNYucwmeTm4GQ5PljxOqfoOMtJbYM9U2SPi';

// Only these MIME types are ever served inline. Everything else is forced to
// a download so an uploaded HTML/SVG file cannot execute on the site origin.
const INLINE_MIME = new Set([
  'image/png', 'image/jpeg', 'image/webp', 'image/gif', 'image/avif',
  'image/x-icon', 'image/vnd.microsoft.icon',
  'audio/mpeg', 'audio/wav', 'audio/wave', 'audio/ogg', 'audio/mp4',
  'audio/aac', 'audio/webm', 'audio/flac', 'audio/opus',
  'video/mp4', 'video/webm', 'video/ogg', 'video/quicktime',
]);
const UPLOAD_MIME_BY_EXT = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.webp': 'image/webp', '.gif': 'image/gif', '.avif': 'image/avif',
  '.ico': 'image/x-icon',
  '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.ogg': 'audio/ogg',
  '.m4a': 'audio/mp4', '.aac': 'audio/aac', '.flac': 'audio/flac',
  '.opus': 'audio/opus',
  '.mp4': 'video/mp4', '.m4v': 'video/mp4', '.webm': 'video/webm',
  '.ogv': 'video/ogg', '.mov': 'video/quicktime',
};
// Client chunks are at most MAX_CHUNK_BYTES. One extra chunk is allowed for
// rounding, then the server rejects anything that could exceed 240 MB.
const MAX_UPLOAD_CHUNKS = Math.ceil(MAX_UPLOAD_BYTES / MAX_CHUNK_BYTES) + 1;

// PUBLIC_METHODS is the single allowlist. Every route not listed here requires
// an authenticated session and a valid CSRF token for mutations.
const PUBLIC_METHODS = {
  'auth/login': 'POST',
  'auth/session': 'GET',
  'site/public': 'GET',
  'blog/public': 'GET',
  'diary/public-list': 'GET',
  'diary/public-open': 'GET',
  'timed-reveal/public': 'GET',
  'diary/unlock': 'POST',
  'diary/unlock-all': 'POST',
  'diary/request-access': 'POST',
  'contact/submit': 'POST',
  'analytics/track': 'POST',
  'media/serve': 'GET',
  'media-posts/public': 'GET',
};

/* ------------------------------------------------------------------ */
/* Collection helpers                                                  */
/* ------------------------------------------------------------------ */

async function collection(key, fallback = []) {
  const value = await kvGet(key);
  return value === null || value === undefined ? fallback : value;
}

async function saveCollection(key, value) {
  await kvSet(key, value);
  return value;
}

// Serialise read-modify-write updates per collection. Netlify Blobs is
// eventually consistent across separate function instances, but this keeps a
// single warm instance (and the local preview server) from losing updates
// when two admin actions overlap.
const collectionLocks = new Map();
async function mutateCollection(key, mutator, fallback = []) {
  const previous = collectionLocks.get(key) || Promise.resolve();
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const queued = previous.then(() => gate);
  collectionLocks.set(key, queued);
  await previous;
  try {
    const current = await collection(key, fallback);
    const next = await mutator(current);
    if (next !== undefined) await saveCollection(key, next);
    return next;
  } finally {
    release();
    if (collectionLocks.get(key) === queued) collectionLocks.delete(key);
  }
}

/* ------------------------------------------------------------------ */
/* Media helpers                                                       */
/* ------------------------------------------------------------------ */

function parseRangeHeader(header, size) {
  const match = /^bytes=(\d*)-(\d*)$/.exec(String(header || '').trim());
  if (!match || (!match[1] && !match[2])) return { invalid: true };
  let start;
  let end;
  if (!match[1]) {
    const suffix = Number(match[2]);
    if (!Number.isInteger(suffix) || suffix < 1) return { invalid: true };
    start = Math.max(0, size - suffix);
    end = size - 1;
  } else {
    start = Number(match[1]);
    end = match[2] ? Number(match[2]) : size - 1;
  }
  if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || start >= size) {
    return { invalid: true };
  }
  if (end < start) return { invalid: true };
  return { start, end: Math.min(end, size - 1) };
}

async function clearUploadChunks(uploadId, total) {
  for (let i = 0; i < total; i += 1) {
    await blobDel(`tmp/uploads/${uploadId}/${i}`).catch(() => null);
  }
}

async function serveMediaAsset(event, asset) {
  const stored = await blobGet(asset.path);
  if (!stored) return fail('Media not found', 404);
  const mime = String(asset.mime || stored.mime || 'application/octet-stream').toLowerCase();
  const inline = INLINE_MIME.has(mime);
  const headers = {
    'Content-Disposition': inline ? 'inline' : 'attachment',
    'Accept-Ranges': 'bytes',
  };
  const rangeHeader = event.headers?.range || event.headers?.Range;
  if (!rangeHeader) return binary(200, stored.data, mime, headers);
  const range = parseRangeHeader(rangeHeader, stored.data.length);
  if (range.invalid) {
    return fail('Requested range not satisfiable', 416, {}, { 'Content-Range': `bytes */${stored.data.length}` });
  }
  // Buffered function responses are capped at 6 MB. Serve at most one 3 MB
  // window at a time; the browser simply asks for the next window.
  const end = Math.min(range.end, range.start + MAX_CHUNK_BYTES - 1);
  const slice = stored.data.subarray(range.start, end + 1);
  return binary(206, slice, mime, {
    ...headers,
    'Content-Range': `bytes ${range.start}-${range.start + slice.length - 1}/${stored.data.length}`,
  });
}

async function serveChunkedMedia(event, asset) {
  const size = Math.max(0, Number(asset.sizeBytes) || 0);
  const count = Math.max(1, Number(asset.chunkCount) || 1);
  const chunkSize = Math.max(1, Math.min(MAX_CHUNK_BYTES, Number(asset.chunkSize) || MAX_CHUNK_BYTES));
  if (!size || !count) return fail('Media not found', 404);
  const mime = String(asset.mime || 'application/octet-stream').toLowerCase();
  const inline = INLINE_MIME.has(mime);
  const headers = {
    'Content-Disposition': inline ? 'inline' : 'attachment',
    'Accept-Ranges': 'bytes',
  };
  const rangeHeader = event.headers?.range || event.headers?.Range;
  const requested = rangeHeader
    ? parseRangeHeader(rangeHeader, size)
    : { start: 0, end: Math.min(size - 1, chunkSize - 1) };
  if (requested.invalid) return fail('Requested range not satisfiable', 416, {}, { 'Content-Range': `bytes */${size}` });
  const chunkIndex = Math.floor(requested.start / chunkSize);
  if (chunkIndex >= count) return fail('Requested range not satisfiable', 416, {}, { 'Content-Range': `bytes */${size}` });
  const chunkEnd = Math.min(size - 1, (chunkIndex + 1) * chunkSize - 1);
  const end = Math.min(requested.end, chunkEnd);
  const stored = await blobGet(`${asset.path}.part-${chunkIndex}`);
  if (!stored) return fail('Media chunk not found', 404);
  const offset = requested.start - chunkIndex * chunkSize;
  const slice = stored.data.subarray(offset, offset + (end - requested.start + 1));
  return binary(206, slice, mime, {
    ...headers,
    'Content-Range': `bytes ${requested.start}-${requested.start + slice.length - 1}/${size}`,
  });
}

async function getAuthConfig() {
  const stored = await collection(COLLECTIONS.auth, null);
  // A credential explicitly set in /control/ always wins, so redeploys cannot
  // silently revert an owner's password change. First-run and repaired stores
  // come from runtime environment variables, or the bundled bootstrap when the
  // owner has not configured them yet.
  const env = adminEnvConfig();
  // Explicit environment variables (or a /control/ change) outrank the
  // temporary bootstrap account once the owner configures it.
  if (stored && stored.username && bcryptHashLooksValid(stored.passwordHash) &&
      stored.source !== 'bootstrap') {
    return stored;
  }

  const issue = adminConfigIssue(env);
  if (issue) return { username: '', passwordHash: '', issue };

  const repaired = { ...env, source: env.source || 'environment', updatedAt: nowIso() };
  await mutateCollection(COLLECTIONS.auth, () => repaired, null);
  return repaired;
}

async function getSession(event) {
  const raw = parseCookies(event)[SESSION_COOKIE];
  if (!raw) return null;

  // Signed cookie first: it survives brief blob-store replication delays.
  // Only an explicit logout/credential change adds a hash to the revocation
  // list, so a stale session store can never log the owner out by itself.
  const signed = verifySessionToken(raw);
  if (signed) {
    const revoked = await collection(COLLECTIONS.revokedSessions, []);
    if (revoked.some((item) => item?.tokenHash === signed.tokenHash)) return null;
    return signed;
  }

  const hash = sha256(raw);
  const sessions = await collection(COLLECTIONS.sessions, []);
  const found = sessions.find((item) => item.tokenHash === hash);
  if (!found || !found.csrfToken) return null;
  const expiry = Date.parse(found.expiresAt || 0);
  if (!Number.isFinite(expiry) || expiry <= Date.now()) {
    await mutateCollection(COLLECTIONS.sessions, (items) =>
      items.filter((item) => item.tokenHash !== hash), []);
    return null;
  }
  // Throttle session writes: every API call used to rewrite the whole
  // sessions collection, which caused avoidable Windows file contention.
  const lastSeen = Date.parse(found.lastSeenAt || 0);
  if (!Number.isFinite(lastSeen) || Date.now() - lastSeen > 60_000) {
    const seenAt = nowIso();
    found.lastSeenAt = seenAt;
    await mutateCollection(COLLECTIONS.sessions, (items) => {
      const current = items.find((item) => item.tokenHash === hash);
      if (current) current.lastSeenAt = seenAt;
      return items;
    }, []);
  }
  return { ...found, tokenHash: hash };
}

async function requireCsrf(event, session) {
  const supplied =
    event.headers?.['x-csrf-token'] ||
    event.headers?.['X-CSRF-Token'] ||
    '';
  if (!session?.csrfToken || !supplied) return false;
  return safeEqual(supplied, session.csrfToken);
}

async function publicThrottle(event, scope, max = 5, windowMs = 15 * 60 * 1000) {
  const key = `public:${scope}|${clientIp(event)}`;
  const since = Date.now() - windowMs;
  let allowed = false;
  await mutateCollection(COLLECTIONS.attempts, (attempts) => {
    const own = attempts.filter((item) => item.key === key && Date.parse(item.createdAt) > since);
    if (own.length >= max) return attempts;
    own.push({ key, scope, success: false, createdAt: nowIso() });
    const others = attempts.filter((item) => item.key !== key).slice(-500);
    allowed = true;
    return others.concat(own);
  }, []);
  return allowed;
}

async function logActivity(session, action, entity, meta = {}, event = null) {
  const entry = {
    id: uid('act_'),
    admin: session?.username || 'system',
    action,
    entity,
    meta,
    ip: event ? clientIp(event) : '',
    createdAt: nowIso(),
  };
  await mutateCollection(COLLECTIONS.activity, (logs) => {
    logs.unshift(entry);
    return logs.slice(0, 250);
  }, []);
}

/* ------------------------------------------------------------------ */
/* Backup helpers                                                      */
/* ------------------------------------------------------------------ */

async function buildBackup(label = 'manual') {
  const JSZip = await getJsZip();
  const items = await fullSnapshot();
  const zip = new JSZip();
  const manifest = {
    version: '1.0',
    createdAt: nowIso(),
    label,
    counts: { records: items.length },
    files: [],
  };

  items.forEach((item) => {
    const name = sha256(item.key) + '.json';
    const record = { key: item.key, value: item.value };
    zip.file('data/' + name, JSON.stringify(record));
    manifest.files.push(name);
  });
  zip.file('manifest.json', JSON.stringify(manifest, null, 2));
  zip.file(
    'README.txt',
    'Full website backup\nVersion: 1.0\nRestore from the admin console → Backups → RESTORE WEBSITE BACKUP.\n'
  );

  const buffer = await zip.generateAsync({
    type: 'nodebuffer',
    compression: 'DEFLATE',
    compressionOptions: { level: 6 },
  });
  const checksum = sha256(buffer);
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const filename = 'full-backup-' + stamp + '.zip';
  const stored = await blobPut('backups/' + filename, buffer, 'application/zip');

  const doc = {
    id: uid('bak_'),
    filename,
    version: manifest.version,
    sizeBytes: stored.sizeBytes,
    sha256: checksum,
    storagePath: stored.path,
    createdAt: nowIso(),
    verifiedAt: null,
    records: items.length,
    label,
  };
  let expired = [];
  await mutateCollection(COLLECTIONS.backups, (backups) => {
    backups.unshift(doc);
    expired = backups.slice(50);
    return backups.slice(0, 50);
  }, []);
  for (const old of expired) {
    if (old.storagePath) await blobDel(old.storagePath).catch(() => null);
  }
  return { ...doc, url: backupUrl(doc.id) };
}

function backupUrl(id) {
  return `/.netlify/functions/api?route=${encodeURIComponent('backups/download')}&id=${encodeURIComponent(id)}`;
}

const MAX_RECORD_BYTES = 8 * 1024 * 1024;
const MAX_MANIFEST_BYTES = 2 * 1024 * 1024;
const MAX_TOTAL_BYTES = 80 * 1024 * 1024;

/* Inflate an entry ourselves with a hard output cap. JSZip's async() expands
   the whole stream before returning, so a ZIP that lies about its uncompressed
   size can exhaust memory before a post-hoc length check ever runs. */
async function readZipEntryText(entry, limit, label) {
  const meta = entry?._data;
  const claimed = Number(meta?.uncompressedSize);
  if (!Number.isFinite(claimed) || claimed <= 0 || claimed > limit) {
    throw inputError('Oversized ' + label + ' in backup');
  }
  let compressed;
  try {
    compressed = await meta.compressedContent;
  } catch (_) {
    throw inputError('Corrupted ' + label + ' in backup');
  }
  const raw = Buffer.isBuffer(compressed) ? compressed : Buffer.from(compressed || []);
  const magic = String(meta?.compression?.magic || '');
  const deflated = magic.charCodeAt(0) === 8 && magic.charCodeAt(1) === 0;
  let out;
  try {
    out = deflated ? zlib.inflateRawSync(raw, { maxOutputLength: limit + 1 }) : raw;
  } catch (_) {
    throw inputError('Corrupted ' + label + ' in backup');
  }
  if (out.length > limit) throw inputError('Oversized ' + label + ' in backup');
  return out.toString('utf8');
}

async function parseBackup(dataBase64) {
  const JSZip = await getJsZip();
  // Check the encoded size before decoding so an oversized body is never fully
  // materialised just to be rejected a moment later.
  const clean = String(dataBase64 || '').replace(/^data:[^;]+;base64,/, '');
  if (clean.length > Math.ceil(MAX_TOTAL_BYTES * 4 / 3) + 8) {
    throw inputError('Backup file is too large (80 MB limit)');
  }
  let buffer;
  try {
    buffer = Buffer.from(clean, 'base64');
  } catch (_) {
    throw inputError('Backup file is not valid base64 data');
  }
  if (!buffer.length) throw inputError('Backup file is empty');
  if (buffer.length > MAX_TOTAL_BYTES) throw inputError('Backup file is too large (80 MB limit)');

  let zip;
  try {
    zip = await JSZip.loadAsync(buffer);
  } catch (_) {
    throw inputError('Backup is not a valid ZIP archive');
  }

  const manifestFile = zip.file('manifest.json');
  if (!manifestFile) throw inputError('Backup is missing manifest.json');
  let manifest;
  try {
    manifest = JSON.parse(await readZipEntryText(manifestFile, MAX_MANIFEST_BYTES, 'manifest'));
  } catch (error) {
    if (error && error.status === 400) throw error;
    throw inputError('Backup manifest is corrupted');
  }
  if (!['1.0'].includes(String(manifest.version))) {
    throw inputError('Unsupported backup version: ' + String(manifest.version));
  }

  const names = Object.keys(zip.files).filter(
    (name) => /^data\/[a-f0-9]{64}\.json$/.test(name) && !zip.files[name].dir
  );
  if (!names.length) throw inputError('Backup contains no records');
  if (names.length > 5000) throw inputError('Backup contains too many records');

  const manifestFiles = Array.isArray(manifest.files) ? new Set(manifest.files.map(String)) : null;
  let expandedBytes = 0;

  const items = [];
  for (const name of names) {
    const entry = zip.files[name];
    const claimedSize = Number(entry?._data?.uncompressedSize);
    if (!Number.isFinite(claimedSize) || claimedSize <= 0 || claimedSize > MAX_RECORD_BYTES) {
      throw inputError('Oversized record in backup: ' + name);
    }
    expandedBytes += claimedSize;
    if (expandedBytes > MAX_TOTAL_BYTES) throw inputError('Backup expands beyond the safe size limit');
    if (manifestFiles && !manifestFiles.has(name.slice(5))) {
      throw inputError('Backup record is not listed in the manifest: ' + name);
    }

    const text = await readZipEntryText(entry, MAX_RECORD_BYTES, 'record');
    let record;
    try {
      record = JSON.parse(text);
    } catch (_) {
      throw inputError('Corrupted record: ' + name);
    }
    if (
      !record ||
      typeof record.key !== 'string' ||
      !record.key ||
      record.key.length > 500 ||
      record.key.includes('..') ||
      isProtectedSnapshotKey(record.key) ||
      !Object.prototype.hasOwnProperty.call(record, 'value')
    ) {
      throw inputError('Unsafe record in backup: ' + name);
    }
    if (name !== 'data/' + sha256(record.key) + '.json') {
      throw inputError('Backup record name does not match its key: ' + name);
    }
    items.push({ key: record.key, value: record.value });
  }

  return {
    manifest,
    items,
    counts: {
      records: items.length,
      blogPosts: countOf(items, COLLECTIONS.blog),
      diaryPosts: countOf(items, COLLECTIONS.diary),
      mediaFiles: items.filter((item) => item.key.startsWith('blob:uploads/')).length,
      backups: countOf(items, COLLECTIONS.backups),
    },
  };
}

function countOf(items, key) {
  const found = items.find((item) => item.key === key);
  return Array.isArray(found?.value) ? found.value.length : 0;
}

async function findBackup(id) {
  const backups = await collection(COLLECTIONS.backups, []);
  return { backups, backup: backups.find((item) => item.id === id) || null };
}

async function backupData(backup) {
  const stored = await blobGet(backup.storagePath);
  if (!stored) throw new Error('Backup archive is missing from storage');
  return Buffer.from(stored.base64, 'base64');
}

/* ------------------------------------------------------------------ */
/* Public handlers                                                     */
/* ------------------------------------------------------------------ */

async function issueSession(event, username) {
  const rawToken = token();
  const session = {
    id: uid('ses_'),
    tokenHash: sha256(rawToken),
    csrfToken: token(24),
    username,
    ip: clientIp(event),
    userAgent: cleanText(event.headers?.['user-agent'], 300),
    createdAt: nowIso(),
    lastSeenAt: nowIso(),
    expiresAt: new Date(Date.now() + SESSION_TTL * 1000).toISOString(),
  };
  await mutateCollection(COLLECTIONS.sessions, (sessions) => {
    sessions.push(session);
    return sessions.slice(-500);
  }, []);
  const cookieValue = signSessionToken(session, await getAuthConfig());
  return { rawToken, cookieValue, session };
}

async function handleLogin(event, body) {
  const bcrypt = await getBcrypt();
  const username = cleanText(body.username, 64);
  const password = cleanText(body.password, 200);
  const ip = clientIp(event);
  // Throttle per account *and* source IP so anonymous callers cannot lock the
  // owner out; local preview has one shared IP, so this still rate-limits.
  const key = `login:${username.toLowerCase() || 'unknown'}|${ip}`;
  const attempts = await collection(COLLECTIONS.attempts, []);
  const since = Date.now() - 15 * 60 * 1000;
  const recent = attempts.filter((item) => item.key === key && Date.parse(item.createdAt) > since && !item.success);
  if (recent.length >= 5) return fail('Too many failed attempts. Try again in 15 minutes.', 429);

  const config = await getAuthConfig();
  if (!config.username || !config.passwordHash) {
    const reason = config.issue ? config.issue + '. ' : '';
    return fail('Admin credentials are not configured. ' + reason + adminSetupHint(), 503);
  }
  if (!bcryptHashLooksValid(config.passwordHash)) {
    return fail('ADMIN_PASSWORD_HASH is not a valid bcrypt hash. ' + adminSetupHint(), 503);
  }
  const matches = safeEqual(username, config.username) && password && bcrypt.compareSync(password, config.passwordHash);
  if (!matches) {
    // Equalise timing for unknown users.
    try { bcrypt.compareSync(password || 'x', TIMING_HASH); } catch (_) { /* no-op */ }
    await mutateCollection(COLLECTIONS.attempts, (items) => {
      const fresh = items.filter((item) => item.key === key && Date.parse(item.createdAt) > since && !item.success);
      if (fresh.length >= 5) return items;
      fresh.push({ key, username, ip, success: false, createdAt: nowIso() });
      return items.filter((item) => item.key !== key).slice(-500).concat(fresh);
    }, []);
    return fail('Invalid username or password', 401);
  }

  const { cookieValue, session } = await issueSession(event, username);
  await logActivity(session, 'login', 'admin', {}, event);

  return ok(
    { csrfToken: session.csrfToken, username, expiresAt: session.expiresAt },
    { 'Set-Cookie': cookieHeader(cookieValue, SESSION_TTL, event) }
  );
}

async function handleSession(event) {
  const session = await getSession(event);
  if (!session) return ok({ authenticated: false });
  return ok({
    authenticated: true,
    username: session.username,
    csrfToken: session.csrfToken,
    expiresAt: session.expiresAt,
  });
}

function sanitizeSettings(settings) {
  // Public output is an allowlist: a restored backup or legacy file cannot
  // leak an unknown secret key through the public site settings endpoint.
  return normalizeSettingsPatch(settings);
}

// Admin-editable settings are validated server-side. The public site escapes
// everything it renders, but length/type limits still prevent bloated stores.
const SETTING_LIMITS = {
  name: 120, tagline: 300, profession: 160, education: 160, address: 200,
  email: 200, phone: 80, infoTitle: 80, infoLabelName: 80,
  infoLabelProfession: 80, infoLabelEducation: 80, infoLabelAddress: 80,
  infoLabelEmail: 80, infoLabelPhone: 80, skillsTitle: 80, aboutBio: 5000,
  servicesTitle: 80,
  loaderName: 120, loaderWelcome: 160, loaderLoading: 80,
  siteTitle: 160, description: 500, keywords: 500, footerText: 500,
  profileImage: 1000, brandLogo: 1000, favicon: 1000, music: 1000,
  facebook: 500, twitter: 500, pinterest: 500, linkedin: 500,
  instagram: 500, whatsapp: 500, tiktok: 500, theme: 20, language: 10,
};
const SETTING_URLS = new Set([
  'profileImage', 'brandLogo', 'favicon', 'music',
  'facebook', 'twitter', 'pinterest', 'linkedin', 'instagram', 'whatsapp', 'tiktok',
]);
const SECRET_SETTING_KEYS = new Set(['password', 'passwordHash', 'diaryPassword', 'session', 'csrfToken']);

// Dynamic Skills / Information lists. Only these translation keys are allowed
// through the API, so a restored backup cannot inject arbitrary attributes.
const INFO_ITEM_KEYS = new Set(['name', 'profession', 'education', 'address', 'email', 'phone']);
const INFO_LABEL_I18N = new Set(['lblName', 'lblProfession', 'lblEducation', 'lblAddress', 'lblEmail', 'lblPhone']);
const INFO_VALUE_I18N = new Set(['valProfession', 'valEducation', 'valAddress']);

function clampSettingPercent(value, fallback = 0) {
  if (value === undefined || value === null || value === '' || typeof value === 'boolean') return fallback;
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.min(100, Math.max(0, Math.round(number)));
}

function normalizeSettingsPatch(patch) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) return {};
  const output = {};
  for (const [key, value] of Object.entries(patch)) {
    if (SECRET_SETTING_KEYS.has(key)) continue;
    const known =
      key === 'skills' || key === 'services' || key === 'infoRows' || key === 'infoItems' ||
      key === 'musicEnabled' || key === 'musicVolume' ||
      Object.hasOwn(SETTING_LIMITS, key);
    if (!known) continue;
    if (key === 'skills') {
      output.skills = Array.isArray(value) ? value.slice(0, 30).map((skill) => {
        const level = clampSettingPercent(skill?.level);
        return {
          label: cleanText(skill?.label, 80),
          level,
          // `level` is the number visitors read; `value` is the bar width.
          // Legacy rows without `value` keep the old linked behaviour.
          value: clampSettingPercent(skill?.value, level),
        };
      }).filter((skill) => skill.label) : [];
      continue;
    }
    if (key === 'services') {
      output.services = Array.isArray(value) ? value.slice(0, 30).map((row) => ({
        title: cleanText(row?.title, 120),
        text: cleanText(row?.text, 500),
        url: safeUrl(row?.url),
      })).filter((service) => service.title || service.text) : [];
      continue;
    }
    if (key === 'infoRows') {
      output.infoRows = Array.isArray(value) ? value.slice(0, 30).map((row) => ({
        label: cleanText(row?.label, 80),
        value: cleanText(row?.value, 300),
        url: safeUrl(row?.url),
      })).filter((row) => row.label || row.value) : [];
      continue;
    }
    if (key === 'infoItems') {
      // One ordered list owns the whole Information card, including the six
      // original fields. Admin-only translation hints stay allowlisted.
      output.infoItems = Array.isArray(value) ? value.slice(0, 30).map((row) => ({
        key: INFO_ITEM_KEYS.has(row?.key) ? row.key : '',
        i18nKey: INFO_LABEL_I18N.has(row?.i18nKey) ? row.i18nKey : '',
        i18nValueKey: INFO_VALUE_I18N.has(row?.i18nValueKey) ? row.i18nValueKey : '',
        label: cleanText(row?.label, 80),
        value: cleanText(row?.value, 300),
        url: safeUrl(row?.url),
      })).filter((row) => row.key || row.label || row.value) : [];
      continue;
    }
    if (typeof value === 'object') continue;
    if (key === 'musicEnabled') {
      output.musicEnabled = value === true || value === 'true';
      continue;
    }
    if (key === 'musicVolume') {
      const volume = Number(value);
      output.musicVolume = Number.isFinite(volume) ? Math.min(100, Math.max(0, volume)) : 55;
      continue;
    }
    const limit = Object.hasOwn(SETTING_LIMITS, key) ? SETTING_LIMITS[key] : 1000;
    let clean = cleanText(value, limit);
    if (SETTING_URLS.has(key)) clean = safeUrl(clean);
    if (key === 'theme') clean = 'dark';
    if (key === 'language') clean = clean === 'bn' ? 'bn' : 'en';
    output[key] = clean;
  }
  return output;
}

// Legacy/restored settings can still contain secret-looking keys. Keep them
// out of both admin responses and future writes.
function sanitizeAdminSettings(settings) {
  const output = { ...(settings && typeof settings === 'object' ? settings : {}) };
  Object.keys(output).forEach((key) => {
    if (SECRET_SETTING_KEYS.has(key) || /password|secret|token|private[_-]?key|api[_-]?key/i.test(key)) {
      delete output[key];
    }
  });
  return output;
}

/* A diary owner can decide how long an unlocked password stays valid.
   0 means "never expires"; positive values are minutes (up to one year). */
function normalizeDiaryTtl(value, fallback = 0) {
  if (value === undefined || value === null || value === '' || typeof value === 'boolean') return fallback;
  const minutes = Number(value);
  if (!Number.isFinite(minutes)) return fallback;
  if (minutes <= 0) return 0;
  return Math.min(525600, Math.max(1, Math.round(minutes)));
}

function diaryExpiryIso(ttlMinutes, setAt) {
  if (!ttlMinutes) return '';
  const base = Date.parse(setAt || nowIso()) || Date.now();
  return new Date(base + ttlMinutes * 60 * 1000).toISOString();
}

/* An owner can also type the exact moment the diary password dies. An explicit
   value always wins over the simpler "valid for N minutes" field. */
function normalizedMoment(value) {
  if (value === undefined || value === null || value === '') return '';
  const parsed = Date.parse(String(value));
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : '';
}

function diaryExpiresAtInput(body) {
  return cleanText(body?.expiresAt, 40);
}

/* The capsule's open state is enforced on the server so a changed device clock
   cannot open the private diary early. The owner's note text itself is public
   from the moment it is saved, as requested. */
function timedRevealIsOpen(record) {
  const moment = Date.parse(String(record?.revealAt || ''));
  return Number.isFinite(moment) && moment <= Date.now();
}

function timedRevealMeta(record) {
  if (!record || !record.revealAt) return null;
  const unlocked = timedRevealIsOpen(record);
  return {
    title: cleanText(record.title, 120),
    revealAt: record.revealAt,
    unlocked,
    // The owner wants the words visible while the timer is still running.
    // The capsule still controls when the private diary opens; this text is
    // deliberately public from the moment it is saved.
    body: decryptText(record),
    updatedAt: record.updatedAt || record.createdAt || '',
  };
}

function timedRevealAdminMeta(record) {
  const item = timedRevealMeta(record);
  return item ? { ...item, body: decryptText(record) } : null;
}

async function diaryAccessRecord() {
  const record = await collection(COLLECTIONS.diaryAccess, {});
  return record && typeof record === 'object' && !Array.isArray(record) ? record : {};
}

function diaryAccessMeta(record) {
  return {
    hasPassword: !!record?.passwordHash,
    passwordTtlMinutes: Number(record?.passwordTtlMinutes) || 0,
    passwordSetAt: record?.passwordSetAt || '',
    passwordExpiresAt: record?.passwordExpiresAt || '',
  };
}

async function publishedDiaryPosts() {
  return (await collection(COLLECTIONS.diary, []))
    .filter((item) => item.status === 'published' && item.accessMode !== 'disabled')
    .sort((a, b) => String(b.publishedAt || b.createdAt).localeCompare(String(a.publishedAt || a.createdAt)))
    .map((item) => ({
      id: item.id,
      slug: item.slug,
      title: item.title,
      excerpt: item.excerpt,
      date: item.publishedAt || item.createdAt,
      body: decryptText(item),
    }));
}

/* The owner sets one password for the entire diary. Entries are written
   without a password; once this is set it unlocks every published entry. */
async function handlePublicDiaryUnlock(body, event) {
  const bcrypt = await getBcrypt();
  const slug = cleanText(body.slug, 120);
  const password = cleanText(body.password, 200);
  const email = cleanText(body.email, 200).toLowerCase();
  const diary = await collection(COLLECTIONS.diary, []);
  const post = diary.find((item) => item.slug === slug || item.id === slug);
  if (!post || post.status !== 'published') return fail('Diary entry not found', 404);
  if (post.accessMode === 'disabled') return fail('This diary entry is currently disabled', 403);

  // Password and approval-code guesses must not get unlimited bcrypt attempts.
  const unlockKey = 'diary-unlock:' + (slug || 'unknown');
  if (!(await publicThrottle(event, unlockKey, 10)) ||
      !(await publicThrottle(event, 'diary-unlock-all', 40))) {
    return fail('Too many unlock attempts. Please try again later.', 429);
  }

  const access = await diaryAccessRecord();
  let granted = false;
  let passwordExpired = false;
  let passwordGrant = false;
  let globalGrant = false;
  let grantExpiresAt = '';

  if (password && access.passwordHash) {
    if (bcrypt.compareSync(password, access.passwordHash)) {
      const expiry = Date.parse(access.passwordExpiresAt || '');
      if (expiry && expiry <= Date.now()) passwordExpired = true;
      else {
        granted = true;
        globalGrant = true;
        grantExpiresAt = access.passwordExpiresAt || '';
      }
    }
  }

  // A per-entry password set before this change still works as a fallback.
  if (!granted && password && post.passwordHash) {
    if (bcrypt.compareSync(password, post.passwordHash)) {
      const expiry = Date.parse(post.passwordExpiresAt || '');
      if (expiry && expiry <= Date.now()) passwordExpired = true;
      else {
        granted = true;
        passwordGrant = true;
        grantExpiresAt = post.passwordExpiresAt || '';
      }
    }
  }
  if (!granted && (post.accessMode === 'approval' || post.accessMode === 'both') && email) {
    const visitors = await collection(COLLECTIONS.visitors, []);
    const code = cleanText(body.accessCode, 40).toUpperCase();
    granted = visitors.some((item) =>
      item.diaryId === post.id &&
      item.email === email &&
      !item.revokedAt &&
      // Legacy approvals without a code stay valid until revoked.
      (!item.accessCode || safeEqual(code, item.accessCode))
    );
  }
  if (!granted) {
    await logActivity(null, 'diary_unlock_failed', 'diary:' + post.id, { ip: clientIp(event), expired: passwordExpired }, event);
    return fail(
      passwordExpired ? 'This password has expired. Ask the owner for a new one.' : 'Invalid password or access has not been approved',
      passwordExpired ? 403 : 401
    );
  }

  const visible = diary
    .filter((item) => item.status === 'published' && item.accessMode !== 'disabled')
    .sort((a, b) => String(b.publishedAt || b.createdAt).localeCompare(String(a.publishedAt || a.createdAt)));
  const posts = (globalGrant ? visible : [post]).map((item) => ({
    id: item.id,
    slug: item.slug,
    title: item.title,
    excerpt: item.excerpt,
    date: item.publishedAt || item.createdAt,
    body: decryptText(item),
  }));

  await logActivity(null, 'diary_unlocked', 'diary:' + post.id,
    { grant: globalGrant ? 'diary' : passwordGrant ? 'password' : 'approval' }, event);
  return ok({
    grant: globalGrant ? 'diary' : passwordGrant ? 'password' : 'approval',
    expiresAt: grantExpiresAt,
    posts,
  });
}

/* The permanent password box on the visitor page signs in with the owner's
   shared diary password without first picking an entry. The expiry is checked
   here on the server, so a stale browser clock cannot keep it alive. */
async function handleGlobalDiaryUnlock(body, event) {
  const bcrypt = await getBcrypt();
  const password = cleanText(body.password, 200);
  if (!password) return fail('Enter the diary password', 400);
  if (!(await publicThrottle(event, 'diary-unlock-all', 40))) {
    return fail('Too many unlock attempts. Please try again later.', 429);
  }

  const access = await diaryAccessRecord();
  if (!access.passwordHash) return fail('No diary password is configured yet', 403);
  if (!bcrypt.compareSync(password, access.passwordHash)) {
    await logActivity(null, 'diary_unlock_failed', 'diary', { ip: clientIp(event) }, event);
    return fail('Invalid password or access has not been approved', 401);
  }

  const expiry = Date.parse(access.passwordExpiresAt || '');
  if (expiry && expiry <= Date.now()) {
    await logActivity(null, 'diary_unlock_failed', 'diary', { ip: clientIp(event), expired: true }, event);
    return fail('This password has expired. Ask the owner for a new one.', 403);
  }

  const posts = (await collection(COLLECTIONS.diary, []))
    .filter((item) => item.status === 'published' && item.accessMode !== 'disabled')
    .sort((a, b) => String(b.publishedAt || b.createdAt).localeCompare(String(a.publishedAt || a.createdAt)))
    .map((item) => ({
      id: item.id,
      slug: item.slug,
      title: item.title,
      excerpt: item.excerpt,
      date: item.publishedAt || item.createdAt,
      body: decryptText(item),
    }));

  await logActivity(null, 'diary_unlocked', 'diary', { grant: 'diary' }, event);
  return ok({ grant: 'diary', expiresAt: access.passwordExpiresAt || '', posts });
}

/* ------------------------------------------------------------------ */
/* Main handler                                                        */
/* ------------------------------------------------------------------ */

export const handler = async (event) => {
  try {
    // Must happen before any store access: v1 Functions need connectLambda
    // with the current event so getStore() can find its Blobs context.
    await connectStore(event);
    await ensureSeed();
    const route = routeOf(event);
    const method = (event.httpMethod || 'GET').toUpperCase();
    const body = method === 'POST' ? parseBody(event) : {};
    if (!route) return fail('Unknown route', 404);
    if (!['GET', 'POST'].includes(method)) return fail('Method not allowed', 405);
    if (PUBLIC_METHODS[route] && PUBLIC_METHODS[route] !== method) return fail('Method not allowed', 405);

    /* ---------- public routes ---------- */
    if (route === 'auth/login' && method === 'POST') return handleLogin(event, body);
    if (route === 'auth/session') return handleSession(event);

    if (route === 'site/public') {
      // Bundle the reveal state into the settings request the page already
      // makes. One round trip instead of a second fetch on every page load.
      const [settings, reveal] = await Promise.all([
        collection(COLLECTIONS.settings, {}),
        collection(COLLECTIONS.timedReveal, {}),
      ]);
      const revealMeta = timedRevealMeta(reveal);
      return ok({
        settings: sanitizeSettings(settings),
        timedReveal: revealMeta,
        diaryPublicOpen: !!revealMeta && revealMeta.unlocked === true,
      });
    }

    if (route === 'blog/public') {
      const posts = (await collection(COLLECTIONS.blog, []))
        .filter((post) => post.status === 'published')
        .sort((a, b) => String(b.publishedAt || b.createdAt).localeCompare(String(a.publishedAt || a.createdAt)))
        .map((post) => ({
          slug: post.slug,
          title: post.title,
          excerpt: post.excerpt || makeExcerpt(post.body),
          image: post.coverImage || '',
          date: post.publishedAt || post.createdAt,
          body: post.body || '',
        }));
      return ok({ posts });
    }

    if (route === 'media-posts/public') {
      const assets = await collection(COLLECTIONS.media, []);
      const posts = (await collection(COLLECTIONS.mediaPosts, []))
        .filter((post) => post.status !== 'hidden' && ['image', 'video'].includes(post.kind))
        .map((post) => {
          const asset = assets.find((item) => item.path === post.mediaPath);
          const url = safeUrl(post.url);
          // Private uploads have no public path and must never be exposed.
          if (asset && !asset.publicPath) return null;
          const fromLibrary = !!(asset && asset.publicPath && url === asset.publicPath);
          const external = /^https?:\/\//i.test(url) && !/[?&]route=media(?:%2f|\/)serve/i.test(url);
          if (!fromLibrary && !external) return null;
          return {
            id: post.id,
            title: cleanText(post.title, 200),
            url,
            kind: post.kind === 'video' ? 'video' : 'image',
            date: post.publishedAt || post.createdAt,
          };
        })
        .filter(Boolean)
        .sort((a, b) => String(b.date || '').localeCompare(String(a.date || '')))
        .slice(0, 100);
      return ok({ items: posts });
    }

    if (route === 'timed-reveal/public') {
      return ok({ item: timedRevealMeta(await collection(COLLECTIONS.timedReveal, {})) });
    }

    /* An ended TIME CAPSULE is a server-side override: every published diary
       entry becomes public. Removing the capsule puts the lock straight back. */
    if (route === 'diary/public-open') {
      const reveal = await collection(COLLECTIONS.timedReveal, {});
      if (!timedRevealIsOpen(reveal)) return ok({ open: false, posts: [] });
      return ok({ open: true, posts: await publishedDiaryPosts() });
    }

    if (route === 'diary/public-list') {
      const [accessRecord, revealRecord] = await Promise.all([
        diaryAccessRecord(),
        collection(COLLECTIONS.timedReveal, {}),
      ]);
      const access = diaryAccessMeta(accessRecord);
      const capsuleOpen = timedRevealIsOpen(revealRecord);
      const posts = (await collection(COLLECTIONS.diary, []))
        .filter((post) => post.status === 'published' && post.accessMode !== 'disabled')
        // Entries without any way to unlock them stay completely hidden.
        .filter((post) => capsuleOpen || access.hasPassword || post.passwordHash || ['approval', 'both'].includes(post.accessMode))
        .sort((a, b) => String(b.publishedAt || b.createdAt).localeCompare(String(a.publishedAt || a.createdAt)))
        .map((post) => ({
          slug: post.slug,
          title: post.title,
          excerpt: post.excerptIsExplicit ? post.excerpt : '',
          date: post.publishedAt || post.createdAt,
          accessMode: post.accessMode,
        }));
      return ok({ posts, ...access, publicOpen: capsuleOpen });
    }

    if (route === 'diary/unlock' && method === 'POST') return handlePublicDiaryUnlock(body, event);
    if (route === 'diary/unlock-all' && method === 'POST') return handleGlobalDiaryUnlock(body, event);

    if (route === 'diary/request-access' && method === 'POST') {
      if (!(await publicThrottle(event, 'diary-request', 5))) {
        return fail('Too many requests. Please try again later.', 429);
      }
      const slug = cleanText(body.slug, 120);
      const name = cleanText(body.name, 120);
      const email = cleanText(body.email, 200).toLowerCase();
      if (!name || !emailValid(email)) return fail('A valid name and email are required');
      const diary = await collection(COLLECTIONS.diary, []);
      const post = diary.find((item) => item.slug === slug && item.status === 'published');
      if (!post) return fail('Diary entry not found', 404);
      const request = {
        id: uid('req_'),
        diaryId: post.id,
        name,
        email,
        message: cleanText(body.message, 1000),
        status: 'pending',
        createdAt: nowIso(),
      };
      await mutateCollection(COLLECTIONS.requests, (requests) => {
        requests.unshift(request);
        return requests.slice(0, 5000);
      }, []);
      return ok({ message: 'Access request received' });
    }

    if (route === 'contact/submit' && method === 'POST') {
      if (!(await publicThrottle(event, 'contact', 5))) {
        return fail('Too many messages. Please try again later.', 429);
      }
      const name = cleanText(body.name, 120);
      const email = cleanText(body.email, 200);
      const message = cleanText(body.message, 5000);
      if (!name || !emailValid(email) || !message) return fail('Name, valid email and message are required');
      const contact = { id: uid('msg_'), name, email, message, status: 'new', createdAt: nowIso() };
      await mutateCollection(COLLECTIONS.contacts, (contacts) => {
        contacts.unshift(contact);
        return contacts.slice(0, 2000);
      }, []);
      return ok({ message: 'Message received' });
    }

    if (route === 'analytics/track' && method === 'POST') {
      if (!(await publicThrottle(event, 'analytics', 30, 60 * 1000))) {
        return fail('Too many tracking requests. Please try again later.', 429);
      }
      const day = nowIso().slice(0, 10);
      const visitorHash = sha256(
        clientIp(event) + '|' + cleanText(event.headers?.['user-agent'], 300) + '|' + day + '|' +
          sessionSecret()
      );
      const pageview = {
        visitorHash,
        day,
        path: cleanText(body.path, 200),
        referrer: cleanText(body.referrer, 300),
        createdAt: nowIso(),
      };
      let seen = false;
      await mutateCollection(COLLECTIONS.visitorEvents, (events) => {
        seen = events.some((item) => item.visitorHash === visitorHash && item.day === day);
        events.push(pageview);
        return events.slice(-3000);
      }, []);

      await mutateCollection(COLLECTIONS.visitorDaily, (daily) => {
        const index = daily.findIndex((item) => item.day === day);
        const row = index >= 0 ? daily[index] : { day, visitors: 0, pageviews: 0 };
        if (!seen) row.visitors += 1;
        row.pageviews += 1;
        if (index >= 0) daily[index] = row; else daily.push(row);
        return daily.slice(-365);
      }, []);
      return ok({ tracked: true });
    }

    if (route === 'media/serve') {
      const filePath = queryOf(event, 'path');
      if (!isSafeMediaPath(filePath)) return fail('Invalid media path', 400);
      const assets = await collection(COLLECTIONS.media, []);
      const asset = assets.find((item) => item.path === filePath);
      // Private uploads have no publicPath; the owner may still open them
      // from the admin console with a valid session.
      if (!asset || (!asset.publicPath && !(await getSession(event)))) return fail('Media not found', 404);
      if (asset.storage === 'chunks') return serveChunkedMedia(event, asset);
      return serveMediaAsset(event, asset);
    }

    /* ---------- authenticated routes ---------- */
    const session = await getSession(event);
    if (!session) return fail('Authentication required', 401);
    if (method === 'POST' && !(await requireCsrf(event, session))) {
      return fail('Invalid CSRF token', 403);
    }

    if (route === 'auth/logout' && method === 'POST') {
      await mutateCollection(COLLECTIONS.sessions, (sessions) =>
        sessions.filter((item) => item.tokenHash !== session.tokenHash), []);
      // Revoke the signed cookie too: replaying an old cookie after logout
      // must never restore an authenticated session.
      await mutateCollection(COLLECTIONS.revokedSessions, (items) => {
        const fresh = items.filter((item) => item?.tokenHash !== session.tokenHash);
        fresh.push({ tokenHash: session.tokenHash, revokedAt: nowIso() });
        return fresh.slice(-500);
      }, []);
      await logActivity(session, 'logout', 'admin', {}, event);
      return ok({}, { 'Set-Cookie': clearCookieHeader(event) });
    }

    if (route === 'auth/change-credentials' && method === 'POST') {
      const bcrypt = await getBcrypt();
      const config = await getAuthConfig();
      if (!bcrypt.compareSync(cleanText(body.currentPassword, 200), config.passwordHash)) {
        return fail('Current password is incorrect', 401);
      }
      const newUsername = cleanText(body.newUsername, 64);
      const newPassword = cleanText(body.newPassword, 200);
      if (!/^[a-zA-Z0-9._-]{3,64}$/.test(newUsername)) {
        return fail('Username must be 3–64 letters, numbers, dots, dashes or underscores');
      }
      if (newPassword.length < 8) return fail('New password must be at least 8 characters');
      const updatedConfig = {
        ...config,
        username: newUsername,
        passwordHash: bcrypt.hashSync(newPassword, 12),
        source: 'control-room',
        updatedAt: nowIso(),
      };
      await mutateCollection(COLLECTIONS.auth, () => updatedConfig, null);
      // A password change must kill every other live session (including one
      // created with a stolen cookie), then issue one fresh session for this
      // browser so the owner is not logged out.
      const oldSessions = await collection(COLLECTIONS.sessions, []);
      await mutateCollection(COLLECTIONS.revokedSessions, (items) => {
        const stamped = oldSessions
          .filter((item) => item?.tokenHash)
          .map((item) => ({ tokenHash: item.tokenHash, revokedAt: nowIso() }));
        return items.concat(stamped).slice(-500);
      }, []);
      await mutateCollection(COLLECTIONS.sessions, () => [], []);
      const { cookieValue, session: fresh } = await issueSession(event, newUsername);
      await logActivity({ ...fresh, username: newUsername }, 'change_credentials', 'admin', {}, event);
      return ok(
        { username: newUsername, csrfToken: fresh.csrfToken, expiresAt: fresh.expiresAt },
        { 'Set-Cookie': cookieHeader(cookieValue, SESSION_TTL, event) }
      );
    }

    if (route === 'dashboard/get') {
      const [blog, diary, contacts, requests, activities, backups, media, daily, events] = await Promise.all([
        collection(COLLECTIONS.blog, []),
        collection(COLLECTIONS.diary, []),
        collection(COLLECTIONS.contacts, []),
        collection(COLLECTIONS.requests, []),
        collection(COLLECTIONS.activity, []),
        collection(COLLECTIONS.backups, []),
        collection(COLLECTIONS.media, []),
        collection(COLLECTIONS.visitorDaily, []),
        collection(COLLECTIONS.visitorEvents, []),
      ]);
      const uniqueVisitors = new Set(events.map((item) => item.visitorHash)).size;
      const storageBytes =
        media.reduce((sum, item) => sum + Number(item.sizeBytes || 0), 0) +
        backups.reduce((sum, item) => sum + Number(item.sizeBytes || 0), 0);
      return ok({
        dashboard: {
          visitors: uniqueVisitors,
          pageviews: events.length,
          blogPosts: blog.length,
          personalPosts: diary.length,
          contactMessages: contacts.length,
          pendingRequests: requests.filter((item) => item.status === 'pending').length,
          backupStatus: backups.length ? 'Last backup ' + backups[0].createdAt : 'No backup yet',
          storageBytes,
          storageLabel: storageBytes > 1024 * 1024
            ? (storageBytes / 1024 / 1024).toFixed(2) + ' MB'
            : Math.max(1, Math.round(storageBytes / 1024)) + ' KB',
          recent: daily.slice(-7),
          activities: activities.slice(0, 12),
          store: await storeMode(),
        },
      });
    }

    if (route === 'site/get') {
      return ok({ settings: sanitizeAdminSettings(await collection(COLLECTIONS.settings, {})) });
    }
    if (route === 'site/update' && method === 'POST') {
      const patch = normalizeSettingsPatch(body.settings);
      const settings = await mutateCollection(COLLECTIONS.settings, (current) => ({
        ...sanitizeAdminSettings(current),
        ...patch,
      }), {});
      await logActivity(session, 'settings_updated', 'site', {}, event);
      return ok({ settings: sanitizeAdminSettings(settings) });
    }

    /* ---------- Blog ---------- */
    if (route === 'blog/list') {
      return ok({ items: (await collection(COLLECTIONS.blog, [])).sort((a, b) =>
        String(b.updatedAt || b.createdAt).localeCompare(String(a.updatedAt || a.createdAt))) });
    }
    if (route === 'blog/save' && method === 'POST') {
      const id = cleanText(body.id, 80);
      const status = body.status === 'published' ? 'published' : 'draft';
      let item = null;
      let duplicate = false;
      await mutateCollection(COLLECTIONS.blog, (posts) => {
        const existing = id ? posts.find((post) => post.id === id) : null;
        item = {
          id: existing?.id || uid('post_'),
          slug: body.slug
            ? slugify(body.slug, existing?.slug || 'post')
            : (existing?.slug || slugify(body.title, 'post')),
          title: cleanText(body.title, 200) || 'Untitled',
          excerpt: cleanText(body.excerpt, 500) || makeExcerpt(body.body),
          coverImage: safeUrl(body.coverImage),
          body: cleanText(body.body, 500000),
          status,
          categories: Array.isArray(body.categories) ? body.categories.slice(0, 50).map((v) => cleanText(v, 80)) : [],
          tags: Array.isArray(body.tags) ? body.tags.slice(0, 50).map((v) => cleanText(v, 80)) : [],
          publishedAt: cleanText(body.publishedAt, 40) || (status === 'published' ? nowIso() : ''),
          createdAt: existing?.createdAt || nowIso(),
          updatedAt: nowIso(),
        };
        duplicate = posts.some((post) => post.slug === item.slug && post.id !== item.id);
        if (duplicate) return posts;
        if (existing) posts[posts.indexOf(existing)] = item; else posts.unshift(item);
        return posts;
      }, []);
      if (duplicate) return fail('A post with that slug already exists');
      await logActivity(session, id && item?.id === id ? 'blog_updated' : 'blog_created',
        'blog:' + item.id, { title: item.title }, event);
      return ok({ item });
    }
    if (route === 'blog/delete' && method === 'POST') {
      await mutateCollection(COLLECTIONS.blog, (posts) =>
        posts.filter((item) => item.id !== body.id), []);
      await logActivity(session, 'blog_deleted', 'blog:' + body.id, {}, event);
      return ok({});
    }

    /* ---------- Diary ---------- */
    const publicDiary = (item) => ({
      id: item.id,
      slug: item.slug,
      title: item.title,
      excerpt: item.excerpt,
      coverImage: item.coverImage || '',
      status: item.status,
      accessMode: item.accessMode,
      hasPassword: !!item.passwordHash,
      passwordTtlMinutes: Number(item.passwordTtlMinutes) || 0,
      passwordExpiresAt: item.passwordExpiresAt || '',
      publishedAt: item.publishedAt || '',
      createdAt: item.createdAt,
      updatedAt: item.updatedAt,
    });

    if (route === 'diary/password-meta' && method === 'GET') {
      return ok({ item: diaryAccessMeta(await diaryAccessRecord()) });
    }
    /* The owner can look up the password they saved. It is stored encrypted
       with the diary key and only ever returned to an authenticated session. */
    if (route === 'diary/password-view' && method === 'GET') {
      const access = await diaryAccessRecord();
      return ok({
        hasPassword: !!access.passwordHash,
        password: access.passwordHash ? decryptText(access.passwordReveal) : '',
      });
    }
    if (route === 'diary/password-save' && method === 'POST') {
      const bcrypt = await getBcrypt();
      const clear = body.clearPassword === true;
      const clearExpiry = body.clearExpiry === true;
      const newPassword = cleanText(body.password, 200);
      const expiryInput = diaryExpiresAtInput(body);
      if (expiryInput && !normalizedMoment(expiryInput)) return fail('Invalid password expiry date');
      const explicitExpiry = clear || clearExpiry ? '' : normalizedMoment(expiryInput);
      const record = await mutateCollection(COLLECTIONS.diaryAccess, (currentValue) => {
        const current = currentValue && typeof currentValue === 'object' && !Array.isArray(currentValue)
          ? currentValue : {};
        const ttlMinutes = clearExpiry
          ? 0
          : normalizeDiaryTtl(body.ttlMinutes, Number(current.passwordTtlMinutes) || 0);
        let passwordHash = current.passwordHash || '';
        let passwordReveal = current.passwordReveal || '';
        let passwordSetAt = current.passwordSetAt || '';
        let passwordExpiresAt = current.passwordExpiresAt || '';
        if (clear) {
          passwordHash = '';
          passwordReveal = '';
          passwordSetAt = '';
          passwordExpiresAt = '';
        } else if (newPassword) {
          passwordHash = bcrypt.hashSync(newPassword, 12);
          passwordReveal = encryptText(newPassword);
          passwordSetAt = nowIso();
          passwordExpiresAt = explicitExpiry || diaryExpiryIso(ttlMinutes, passwordSetAt);
        } else if (clearExpiry && passwordHash) {
          passwordExpiresAt = '';
        } else if (passwordHash && (explicitExpiry || Object.hasOwn(body, 'ttlMinutes') || Object.hasOwn(body, 'expiresAt'))) {
          passwordExpiresAt = explicitExpiry || diaryExpiryIso(ttlMinutes, passwordSetAt);
        }
        return {
          passwordHash,
          passwordReveal,
          passwordTtlMinutes: passwordHash && !explicitExpiry && !clearExpiry ? ttlMinutes : 0,
          passwordSetAt,
          passwordExpiresAt,
          updatedAt: nowIso(),
        };
      }, {});
      await logActivity(
        session,
        clear ? 'diary_password_removed' : clearExpiry ? 'diary_password_timer_removed' : 'diary_password_changed',
        'diary', {}, event
      );
      return ok({ item: diaryAccessMeta(record) });
    }
    /* ---------- Owner-written timed public note ---------- */
    if (route === 'timed-reveal/get' && method === 'GET') {
      return ok({ item: timedRevealAdminMeta(await collection(COLLECTIONS.timedReveal, {})) });
    }
    if (route === 'timed-reveal/save' && method === 'POST') {
      if (body.clear === true) {
        await saveCollection(COLLECTIONS.timedReveal, {});
        await logActivity(session, 'timed_reveal_removed', 'timed-reveal', {}, event);
        return ok({ item: null });
      }
      const title = cleanText(body.title, 120);
      const note = cleanText(body.body, 20000);
      const revealAt = normalizedMoment(body.revealAt);
      if (!revealAt) return fail('A valid reveal date and time is required');
      if (!title && !note) return fail('Add a title or some text before saving');
      const encrypted = encryptText(note);
      const record = await mutateCollection(COLLECTIONS.timedReveal, (currentValue) => {
        const current = currentValue && typeof currentValue === 'object' && !Array.isArray(currentValue)
          ? currentValue : {};
        return {
          title,
          ...encrypted,
          revealAt,
          createdAt: current.createdAt || nowIso(),
          updatedAt: nowIso(),
        };
      }, {});
      await logActivity(session, 'timed_reveal_saved', 'timed-reveal', { revealAt }, event);
      return ok({ item: timedRevealAdminMeta(record) });
    }

    if (route === 'diary/list') {
      const items = (await collection(COLLECTIONS.diary, [])).map(publicDiary);
      return ok({ items });
    }
    if (route === 'diary/get') {
      const item = (await collection(COLLECTIONS.diary, [])).find((post) => post.id === queryOf(event, 'id'));
      if (!item) return fail('Diary entry not found', 404);
      return ok({ item: { ...publicDiary(item), body: decryptText(item) } });
    }
    if (route === 'diary/save' && method === 'POST') {
      const bcrypt = await getBcrypt();
      const id = idOrNull(body.id);
      const accessMode = ['password', 'approval', 'both', 'disabled'].includes(body.accessMode)
        ? body.accessMode
        : 'password';
      const newPassword = cleanText(body.password, 200);
      const explicitExcerpt = cleanText(body.excerpt, 500);
      let item = null;
      let duplicate = false;
      await mutateCollection(COLLECTIONS.diary, (posts) => {
        const existing = id ? posts.find((post) => post.id === id) : null;
        let passwordHash = existing?.passwordHash || null;
        let passwordTtlMinutes = normalizeDiaryTtl(body.passwordTtlMinutes, existing?.passwordTtlMinutes || 0);
        let passwordSetAt = existing?.passwordSetAt || existing?.createdAt || nowIso();
        let passwordExpiresAt = existing?.passwordExpiresAt || '';
        if (body.clearPassword === true) {
          passwordHash = null;
          passwordTtlMinutes = 0;
          passwordSetAt = '';
          passwordExpiresAt = '';
        } else if (newPassword) {
          passwordHash = bcrypt.hashSync(newPassword, 12);
          passwordSetAt = nowIso();
          passwordExpiresAt = diaryExpiryIso(passwordTtlMinutes, passwordSetAt);
        } else if (passwordHash && Object.hasOwn(body, 'passwordTtlMinutes')) {
          // Editing only the duration re-times the existing password from when
          // it was originally set, so saving other fields never extends access.
          passwordExpiresAt = diaryExpiryIso(passwordTtlMinutes, passwordSetAt);
        }
        // No password is required at write time. The owner adds one later —
        // either the diary-wide password or a per-entry password if desired.
        item = {
          id: existing?.id || uid('diary_'),
          slug: body.slug
            ? slugify(body.slug, existing?.slug || 'diary')
            : (existing?.slug || slugify(body.title, 'diary')),
          title: cleanText(body.title, 200) || 'Untitled diary',
          excerpt: explicitExcerpt,
          excerptIsExplicit: !!explicitExcerpt,
          coverImage: safeUrl(body.coverImage),
          status: body.status === 'published' ? 'published' : 'draft',
          accessMode,
          ownerCreated: true,
          passwordHash,
          passwordTtlMinutes,
          passwordSetAt,
          passwordExpiresAt,
          publishedAt: cleanText(body.publishedAt, 40) || (body.status === 'published' ? nowIso() : ''),
          createdAt: existing?.createdAt || nowIso(),
          updatedAt: nowIso(),
          ...encryptText(cleanText(body.body, 500000)),
        };
        duplicate = posts.some((post) => post.slug === item.slug && post.id !== item.id);
        if (duplicate) return posts;
        if (existing) posts[posts.indexOf(existing)] = item; else posts.unshift(item);
        return posts;
      }, []);
      if (duplicate) return fail('A diary entry with that slug already exists');
      await logActivity(session, id && item?.id === id ? 'diary_updated' : 'diary_created',
        'diary:' + item.id, {}, event);
      return ok({ item: publicDiary(item) });
    }
    if (route === 'diary/delete' && method === 'POST') {
      await mutateCollection(COLLECTIONS.diary, (posts) =>
        posts.filter((item) => item.id !== body.id), []);
      await mutateCollection(COLLECTIONS.requests, (requests) =>
        requests.filter((item) => item.diaryId !== body.id), []);
      await mutateCollection(COLLECTIONS.visitors, (visitors) =>
        visitors.filter((item) => item.diaryId !== body.id), []);
      await logActivity(session, 'diary_deleted', 'diary:' + body.id, {}, event);
      return ok({});
    }
    if (route === 'diary/requests') {
      const [requests, diary] = await Promise.all([
        collection(COLLECTIONS.requests, []),
        collection(COLLECTIONS.diary, []),
      ]);
      return ok({
        items: requests.map((item) => ({
          ...item,
          diaryTitle: diary.find((post) => post.id === item.diaryId)?.title || 'Deleted diary',
        })),
      });
    }
    if (route === 'diary/decide-request' && method === 'POST') {
      let request = null;
      await mutateCollection(COLLECTIONS.requests, (requests) => {
        request = requests.find((item) => item.id === body.id);
        if (!request) return requests;
        request.status = ['approved', 'rejected', 'revoked'].includes(body.decision) ? body.decision : 'rejected';
        request.decidedAt = nowIso();
        return requests;
      }, []);
      if (!request) return fail('Request not found', 404);
      const decision = request.status;

      await mutateCollection(COLLECTIONS.visitors, (visitors) => {
        const found = visitors.find((item) => item.diaryId === request.diaryId && item.email === request.email);
        if (decision === 'approved') {
          const accessCode = crypto.randomBytes(5).toString('hex').toUpperCase();
          if (found) {
            found.revokedAt = null;
            found.grantedAt = nowIso();
            if (!found.accessCode) found.accessCode = accessCode;
          } else {
            visitors.push({
              id: uid('vis_'),
              diaryId: request.diaryId,
              email: request.email,
              accessCode,
              grantedAt: nowIso(),
              revokedAt: null,
            });
          }
        } else if (found) {
          found.revokedAt = nowIso();
        }
        return visitors;
      }, []);
      await logActivity(session, 'request_' + decision, 'request:' + request.id, {}, event);
      return ok({});
    }
    if (route === 'diary/visitors') {
      const [visitors, diary] = await Promise.all([
        collection(COLLECTIONS.visitors, []),
        collection(COLLECTIONS.diary, []),
      ]);
      return ok({
        items: visitors.map((item) => ({
          ...item,
          diaryTitle: diary.find((post) => post.id === item.diaryId)?.title || 'Deleted diary',
        })),
      });
    }
    if (route === 'diary/revoke-visitor' && method === 'POST') {
      let found = false;
      await mutateCollection(COLLECTIONS.visitors, (visitors) => {
        const visitor = visitors.find((item) => item.id === body.id);
        if (!visitor) return visitors;
        visitor.revokedAt = nowIso();
        found = true;
        return visitors;
      }, []);
      if (!found) return fail('Visitor not found', 404);
      await logActivity(session, 'visitor_revoked', 'visitor:' + body.id, {}, event);
      return ok({});
    }

    /* ---------- Contact ---------- */
    if (route === 'contact/list') return ok({ items: await collection(COLLECTIONS.contacts, []) });
    if (route === 'contact/update' && method === 'POST') {
      // Older stores used "unread"/"pending"; accept them as aliases for "new"
      // instead of silently returning success without changing anything.
      const status = ({ unread: 'new', pending: 'new' })[body.status] || body.status;
      if (!['new', 'read', 'replied', 'archived'].includes(status)) return fail('Invalid contact status');
      let item = null;
      await mutateCollection(COLLECTIONS.contacts, (items) => {
        item = items.find((entry) => entry.id === body.id);
        if (item) item.status = status;
        return items;
      }, []);
      if (!item) return fail('Message not found', 404);
      return ok({ item });
    }
    if (route === 'contact/delete' && method === 'POST') {
      await mutateCollection(COLLECTIONS.contacts, (items) =>
        items.filter((item) => item.id !== body.id), []);
      return ok({});
    }

    /* ---------- Media ---------- */
    if (route === 'media/list') {
      const assets = (await collection(COLLECTIONS.media, [])).map((item) => ({
        ...item,
        url: item.publicPath || mediaUrl(item.path),
      }));
      return ok({ items: assets });
    }
    if (route === 'media-posts/list') {
      return ok({ items: await collection(COLLECTIONS.mediaPosts, []) });
    }
    if (route === 'media-posts/save' && method === 'POST') {
      const id = cleanText(body.id, 80);
      const title = cleanText(body.title, 200);
      if (!title) return fail('Enter a title for this post');
      const mediaPath = cleanText(body.mediaPath, 1000);
      const assets = await collection(COLLECTIONS.media, []);
      // Only items already in the library may be published. This keeps private
      // uploads and arbitrary off-site URLs out of the public media strip.
      const asset = mediaPath ? assets.find((item) => item.path === mediaPath) : null;
      if (!asset) return fail('Choose an image or video from the library', 404);
      if (!asset.publicPath || !['image', 'video'].includes(asset.kind)) {
        return fail('Only public images and videos can be published here');
      }
      const url = asset.publicPath;
      const kind = asset.kind;
      const stamp = nowIso();
      const status = body.status === 'hidden' ? 'hidden' : 'published';
      const item = {
        id: id || uid('mp_'),
        title,
        url,
        mediaPath: asset.path,
        kind,
        status,
        createdAt: stamp,
        publishedAt: stamp,
      };
      await mutateCollection(COLLECTIONS.mediaPosts, (items) => {
        const index = items.findIndex((entry) => entry.id === item.id);
        if (index >= 0) items[index] = { ...items[index], ...item, createdAt: items[index].createdAt || stamp };
        else items.unshift(item);
        return items.slice(0, 100);
      }, []);
      await logActivity(session, id ? 'media_post_updated' : 'media_post_created', 'media_post:' + item.id, { title }, event);
      return ok({ item });
    }
    if (route === 'media-posts/delete' && method === 'POST') {
      const id = cleanText(body.id, 80);
      let removed = false;
      await mutateCollection(COLLECTIONS.mediaPosts, (items) => {
        const next = items.filter((entry) => {
          if (entry.id !== id) return true;
          removed = true;
          return false;
        });
        return next;
      }, []);
      if (!removed) return fail('Media post not found', 404);
      await logActivity(session, 'media_post_deleted', 'media_post:' + id, {}, event);
      return ok({});
    }
    if (route === 'media/add-link' && method === 'POST') {
      const raw = cleanText(body.url, 1000);
      const url = safeUrl(raw, false);
      if (!url || url === '#' || /^(mailto:|#)/i.test(url)) {
        return fail('Enter a valid http(s) URL or a site-relative path');
      }
      const derivedName = url.replace(/^https?:\/\//i, '').replace(/[/?#].*$/, '') || 'link';
      const name = cleanText(body.name, 200) || derivedName;
      const probe = url.replace(/^https?:\/\//i, '').split(/[?#]/)[0];
      const extension = (probe.match(/\.[a-zA-Z0-9]{1,8}$/) || [''])[0].toLowerCase();
      const mime = UPLOAD_MIME_BY_EXT[extension] || 'text/html';
      const kind = mime.startsWith('image/') ? 'image'
        : mime.startsWith('video/') ? 'video'
        : mime.startsWith('audio/') ? 'audio' : 'link';
      const asset = {
        id: uid('med_'),
        path: url,
        publicPath: url,
        url,
        name,
        title: cleanText(body.title, 200) || name,
        kind,
        mime,
        sizeBytes: 0,
        sha256: '',
        storage: 'link',
        uploadedBy: session.username,
        createdAt: nowIso(),
      };
      let duplicate = false;
      await mutateCollection(COLLECTIONS.media, (assets) => {
        if (assets.some((item) => item.path === url)) {
          duplicate = true;
          return assets;
        }
        assets.unshift(asset);
        return assets;
      }, []);
      if (duplicate) return fail('This link is already in your library');
      await logActivity(session, 'media_link_added', 'media:' + asset.id, { url }, event);
      return ok({ item: asset });
    }
    if (route === 'media/upload' && method === 'POST') {
      const uploadId = cleanText(body.uploadId, 64);
      const index = Number(body.index);
      const total = Number(body.total);
      if (!/^[a-zA-Z0-9_-]{8,64}$/.test(uploadId)) return fail('Invalid upload id');
      if (!Number.isInteger(index) || !Number.isInteger(total) || total < 1 || index < 0 || index >= total) {
        return fail('Invalid upload chunk');
      }
      if (total > MAX_UPLOAD_CHUNKS) {
        return fail('File is too large (240 MB limit)');
      }
      const original = cleanText(body.name, 200) || 'upload.bin';
      const extension = (original.match(/\.[a-zA-Z0-9]{1,8}$/) || [''])[0].toLowerCase();
      const mime = UPLOAD_MIME_BY_EXT[extension];
      if (!mime) {
        return fail('This file type is not allowed. Use PNG, JPG, WebP, GIF, AVIF, ICO, common audio files, or MP4/WebM/OGV/MOV video.');
      }
      const raw = cleanText(body.dataBase64, MAX_CHUNK_BYTES * 2 + 2048).replace(/^data:[^;]+;base64,/, '');
      const chunk = Buffer.from(raw, 'base64');
      if (!chunk.length || chunk.length > MAX_CHUNK_BYTES) return fail('Chunk is empty or too large');
      // Range serving maps byte offsets to fixed-size parts. Every non-final
      // chunk must be full or later parts would be unreachable.
      if (index < total - 1 && chunk.length !== MAX_CHUNK_BYTES) {
        return fail('Non-final upload chunks must be exactly 3 MB');
      }
      // Incomplete chunks expire after an hour instead of filling storage.
      await blobPut(`tmp/uploads/${uploadId}/${index}`, chunk, 'application/octet-stream', {}, 3600);

      if (index < total - 1) return ok({ chunkSaved: true, next: index + 1 });

      const parts = [];
      let totalSize = 0;
      for (let i = 0; i < total; i += 1) {
        const stored = await blobGet(`tmp/uploads/${uploadId}/${i}`);
        if (!stored) {
          await clearUploadChunks(uploadId, total);
          return fail('Missing upload chunk ' + i, 400);
        }
        parts.push(stored.data);
        totalSize += stored.data.length;
        if (totalSize > MAX_UPLOAD_BYTES) {
          await clearUploadChunks(uploadId, total);
          return fail('File is too large (240 MB limit)');
        }
      }

      const baseName = slugify(original.replace(extension, ''), 'file');
      const safeName = baseName + extension;
      const kind = mime.startsWith('image/') ? 'image' : mime.startsWith('video/') ? 'video' : 'audio';
      const filePath = `uploads/${Date.now()}-${crypto.randomBytes(4).toString('hex')}-${safeName}`;
      const isPublic = body.public !== false;
      const asset = {
        id: uid('med_'),
        path: filePath,
        publicPath: isPublic ? mediaUrl(filePath) : '',
        url: isPublic ? mediaUrl(filePath) : '',
        name: cleanText(original, 200),
        title: cleanText(body.title, 200) || cleanText(original, 200),
        kind,
        mime,
        sizeBytes: totalSize,
        sha256: '',
        uploadedBy: session.username,
        createdAt: nowIso(),
      };

      if (mime.startsWith('video/') || totalSize > MAX_CHUNK_BYTES) {
        // Keep videos and any upload larger than one part as numbered parts.
        // A single 240 MB blob would breach Netlify's buffered response cap,
        // and every range request would decode the whole file into memory.
        // The serve route returns one part at a time so media can stream.
        const digest = crypto.createHash('sha256');
        for (let i = 0; i < parts.length; i += 1) {
          digest.update(parts[i]);
          await blobPut(`${filePath}.part-${i}`, parts[i], mime);
        }
        asset.storage = 'chunks';
        asset.chunkCount = parts.length;
        asset.chunkSize = MAX_CHUNK_BYTES;
        asset.sha256 = digest.digest('hex');
      } else {
        const stored = await blobPut(filePath, Buffer.concat(parts), mime);
        asset.sha256 = stored.sha256;
      }

      await mutateCollection(COLLECTIONS.media, (assets) => {
        assets.unshift(asset);
        return assets;
      }, []);
      await clearUploadChunks(uploadId, total);
      await logActivity(session, 'media_uploaded', 'media:' + asset.id, { name: safeName }, event);
      return ok({ item: { ...asset, url: asset.url || mediaUrl(filePath) } });
    }
    if (route === 'media/delete' && method === 'POST') {
      const filePath = cleanText(body.path, 1000);
      let asset = null;
      await mutateCollection(COLLECTIONS.media, (assets) => {
        asset = assets.find((item) => item.path === filePath) || null;
        if (!asset) return assets;
        return assets.filter((item) => item.path !== filePath);
      }, []);
      if (!asset) return fail('Media item not found', 404);
      if (asset.storage !== 'link') {
        if (!isSafeMediaPath(filePath)) return fail('Invalid media path');
        if (asset.storage === 'chunks') {
          const count = Math.max(0, Number(asset.chunkCount) || 0);
          for (let i = 0; i < count; i += 1) {
            await blobDel(`${filePath}.part-${i}`);
          }
        }
        await blobDel(filePath);
      }
      await logActivity(session, 'media_deleted', 'media', { path: filePath }, event);
      return ok({});
    }

    /* ---------- Backups ---------- */
    if (route === 'backups/create' && method === 'POST') {
      const item = await buildBackup(cleanText(body.label, 80) || 'manual');
      await logActivity(session, 'backup_created', 'backup:' + item.id, {}, event);
      return ok({ item });
    }
    if (route === 'backups/list') {
      const items = (await collection(COLLECTIONS.backups, [])).map((item) => ({
        ...item,
        url: backupUrl(item.id),
      }));
      return ok({ items });
    }
    if (route === 'backups/download') {
      const { backup } = await findBackup(queryOf(event, 'id'));
      if (!backup) return fail('Backup not found', 404);
      const data = await backupData(backup);
      return binary(200, data, 'application/zip', {
        'Content-Disposition': `attachment; filename="${backup.filename}"`,
      });
    }
    if (route === 'backups/delete' && method === 'POST') {
      let backup = null;
      await mutateCollection(COLLECTIONS.backups, (backups) => {
        backup = backups.find((item) => item.id === body.id) || null;
        if (!backup) return backups;
        return backups.filter((item) => item.id !== backup.id);
      }, []);
      if (!backup) return fail('Backup not found', 404);
      await blobDel(backup.storagePath);
      await logActivity(session, 'backup_deleted', 'backup:' + backup.id, {}, event);
      return ok({});
    }
    if (route === 'backups/verify' && method === 'POST') {
      const { backups, backup } = await findBackup(body.id);
      if (!backup) return fail('Backup not found', 404);
      const data = await backupData(backup);
      const checksum = sha256(data);
      const legacyChecksum = sha256(data.toString('base64'));
      if (checksum !== backup.sha256 && legacyChecksum !== backup.sha256) {
        return fail('Backup integrity check failed', 409);
      }
      // Migrate older backups that recorded the base64 hash rather than the
      // real archive hash, so future checks compare the actual ZIP bytes.
      let verifiedAt = '';
      await mutateCollection(COLLECTIONS.backups, (backups) => {
        const current = backups.find((item) => item.id === backup.id);
        if (current) {
          current.sha256 = checksum;
          current.verifiedAt = nowIso();
          verifiedAt = current.verifiedAt;
        }
        return backups;
      }, []);
      await logActivity(session, 'backup_verified', 'backup:' + backup.id, {}, event);
      return ok({ verifiedAt });
    }
    if (route === 'backups/restore-preview' && method === 'POST') {
      let dataBase64;
      if (body.id) {
        const { backup } = await findBackup(body.id);
        if (!backup) return fail('Backup not found', 404);
        dataBase64 = (await backupData(backup)).toString('base64');
      } else {
        dataBase64 = String(body.dataBase64 || '');
      }
      // parseBackup performs the size check before decoding.
      const parsed = await parseBackup(dataBase64);
      return ok({ preview: { ...parsed.manifest, counts: parsed.counts, files: parsed.manifest.files } });
    }
    if (route === 'backups/restore' && method === 'POST') {
      if (body.confirmed !== true) return fail('Restoration must be confirmed');
      let dataBase64;
      let source;
      if (body.id) {
        const { backup } = await findBackup(body.id);
        if (!backup) return fail('Backup not found', 404);
        dataBase64 = (await backupData(backup)).toString('base64');
        source = backup.filename;
      } else {
        dataBase64 = String(body.dataBase64 || '');
        source = cleanText(body.filename, 200) || 'uploaded-backup.zip';
      }
      const parsed = await parseBackup(dataBase64);
      // Never let an old archive replace credentials, sessions, diary access,
      // throttles or the current backup index/archives.
      const restoreItems = parsed.items.filter(
        (item) => !isProtectedSnapshotKey(item.key) &&
          item.key !== COLLECTIONS.backups &&
          !item.key.startsWith('blob:backups/')
      );

      // Automatic safety backup — never restore without one. Keep a copy of
      // its bytes because the restore replaces every key in the store.
      const safety = await buildBackup('pre-restore-safety');
      const safetyStored = await blobGet(safety.storagePath);
      const safetyBytes = safetyStored ? Buffer.from(safetyStored.base64, 'base64') : null;

      const restoreId = uid('res_');
      const jobRecord = {
        id: restoreId,
        source,
        version: parsed.manifest.version,
        counts: parsed.counts,
        status: 'running',
        createdBy: session.username,
        createdAt: nowIso(),
      };
      await mutateCollection('collection:restore_jobs', (jobs) => {
        jobs.unshift({ ...jobRecord });
        return jobs.slice(0, 50);
      }, []);

      const restoreSafety = async () => {
        if (safetyBytes && !(await blobGet(safety.storagePath))) {
          await blobPut(safety.storagePath, safetyBytes, 'application/zip');
        }
        await mutateCollection(COLLECTIONS.backups, (backupsAfter) => {
          if (backupsAfter.some((item) => item.id === safety.id)) return backupsAfter;
          backupsAfter.unshift(safety);
          return backupsAfter.slice(0, 50);
        }, []);
      };
      const updateJob = async (patch) => {
        await mutateCollection('collection:restore_jobs', (jobs) => {
          let job = jobs.find((item) => item.id === restoreId);
          if (!job) {
            job = { ...jobRecord };
            jobs.unshift(job);
          }
          Object.assign(job, patch);
          return jobs.slice(0, 50);
        }, []);
      };

      const before = await fullSnapshot();
      try {
        await restoreSnapshot(restoreItems);
        await restoreSafety();
        await updateJob({
          status: 'completed',
          finishedAt: nowIso(),
          safetyBackupId: safety.id,
        });
        await logActivity(session, 'backup_restored', 'restore:' + restoreId, { source }, event);
        return ok({ restoreId, safetyBackupId: safety.id });
      } catch (error) {
        // Undo any keys already replaced before the failure, then keep the
        // safety backup and a record of the failed job.
        await restoreSnapshot(before).catch(() => null);
        await restoreSafety().catch(() => null);
        await updateJob({ status: 'failed', error: error.message, finishedAt: nowIso() }).catch(() => null);
        throw new Error('Restore failed. A safety backup was kept; check the restore job for details.');
      }
    }

    return fail('Unknown route: ' + route, 404);
  } catch (error) {
    if (error?.status === 400) return fail(error.message, 400);
    // Unhandled function errors become opaque Netlify 502 responses. Surface
    // configuration/storage problems as an actionable 503 instead.
    if (error instanceof BackendConfigError || error?.status === 503) {
      console.warn('[api] configuration error:', error.message);
      return fail(error.message, 503);
    }
    console.error('[api]', error);
    return fail('Internal server error', 500);
  }
};

function idOrNull(value) {
  const id = cleanText(value, 80);
  return id || null;
}
