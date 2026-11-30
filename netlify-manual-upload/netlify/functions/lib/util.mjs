/* Shared helpers for the API function. No secrets are logged or returned. */

import crypto from 'node:crypto';
// Statically imported so Netlify's esbuild bundle always contains them, even
// when npm dependencies are unavailable at runtime.
import bcryptVendor from '../vendor/bcryptjs.js';
import jszipVendor from '../vendor/jszip.min.js';
import { adminBootstrap } from './admin-bootstrap.mjs';

/**
 * A configuration/runtime failure that is safe to show to the owner and must
 * never be reported as a generic 500/502. Netlify turns unhandled function
 * errors into opaque 502 responses, so these are mapped to a clear JSON 503.
 */
export class BackendConfigError extends Error {
  constructor(message) {
    super(message);
    this.name = 'BackendConfigError';
    this.status = 503;
  }
}

export const COLLECTIONS = {
  settings: 'collection:site_settings',
  blog: 'collection:blog_posts',
  diary: 'collection:diary_posts',
  diaryAccess: 'collection:diary_access',
  timedReveal: 'collection:timed_reveal',
  requests: 'collection:access_requests',
  visitors: 'collection:approved_visitors',
  contacts: 'collection:contact_messages',
  media: 'collection:media_assets',
  mediaPosts: 'collection:media_posts',
  activity: 'collection:activity_logs',
  backups: 'collection:backups',
  visitorEvents: 'collection:visitor_events',
  visitorDaily: 'collection:visitor_daily',
  auth: 'collection:auth_config',
  sessions: 'collection:sessions',
  revokedSessions: 'collection:revoked_sessions',
  attempts: 'collection:login_attempts',
};

// Credentials, live sessions, throttles and diary unlock state must never be
// carried by a backup archive. A crafted archive could otherwise replace the
// admin session/password hash or unlock private entries during a restore.
const PROTECTED_SNAPSHOT_KEYS = new Set([
  COLLECTIONS.auth,
  'collection:auth', // legacy key from older builds
  COLLECTIONS.sessions,
  COLLECTIONS.revokedSessions,
  COLLECTIONS.attempts,
  COLLECTIONS.diaryAccess,
  COLLECTIONS.timedReveal,
]);

export function isProtectedSnapshotKey(key) {
  const value = String(key || '');
  return PROTECTED_SNAPSHOT_KEYS.has(value) || value.startsWith('public:');
}

export const SESSION_COOKIE = 'st_session';
export const SESSION_TTL = 7 * 24 * 60 * 60;
export const MAX_CHUNK_BYTES = 3 * 1024 * 1024;
// Admin media library limit — video files up to 240 MB are accepted.
export const MAX_UPLOAD_BYTES = 240 * 1024 * 1024;

export function json(statusCode, body, extraHeaders = {}) {
  return {
    statusCode,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      ...extraHeaders,
    },
    body: JSON.stringify(body),
  };
}

export function binary(statusCode, data, mime, extraHeaders = {}) {
  return {
    statusCode,
    headers: {
      'Content-Type': mime || 'application/octet-stream',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'Content-Disposition': 'inline',
      ...extraHeaders,
    },
    isBase64Encoded: true,
    body: Buffer.isBuffer(data) ? data.toString('base64') : String(data),
  };
}

export function ok(data = {}, extraHeaders = {}) {
  return json(200, { ok: true, ...data }, extraHeaders);
}

export function fail(message, status = 400, extra = {}, headers = {}) {
  return json(status, { ok: false, error: String(message || 'Request failed'), ...extra }, headers);
}

export function inputError(message) {
  const error = new Error(message);
  error.status = 400;
  return error;
}

// Enough for the base64 encoding of the largest accepted backup (80 MB) plus
// the JSON envelope. Reject oversized bodies before doing any further work.
const MAX_REQUEST_BODY_BYTES = 120 * 1024 * 1024;

export function parseBody(event) {
  if (!event.body) return {};
  const raw = event.isBase64Encoded
    ? Buffer.from(event.body, 'base64').toString('utf8')
    : event.body;
  if (Buffer.byteLength(raw, 'utf8') > MAX_REQUEST_BODY_BYTES) {
    throw inputError('Request body is too large');
  }
  try {
    return JSON.parse(raw);
  } catch (_) {
    throw inputError('Invalid JSON body');
  }
}

