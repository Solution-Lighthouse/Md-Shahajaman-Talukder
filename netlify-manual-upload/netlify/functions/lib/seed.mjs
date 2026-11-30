/* First-run seeding from the existing static files, so no content is lost. */

import fs from 'node:fs/promises';
import path from 'node:path';
import { kvGet, kvSet } from './store.mjs';
import {
  COLLECTIONS, encryptText, decryptTextWithSecret, getBcrypt, isProduction,
  makeExcerpt, nowIso, uid, cleanText, sha256, LOCAL_DIARY_KEY_SECRET,
  adminEnvConfig, adminConfigIssue, bcryptHashLooksValid
} from './util.mjs';

const root = process.cwd();

// Local-preview-only hash so the existing development credentials keep
// working offline. It is never used on Netlify/production: deployments must
// provide ADMIN_PASSWORD_HASH (and ADMIN_USERNAME) explicitly. Posts created
// in /control/ always get their own independent bcrypt hash.
export const LOCAL_DEV_ADMIN_HASH =
  '$2a$12$VXpvXnn2XZ2kPYVERnVc3OCAQ4eKiVFEAVMe3UBIhOoAFOEu.Q04W';

const DEFAULT_SETTINGS = {
  name: 'Md. Shahajaman Talukder',
  tagline: 'Web developer, lifelong learner, and someone who writes things down.',
  profession: 'Full-Stack Web Developer',
  education: 'BSc in Computer Science',
  address: 'Dhaka, Bangladesh',
  email: 'hello@example.com',
  phone: '+880 1XX XXX XXXX',
  profileImage: '',
  brandLogo: '',
  music: '',
  musicEnabled: false,
  musicVolume: 55,
  facebook: 'https://facebook.com/',
  twitter: 'https://twitter.com/',
  pinterest: 'https://pinterest.com/',
  linkedin: 'https://linkedin.com/',
  instagram: 'https://instagram.com/',
  whatsapp: 'https://wa.me/8801XXXXXXXXX',
  tiktok: 'https://tiktok.com/',
  favicon: '',
  siteTitle: 'Md. Shahajaman Talukder | Personal Website',
  description: 'Md. Shahajaman Talukder — professional personal website, public blog and private diary.',
  keywords: 'web developer, personal website, blog, diary, Shahajaman Talukder',
  footerText: 'Built with HTML, CSS & JavaScript. Content managed from the secure control panel.',
  theme: 'dark',
  language: 'en',
};

async function readJson(relative) {
  try {
    return JSON.parse(await fs.readFile(path.join(root, relative), 'utf8'));
  } catch (_) {
    return null;
  }
}

