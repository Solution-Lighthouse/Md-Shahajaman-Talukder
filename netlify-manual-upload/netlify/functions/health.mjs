/* Backend readiness check — returns no secrets. */
import { connectStore, kvGet, storeDiagnostics, storeMode } from './lib/store.mjs';
import {
  COLLECTIONS, adminConfigIssue, adminEnvConfig, adminSetupHint,
  bcryptHashLooksValid, isProduction, json,
} from './lib/util.mjs';

const APP_VERSION = '2026-11-30t';

export const handler = async (event) => {
  await connectStore(event);
  const admin = adminEnvConfig();
  const adminIssue = adminConfigIssue(admin);
  const adminLabel = admin.source === 'bootstrap'
    ? 'bundled bootstrap credentials (set environment variables to override)'
    : admin.source === 'environment'
      ? 'explicit environment variables (valid bcrypt hash)'
      : 'local development defaults';

  let storedAdmin = null;
  try {
    storedAdmin = await kvGet(COLLECTIONS.auth);
  } catch (_) { /* storage errors are reported by storeMode() below */ }
  const storedAdminOk = Boolean(
    storedAdmin?.username && bcryptHashLooksValid(storedAdmin?.passwordHash)
  );
  const adminSource = storedAdminOk
    ? (storedAdmin.source || 'stored')
    : (adminIssue ? 'missing' : admin.source);

  let mode;
  try {
    mode = await storeMode();
  } catch (error) {
    const diag = storeDiagnostics();
    return json(503, {
      ok: false,
      appVersion: APP_VERSION,
      mode: 'unavailable',
      storageError: diag.lastError || error.message,
      blobsContext: diag.blobsContext,
      checks: {
        storage: error.message,
        adminCredentials: adminIssue ? `MISSING/INVALID — ${adminIssue}` : adminLabel,
      },
      adminSetup: {
        required: isProduction() && !storedAdminOk && Boolean(adminIssue),
        source: adminSource,
        hint: adminSetupHint(),
      },
      message: process.env.SELF_HOSTED
        ? 'Backend storage is not available. Check DATA_DIR permissions or set DATABASE_URL, then restart the server.'
        : 'Backend storage is not available. Enable Netlify Blobs or set DATABASE_URL, then redeploy.',
    });
  }

  // Missing SESSION_SECRET / DIARY_DATA_KEY are covered by the same bundled
  // bootstrap in production, so a fresh deploy is ready without extra setup.
  const secretsReady = isProduction() ? admin.source !== 'missing' : true;
  const ready = isProduction() ? (!adminIssue && secretsReady) : true;
  const diag = storeDiagnostics();
  const storageError = !['blobs', 'postgres'].includes(mode) ? diag.lastError : '';
  const checks = {
    storage: mode,
    adminCredentials: adminIssue
      ? (storedAdminOk
        ? `stored admin configured; ${adminIssue}`
        : `MISSING/INVALID — ${adminIssue}`)
      : adminLabel,
    diaryKey: process.env.DIARY_DATA_KEY
      ? 'explicit environment key'
      : (isProduction() ? 'bundled bootstrap key' : 'local development fallback'),
    postgres: process.env.DATABASE_URL ? 'connected configuration' : 'not configured',
  };
  return json(200, {
    ok: ready,
    appVersion: APP_VERSION,
    mode,
    ...(storageError ? { storageError, blobsContext: diag.blobsContext } : {}),
    checks,
    adminSetup: {
      required: isProduction() && !storedAdminOk && Boolean(adminIssue),
      source: adminSource,
      hint: adminSetupHint(),
    },
    message:
      !ready && isProduction()
        ? 'Admin login is not configured. ' + adminSetupHint()
        : mode === 'postgres'
          ? 'Backend is using Postgres.'
          : mode === 'blobs'
            ? 'Backend is using Netlify Blobs — no database setup required.'
            : process.env.SELF_HOSTED
              ? 'Backend is using durable file storage in DATA_DIR. Back up that folder regularly (or set DATABASE_URL for Postgres).'
              : isProduction()
                ? 'Backend is using temporary local file storage. Enable Netlify Blobs or set DATABASE_URL for durable production storage.'
                : 'Backend is using local file storage (local preview only).',
  });
};