export function routeOf(event) {
  try {
    return new URL(event.rawUrl || event.path || '').searchParams.get('route') || '';
  } catch (_) {
    const match = String(event.path || '').match(/[?&]route=([^&]+)/);
    return match ? decodeURIComponent(match[1]) : '';
  }
}

export function queryOf(event, name) {
  try {
    return new URL(event.rawUrl || event.path || '').searchParams.get(name) || '';
  } catch (_) {
    return '';
  }
}

export function parseCookies(event) {
  const header = event.headers?.cookie || event.headers?.Cookie || '';
  const out = {};
  String(header).split(';').forEach((part) => {
    const index = part.indexOf('=');
    if (index < 0) return;
    const key = part.slice(0, index).trim();
    try { out[key] = decodeURIComponent(part.slice(index + 1).trim()); } catch (_) { out[key] = ''; }
  });
  return out;
}

export function isProduction() {
  return Boolean(
    process.env.NETLIFY ||
    process.env.AWS_LAMBDA_FUNCTION_NAME ||
    process.env.SELF_HOSTED ||
    process.env.NODE_ENV === 'production'
  );
}

function secureCookie(event) {
  // Netlify/production is always HTTPS: Secure is on by default there.
  // Self-hosted plain-HTTP tests can opt out with COOKIE_SECURE=false.
  const setting = process.env.COOKIE_SECURE;
  if (setting === 'true') return true;
  if (setting === 'false') return false;
  if (process.env.SELF_HOSTED) {
    const proto = String(
      event?.headers?.['x-portable-proto'] ||
      event?.headers?.['x-forwarded-proto'] ||
      ''
    ).split(',')[0].trim().toLowerCase();
    return proto === 'https';
  }
  return isProduction();
}

// Lax (not Strict) keeps the cookie on the first same-site navigation back to
// /control/ while still blocking cross-site POSTs. HttpOnly keeps JS away from
// the token; CSRF tokens are delivered in the JSON body instead.
export function cookieHeader(token, maxAge = SESSION_TTL, event) {
  const secure = secureCookie(event) ? 'Secure' : '';
  return [
    `${SESSION_COOKIE}=${encodeURIComponent(token)}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${maxAge}`,
    secure,
  ].filter(Boolean).join('; ');
}

export function clearCookieHeader(event) {
  const secure = secureCookie(event) ? '; Secure' : '';
  return `${SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${secure}`;
}

/* Stateless session cookies.
 *
 * Netlify Blobs can be briefly eventually consistent between a login write and
 * the next request, which made /control/ log out immediately after a successful
 * login. The cookie carries a short HMAC-signed copy of the session so the very
 * next request authenticates without waiting for the blob store. The stored
 * session remains for legacy cookies and activity logs.
 */
function authFingerprint(config) {
  return sha256(`${config?.username || ''}|${config?.passwordHash || ''}`);
}

export function signSessionToken(session, config) {
  const payload = {
    v: 1,
    h: session.tokenHash,
    u: session.username,
    c: session.csrfToken,
    e: Date.parse(session.expiresAt),
    a: authFingerprint(config),
  };
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const sig = crypto.createHmac('sha256', sessionSecret())
    .update(body).digest('base64url');
  return `${body}.${sig}`;
}

export function verifySessionToken(raw) {
  try {
    const value = decodeURIComponent(String(raw || ''));
    const [body, sig, extra] = value.split('.');
    if (!body || !sig || extra) return null;
    const expected = crypto.createHmac('sha256', sessionSecret())
      .update(body).digest('base64url');
    if (!safeEqual(sig, expected)) return null;
    const payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
    if (payload.v !== 1 || !payload.h || !payload.u || !payload.c ||
        !Number.isFinite(payload.e) || payload.e <= Date.now()) return null;
    return {
      tokenHash: payload.h,
      username: payload.u,
      csrfToken: payload.c,
      expiresAt: new Date(payload.e).toISOString(),
      authFingerprint: payload.a || '',
    };
  } catch (_) {
    return null;
  }
}

export function sessionAuthMatches(tokenSession, config) {
  return Boolean(tokenSession?.authFingerprint) &&
    safeEqual(tokenSession.authFingerprint, authFingerprint(config));
}