function parseFrontmatter(raw) {
  const match = String(raw || '').match(/^---\s*\r?\n([\s\S]*?)\r?\n---\s*\r?\n?([\s\S]*)$/);
  if (!match) return { data: {}, body: String(raw || '') };
  const data = {};
  match[1].split(/\r?\n/).forEach((line) => {
    const clean = line.trim();
    if (!clean || clean.startsWith('#')) return;
    const colon = clean.indexOf(':');
    if (colon < 0) return;
    let value = clean.slice(colon + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    data[clean.slice(0, colon).trim()] = value;
  });
  return { data, body: match[2] };
}

async function markdownPosts(folder) {
  try {
    const names = (await fs.readdir(path.join(root, folder))).filter((name) => /\.md$/i.test(name));
    const posts = [];
    for (const name of names) {
      const raw = await fs.readFile(path.join(root, folder, name), 'utf8');
      const parsed = parseFrontmatter(raw);
      posts.push({
        id: uid('post_'),
        slug: name.replace(/\.md$/i, ''),
        title: parsed.data.title || name.replace(/\.md$/i, ''),
        excerpt: parsed.data.excerpt || '',
        excerptIsExplicit: !!parsed.data.excerpt,
        coverImage: parsed.data.image || '',
        body: parsed.body,
        status: 'published',
        categories: parsed.data.categories ? String(parsed.data.categories).split(',').map((s) => s.trim()) : [],
        tags: parsed.data.tags ? String(parsed.data.tags).split(',').map((s) => s.trim()) : [],
        publishedAt: parsed.data.date || nowIso(),
        createdAt: nowIso(),
        updatedAt: nowIso(),
      });
    }
    return posts;
  } catch (_) {
    return [];
  }
}

async function seedOne(key, factory) {
  // A persisted marker distinguishes "never seeded" from "owner deleted
  // everything"; emptiness alone used to resurrect deleted content.
  const marker = 'seed:' + key + ':v1';
  if (await kvGet(marker)) return;
  const existing = await kvGet(key);
  if (Array.isArray(existing) ? existing.length : existing) {
    await kvSet(marker, true);
    return;
  }
  const value = await factory();
  if (Array.isArray(value) ? value.length : value) await kvSet(key, value);
  await kvSet(marker, true);
}

export async function ensureSeed() {
  await seedOne(COLLECTIONS.settings, async () => {
    const staticSettings = (await readJson('assets/site.json')) || {};
    return { ...DEFAULT_SETTINGS, ...staticSettings };
  });

  // Older stores predate the editable Information fields. Fill only the
  // missing keys so anything the owner already customised is preserved.
  const settings = await kvGet(COLLECTIONS.settings);
  if (settings && typeof settings === 'object' && !Array.isArray(settings)) {
    const merged = { ...DEFAULT_SETTINGS, ...settings };
    if (Object.keys(DEFAULT_SETTINGS).some((key) => !Object.prototype.hasOwnProperty.call(settings, key))) {
      await kvSet(COLLECTIONS.settings, merged);
    }
  }

  await seedOne(COLLECTIONS.blog, async () => {
    const staticPosts = (await readJson('assets/posts.json')) || [];
    if (Array.isArray(staticPosts) && staticPosts.length) {
      return staticPosts.map((post) => ({
        id: uid('post_'),
        slug: post.slug || 'post',
        title: cleanText(post.title, 200),
        excerpt: cleanText(post.excerpt || makeExcerpt(post.body), 500),
        coverImage: post.image || '',
        body: post.body || '',
        status: 'published',
        categories: [],
        tags: [],
        publishedAt: post.date || nowIso(),
        createdAt: nowIso(),
        updatedAt: nowIso(),
      }));
    }
    return markdownPosts('content/blog');
  });

  // A production deployment without DIARY_DATA_KEY cannot encrypt anything.
  // Leave legacy diary posts unseeded until the owner supplies the key; this
  // keeps the API available so health/login can report the missing secret
  // instead of throwing a 500 during first-run seeding.
  if (!isProduction() || process.env.DIARY_DATA_KEY) {
    await seedOne(COLLECTIONS.diary, async () => {
      const posts = await markdownPosts('content/personal');
      const bcrypt = await getBcrypt();
      const legacyHash = process.env.DIARY_PASSWORD
        ? bcrypt.hashSync(process.env.DIARY_PASSWORD, 12)
        : (isProduction() ? '' : LOCAL_DEV_ADMIN_HASH);
      return posts.map((post) => ({
        ...post,
        accessMode: 'password',
        // Legacy static diary posts stay locked until DIARY_PASSWORD or the
        // owner-managed shared diary password is configured. Posts created in
        // /control/ always get their own independent hash instead.
        ...(legacyHash ? { passwordHash: legacyHash } : {}),
        ...encryptText(post.body),
        body: '',
      }));
    });
  }

  // One-time migration for stores seeded by an earlier version.
  const diaries = await kvGet(COLLECTIONS.diary);
  if (Array.isArray(diaries)) {
    const bcrypt = await getBcrypt();
    const legacyHash = process.env.DIARY_PASSWORD
      ? bcrypt.hashSync(process.env.DIARY_PASSWORD, 12)
      : (isProduction() ? '' : LOCAL_DEV_ADMIN_HASH);
    let changed = false;
    for (const post of diaries) {
      // Posts written in /control/ may intentionally have no password: the
      // owner adds the single diary password later. Never touch those.
      if (post.accessMode !== 'password' || post.ownerCreated) continue;
      // An older production store may still carry the public local hash.
      // It must never unlock live diary content: replace it with the configured
      // DIARY_PASSWORD hash, or clear it until the owner sets a new password.
      if (post.passwordHash === LOCAL_DEV_ADMIN_HASH && isProduction()) {
        if (legacyHash) post.passwordHash = legacyHash;
        else delete post.passwordHash;
        changed = true;
      } else if (legacyHash && !post.passwordHash) {
        post.passwordHash = legacyHash;
        changed = true;
      }

      // A self-hosted install generates a fresh DIARY_DATA_KEY. Re-encrypt any
      // entry still sealed with the local-preview key so no diary is lost.
      if (post.bodyCiphertext && post.iv && post.authTag) {
        let currentKeyWorks = false;
        try {
          decryptTextWithSecret(post, process.env.DIARY_DATA_KEY || LOCAL_DIARY_KEY_SECRET);
          currentKeyWorks = true;
        } catch (_) { /* current key does not match */ }
        if (!currentKeyWorks) {
          try {
            const plain = decryptTextWithSecret(post, LOCAL_DIARY_KEY_SECRET);
            Object.assign(post, encryptText(plain));
            changed = true;
          } catch (_) { /* unknown key: leave the entry untouched */ }
        }
      }
    }
    if (changed) await kvSet(COLLECTIONS.diary, diaries);
  }

  const defaultAuth = () => {
    const env = adminEnvConfig();
    if (isProduction()) {
      // An invalid hash is never treated as a working credential. health.mjs
      // and /control/ will report the exact missing/invalid variable.
      return adminConfigIssue(env)
        ? { username: '', passwordHash: '', updatedAt: nowIso() }
        : { ...env, source: env.source || 'environment', updatedAt: nowIso() };
    }
    return {
      username: env.username || 'shahajaman0.2',
      passwordHash: env.passwordHash || LOCAL_DEV_ADMIN_HASH,
      source: env.username && env.passwordHash ? 'environment' : 'local-default',
      updatedAt: nowIso(),
    };
  };
  await seedOne(COLLECTIONS.auth, defaultAuth);
  let auth = await kvGet(COLLECTIONS.auth);
  if (!auth || !auth.username || !bcryptHashLooksValid(auth.passwordHash)) {
    auth = defaultAuth();
    await kvSet(COLLECTIONS.auth, auth);
  }
  // A store seeded by an older build may still hold the public local hash.
  // In production that is not a valid credential: replace it with the
  // environment variables or the bundled bootstrap credentials.
  const envForRepair = adminEnvConfig();
  if (isProduction() && (
    auth?.passwordHash === LOCAL_DEV_ADMIN_HASH ||
    (auth?.source === 'bootstrap' && envForRepair.source === 'environment')
  )) {
    const env = envForRepair;
    auth = {
      ...auth,
      username: env.username || auth.username,
      passwordHash: env.passwordHash,
      source: env.source || 'environment',
      updatedAt: nowIso(),
    };
    await kvSet(COLLECTIONS.auth, auth);
  }
  // Self-hosted installs keep .env as the source of truth. This also repairs a
  // store carried over from local preview, where the test credentials would
  // otherwise keep working and block the owner's configured login.
  if (process.env.SELF_HOSTED && process.env.ADMIN_USERNAME && process.env.ADMIN_PASSWORD_HASH) {
    const configured = {
      username: cleanText(process.env.ADMIN_USERNAME, 64),
      passwordHash: cleanText(process.env.ADMIN_PASSWORD_HASH, 200),
      source: 'environment',
      updatedAt: nowIso(),
    };
    const marker = 'seed:selfhost-auth:' + sha256(configured.username + '|' + configured.passwordHash);
    if (!(await kvGet(marker))) {
      auth = configured;
      await kvSet(COLLECTIONS.auth, auth);
      await kvSet(marker, true);
    }
  }

  // One owner-managed password unlocks the whole diary. No password is seeded:
  // entries stay hidden until the owner sets one in /control/.
  await seedOne(COLLECTIONS.diaryAccess, () => ({}));
  // Owner-written note that becomes public at a fixed future time. Kept out of
  // portable backups so restoring an old snapshot cannot move the reveal back.
  await seedOne(COLLECTIONS.timedReveal, () => ({}));

  for (const key of [
    COLLECTIONS.sessions,
    COLLECTIONS.attempts,
    COLLECTIONS.requests,
    COLLECTIONS.visitors,
    COLLECTIONS.contacts,
    COLLECTIONS.media,
    COLLECTIONS.activity,
    COLLECTIONS.backups,
    COLLECTIONS.visitorEvents,
    COLLECTIONS.visitorDaily,
  ]) {
    await seedOne(key, () => []);
  }
}

export { DEFAULT_SETTINGS };