export function clientIp(event) {
  if (process.env.SELF_HOSTED) {
    // Self-hosted sites normally sit behind a trusted reverse proxy. The
    // operator can disable header trust with TRUST_PROXY=false if requests
    // arrive directly from the internet.
    if (process.env.TRUST_PROXY !== 'false') {
      const forwarded = String(event.headers?.['x-forwarded-for'] || '')
        .split(',')[0].trim();
      if (forwarded) return forwarded;
    }
    const real = String(event.headers?.['x-real-ip'] || '').trim();
    if (real) return real;
    // Set by server.mjs from the socket itself; a browser cannot forge it.
    const direct = String(event.headers?.['x-portable-client-ip'] || '').trim();
    if (direct) return direct;
  }
  // Netlify sets this header itself; client-ip / x-forwarded-for are forgeable
  // on the platform and must never be used as a security key there.
  if (isProduction()) {
    return String(event.headers?.['x-nf-client-connection-ip'] || 'unknown').trim();
  }
  return 'local';
}

export function sessionSecret() {
  const value = process.env.SESSION_SECRET ||
    (isProduction() ? adminBootstrap.sessionSecret : '');
  return value || 'local-development-only';
}

export function sha256(value) {
  return crypto.createHash('sha256').update(String(value)).digest('hex');
}

export function token(bytes = 32) {
  return crypto.randomBytes(bytes).toString('hex');
}

export function safeEqual(a, b) {
  if (a === undefined || a === null || a === '' || b === undefined || b === null || b === '') return false;
  const left = Buffer.from(String(a));
  const right = Buffer.from(String(b));
  if (left.length !== right.length) return false;
  return crypto.timingSafeEqual(left, right);
}

export function cleanText(value, max = 200000) {
  return String(value === null || value === undefined ? '' : value).trim().slice(0, max);
}

/* ---- Admin credential configuration ---------------------------------- */
/* The hash is the only credential-derived value allowed near the server;
   plaintext is accepted from the login form and never logged or persisted. */

export function bcryptHashLooksValid(value) {
  return /^\$2[aby]\$\d{2}\$[./A-Za-z0-9]{53}$/.test(String(value || '').trim());
}

export function adminEnvConfig() {
  const username = cleanText(process.env.ADMIN_USERNAME, 64);
  const passwordHash = cleanText(process.env.ADMIN_PASSWORD_HASH, 200);
  // Local preview keeps its own harmless default credentials in seed.mjs.
  if (!isProduction()) return { username, passwordHash, source: 'local' };
  // Explicit Netlify environment variables always win. If an operator has not
  // set them yet, the bundled bootstrap keeps production login working.
  if (username && passwordHash) return { username, passwordHash, source: 'environment' };
  return {
    username: adminBootstrap.username,
    passwordHash: adminBootstrap.passwordHash,
    source: 'bootstrap',
  };
}

export function adminConfigIssue(config) {
  if (!config?.username) return 'ADMIN_USERNAME is missing';
  if (!config?.passwordHash) return 'ADMIN_PASSWORD_HASH is missing';
  if (!bcryptHashLooksValid(config.passwordHash)) {
    return 'ADMIN_PASSWORD_HASH is not a valid bcrypt hash';
  }
  return '';
}

export function adminSetupHint() {
  return 'Set ADMIN_USERNAME and ADMIN_PASSWORD_HASH in Netlify → Site configuration → Environment variables with Functions scope (never in [build.environment]), save, then trigger a new deploy.';
}

export function slugify(value, fallback = 'untitled') {
  return cleanText(value, 120)
    .toLowerCase()
    .replace(/[^a-z0-9\u0980-\u09ff]+/g, '-')
    .replace(/^-+|-+$/g, '') || fallback;
}

export function safeUrl(value, allowEmpty = true) {
  const url = cleanText(value, 1000);
  if (!url) return allowEmpty ? '' : '#';
  // Normalise backslashes before checking so "/\evil.com" cannot become an
  // off-origin protocol-relative URL in the browser.
  const normalized = url.replace(/\\/g, '/');
  if (/^\/\//.test(normalized)) return allowEmpty ? '' : '#';
  return /^(https?:\/\/|mailto:|\/(?!\/)|#|\.\/|\.\.\/)/i.test(normalized)
    ? normalized
    : (allowEmpty ? '' : '#');
}

export function emailValid(value) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(value || ''));
}

export function nowIso() {
  return new Date().toISOString();
}

export function uid(prefix = '') {
  return prefix + crypto.randomUUID();
}

function moduleWith(mod, marker) {
  if (!mod) return null;
  if (mod.default && typeof mod.default[marker] === 'function') return mod.default;
  if (typeof mod[marker] === 'function') return mod;
  return null;
}

async function loadDependency(specifier, vendored, marker, label) {
  try {
    const api = moduleWith(await import(specifier), marker);
    if (api) return api;
  } catch (_) { /* npm package is not available in this runtime */ }
  const bundled = moduleWith(vendored, marker);
  if (bundled) return bundled;
  throw new BackendConfigError(
    `${label} could not be loaded. Redeploy with the function bundle that includes its vendored copy.`
  );
}

export function getBcrypt() {
  return loadDependency('bcryptjs', bcryptVendor, 'hashSync', 'bcryptjs');
}

export function getJsZip() {
  return loadDependency('jszip', jszipVendor, 'loadAsync', 'JSZip');
}

export const LOCAL_DIARY_KEY_SECRET = 'local-development-only';

function keyFromSecret(secret) {
  return crypto.createHash('sha256').update(String(secret || '')).digest();
}

function diaryKeySecret() {
  return process.env.DIARY_DATA_KEY ||
    (isProduction() ? adminBootstrap.diaryKey : LOCAL_DIARY_KEY_SECRET);
}

function diaryKey() {
  return keyFromSecret(diaryKeySecret());
}

export function encryptText(plain) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', diaryKey(), iv);
  const data = Buffer.concat([cipher.update(String(plain || ''), 'utf8'), cipher.final()]);
  return {
    bodyCiphertext: data.toString('base64'),
    iv: iv.toString('base64'),
    authTag: cipher.getAuthTag().toString('base64'),
  };
}

/* Used once by the seed migration to rescue data written by the local preview
   key after an operator generates a fresh DIARY_DATA_KEY for self-hosting. */
export function decryptTextWithSecret(record, secret) {
  if (!record || !record.bodyCiphertext || !record.iv || !record.authTag) {
    return String(record?.body || '');
  }
  const decipher = crypto.createDecipheriv(
    'aes-256-gcm',
    keyFromSecret(secret),
    Buffer.from(record.iv, 'base64')
  );
  decipher.setAuthTag(Buffer.from(record.authTag, 'base64'));
  return Buffer.concat([
    decipher.update(Buffer.from(record.bodyCiphertext, 'base64')),
    decipher.final(),
  ]).toString('utf8');
}

export function decryptText(record) {
  if (!record || !record.bodyCiphertext || !record.iv || !record.authTag) {
    return String(record?.body || '');
  }
  try {
    return decryptTextWithSecret(record, diaryKeySecret());
  } catch (_) {
    // One stale entry must never abort an entire diary list/unlock response.
    // The seed migration re-encrypts local-preview data with the current key;
    // anything still undecryptable is shown without its body instead of 500ing.
    console.warn('[diary] entry could not be decrypted with the current key; body left empty');
    return '';
  }
}

export function publicPost(item, includeBody = false) {
  const out = {
    id: item.id,
    slug: item.slug,
    title: item.title,
    excerpt: item.excerpt,
    image: item.coverImage || item.image || '',
    date: item.publishedAt || item.createdAt || '',
    categories: item.categories || [],
    tags: item.tags || [],
    status: item.status,
  };
  if (includeBody) out.body = item.body || '';
  return out;
}

export function makeExcerpt(body, limit = 140) {
  const plain = cleanText(body, 200000)
    .replace(/```[\s\S]*?```/g, '')
    .replace(/[#>*_`\[\]]/g, '')
    .replace(/\s+/g, ' ');
  return plain.length > limit ? plain.slice(0, limit).trim() + '…' : plain;
}

export function mediaUrl(pathValue) {
  const encoded = encodeURIComponent(String(pathValue || ''));
  return `/.netlify/functions/api?route=${encodeURIComponent('media/serve')}&path=${encoded}`;
}

export function isSafeMediaPath(filePath) {
  const clean = String(filePath || '').replace(/\\/g, '/').replace(/^\/+/, '');
  return !!clean && !clean.includes('..') && !clean.includes(':') && /^uploads\//i.test(clean);
}
