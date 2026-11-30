/*
 * Build step — generates all static data from Markdown + site settings.
 *
 *   assets/posts.json    → public blog (plain, visible to everyone)
 *   assets/site.json     → public site settings (no secrets)
 *   assets/private.json  → ENCRYPTED personal diary, unlocked by password
 *
 * The diary is encrypted with AES-256-GCM. The key is derived from the
 * DIARY_PASSWORD environment variable via PBKDF2 (600k iterations). No
 * password value is stored in the repository or written to a public file.
 *
 * No dependencies. Node 18+ (Netlify is pinned to 20 in netlify.toml).
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const root = process.cwd();
const blogDir = path.join(root, 'content', 'blog');
const personalDir = path.join(root, 'content', 'personal');
const outDir = path.join(root, 'assets');

/* ---------------------------------------------------------
   Parsers
   --------------------------------------------------------- */
function parseFrontmatter(raw) {
  const match = raw.match(/^---\s*\r?\n([\s\S]*?)\r?\n---\s*\r?\n?([\s\S]*)$/);
  if (!match) return { data: {}, body: raw };

  const data = {};
  match[1].split(/\r?\n/).forEach((line) => {
    const clean = line.trim();
    if (!clean || clean.startsWith('#')) return;
    const colon = clean.indexOf(':');
    if (colon < 0) return;
    const key = clean.slice(0, colon).trim();
    let value = clean.slice(colon + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) ||
        (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    data[key] = value;
  });
  return { data, body: match[2] };
}

function parseSimpleYaml(raw) {
  const data = {};
  String(raw || '').split(/\r?\n/).forEach((line) => {
    const clean = line.trim();
    if (!clean || clean.startsWith('#')) return;
    const colon = clean.indexOf(':');
    if (colon < 0) return;
    const key = clean.slice(0, colon).trim();
    let value = clean.slice(colon + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) ||
        (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    data[key] = value;
  });
  return data;
}

/* Public settings are written from an allowlist that mirrors the API. Copying
   every key from a legacy/flat site.yml could publish a stray secret. */
const PUBLIC_SETTING_KEYS = new Set([
  'name', 'tagline', 'profession', 'education', 'address', 'email', 'phone',
  'infoTitle', 'infoLabelName', 'infoLabelProfession', 'infoLabelEducation',
  'infoLabelAddress', 'infoLabelEmail', 'infoLabelPhone', 'skillsTitle', 'aboutBio',
  'skills', 'loaderName', 'loaderWelcome', 'loaderLoading', 'infoRows',
  'siteTitle', 'description', 'keywords', 'footerText',
  'profileImage', 'brandLogo', 'favicon', 'music', 'musicEnabled', 'musicVolume',
  'facebook', 'twitter', 'pinterest', 'linkedin', 'instagram', 'whatsapp', 'tiktok',
  'theme', 'language',
]);
const PUBLIC_SETTING_URL_KEYS = new Set([
  'profileImage', 'brandLogo', 'favicon', 'music',
  'facebook', 'twitter', 'pinterest', 'linkedin', 'instagram', 'whatsapp', 'tiktok',
]);

function staticSafeUrl(value) {
  const clean = String(value || '').trim().replace(/\\/g, '/');
  if (/^\/\//.test(clean)) return '#';
  return /^(https?:\/\/|mailto:|\/(?!\/)|#|\.\/|\.\.\/)/i.test(clean) ? clean : '#';
}

function makeExcerpt(body, limit) {
  const plain = body
    .replace(/```[\s\S]*?```/g, '')
    .replace(/[#>*_`\[\]]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  return plain.length > limit ? plain.slice(0, limit).trim() + '…' : plain;
}

/* ---------------------------------------------------------
   Defaults
   --------------------------------------------------------- */
const DEFAULT_SITE = {
  name: 'Md. Shahajaman Talukder',
  tagline: 'Web developer, lifelong learner, and someone who writes things down.',
  profession: 'Full-Stack Web Developer',
  education: 'BSc in Computer Science',
  address: 'Dhaka, Bangladesh',
  email: 'hello@example.com',
  phone: '+880 1XX XXX XXXX',
  siteTitle: 'Md. Shahajaman Talukder | Personal Website',
  description: 'Md. Shahajaman Talukder — professional personal website, public blog and private diary.',
  keywords: 'personal website, web developer, public blog, private diary',
  footerText: 'Built with HTML, CSS & JavaScript. Content managed from the secure control panel.',
  loaderName: '',
  loaderWelcome: 'WELCOME TO MY WEBSITE',
  loaderLoading: 'LOADING',
  infoRows: [],
  profileImage: '',
  brandLogo: '',
  favicon: '',
  music: '',
  musicEnabled: 'false',
  musicVolume: '55',
  facebook: 'https://facebook.com/',
  twitter: 'https://twitter.com/',
  pinterest: 'https://pinterest.com/',
  linkedin: 'https://linkedin.com/',
  instagram: 'https://instagram.com/',
  whatsapp: 'https://wa.me/8801XXXXXXXXX',
  tiktok: 'https://tiktok.com/'
};

/* ---------------------------------------------------------
   Read collections
   --------------------------------------------------------- */
function readMarkdownFolder(dir) {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir)
    .filter((name) => name.toLowerCase().endsWith('.md'))
    .sort()
    .map((filename) => {
      const raw = fs.readFileSync(path.join(dir, filename), 'utf8');
      const parsed = parseFrontmatter(raw);
      return {
        slug: filename.replace(/\.md$/i, ''),
        title: parsed.data.title || filename.replace(/\.md$/i, ''),
        date: parsed.data.date || '',
        excerpt: parsed.data.excerpt || makeExcerpt(parsed.body, 140),
        image: parsed.data.image || '',
        body: parsed.body
      };
    })
    .sort((a, b) => String(b.date).localeCompare(String(a.date)));
}

/* ---------------------------------------------------------
   Encrypt the private diary so it is safe in a static CDN
   --------------------------------------------------------- */
function encryptDiary(posts, password) {
  if (!password) return null;

  const salt = crypto.randomBytes(16);
  const iv = crypto.randomBytes(12);
  const key = crypto.pbkdf2Sync(String(password), salt, 600000, 32, 'sha256');

  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const plaintext = Buffer.from(JSON.stringify(posts), 'utf8');
  const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();

  return {
    v: 2,
    salt: salt.toString('base64'),
    iv: iv.toString('base64'),
    data: encrypted.toString('base64'),
    tag: tag.toString('base64')
  };
}

/* ---------------------------------------------------------
   Main
   --------------------------------------------------------- */
// Netlify exposes the live site URL as an env var at build time.
// Keep Decap CMS pointing at the real site without manual edits.
function syncAdminSiteUrl() {
  // Only rewrite the tracked config on Netlify, where the checkout is ephemeral.
  // Local builds leave the source file untouched.
  if (!process.env.NETLIFY) return null;
  const siteUrl = process.env.URL || process.env.DEPLOY_PRIME_URL;
  if (!siteUrl) return null;

  const configFile = path.join(root, 'admin', 'config.yml');
  if (!fs.existsSync(configFile)) return null;

  const original = fs.readFileSync(configFile, 'utf8');
  const updated = original
    .replace(/^site_url:\s*.*$/m, () => `site_url: ${siteUrl}`)
    .replace(/^display_url:\s*.*$/m, () => `display_url: ${siteUrl}`);

  if (updated !== original) fs.writeFileSync(configFile, updated, 'utf8');
  return siteUrl;
}

function main() {
  fs.mkdirSync(outDir, { recursive: true });

  const adminUrl = syncAdminSiteUrl();

  // Public blog — plain JSON, safe to expose.
  const posts = readMarkdownFolder(blogDir);
  fs.writeFileSync(path.join(outDir, 'posts.json'), JSON.stringify(posts, null, 2), 'utf8');

  // Site settings — editable from /admin → Site Settings.
  const settingsFile = path.join(root, 'content', 'settings', 'site.yml');
  const settings = Object.assign({}, DEFAULT_SITE);
  if (fs.existsSync(settingsFile)) {
    Object.assign(settings, parseSimpleYaml(fs.readFileSync(settingsFile, 'utf8')));
  }

  // YAML values arrive as strings from the simple parser — normalise them.
  settings.musicEnabled = settings.musicEnabled === true || settings.musicEnabled === 'true';
  const volume = Number(settings.musicVolume);
  settings.musicVolume = Number.isFinite(volume) ? Math.min(100, Math.max(0, volume)) : 55;
  // site.yml is a flat key/value file: extra information rows are stored as a
  // JSON string there, so convert them back into an array for the public file.
  if (typeof settings.infoRows === 'string') {
    try {
      const parsed = JSON.parse(settings.infoRows);
      settings.infoRows = Array.isArray(parsed) ? parsed.slice(0, 30) : [];
    } catch (_) {
      settings.infoRows = [];
    }
  }
  if (!Array.isArray(settings.infoRows)) settings.infoRows = [];
  // Legacy Decap writes skills as a YAML list the flat parser cannot read, or
  // as an empty/JSON string. Keep it out of site.json unless it is a real
  // array so static Skills markup is not wiped by an empty value.
  if (typeof settings.skills === 'string') {
    try {
      const parsed = JSON.parse(settings.skills);
      if (Array.isArray(parsed)) settings.skills = parsed;
      else delete settings.skills;
    } catch (_) {
      delete settings.skills;
    }
  }
  if (!Array.isArray(settings.skills)) delete settings.skills;
  // An empty list means "no override": keep the static Skills markup instead
  // of publishing an empty array that would erase it.
  if (Array.isArray(settings.skills) && settings.skills.length === 0) delete settings.skills;

  // Allowlist only known public keys. A denylist cannot catch every secret
  // name (DATABASE_URL, client_id, etc.) that a legacy edit might introduce.
  const publicSettings = {};
  Object.keys(settings).forEach((key) => {
    if (!PUBLIC_SETTING_KEYS.has(key)) return;
    let value = settings[key];
    if (PUBLIC_SETTING_URL_KEYS.has(key)) value = staticSafeUrl(value);
    if (key === 'infoRows' && Array.isArray(value)) {
      value = value.slice(0, 30).map((row) => ({
        label: String(row?.label ?? '').trim().slice(0, 80),
        value: String(row?.value ?? '').trim().slice(0, 300),
        url: staticSafeUrl(row?.url),
      })).filter((row) => row.label || row.value);
    }
    if (key === 'skills' && Array.isArray(value)) {
      value = value.slice(0, 30).map((skill) => ({
        label: String(skill?.label ?? '').trim().slice(0, 80),
        level: Math.min(100, Math.max(0, Number(skill?.level) || 0)),
      })).filter((skill) => skill.label);
    }
    publicSettings[key] = value;
  });
  fs.writeFileSync(path.join(outDir, 'site.json'), JSON.stringify(publicSettings, null, 2), 'utf8');

  // Private diary — encrypted with DIARY_PASSWORD from the environment.
  // No password value is stored in content/settings/site.yml or in this repo.
  const privatePosts = readMarkdownFolder(personalDir);
  // A missing password must never break the deploy: publish a locked diary
  // payload instead and let the owner set the password in Netlify env vars or
  // in /control/ afterwards. The frontend and API both treat locked payloads
  // as "no password configured", so no private text is ever exposed.
  if (process.env.NETLIFY && !process.env.DIARY_PASSWORD) {
    console.warn('[build-posts] DIARY_PASSWORD not set — static diary stays locked. Set it in Netlify env vars or /control/ to enable it.');
  }
  const diaryPassword = process.env.DIARY_PASSWORD || '';
  const encrypted = encryptDiary(privatePosts, diaryPassword);
  const privatePayload = encrypted || {
    v: 1,
    salt: '',
    iv: '',
    data: Buffer.from('[]', 'utf8').toString('base64'),
    tag: '',
    locked: true
  };
  fs.writeFileSync(path.join(outDir, 'private.json'), JSON.stringify(privatePayload, null, 2), 'utf8');

  console.log('[build-posts] admin site_url: ' + (adminUrl || 'placeholder (set on Netlify build)'));
  console.log('[build-posts] wrote ' + posts.length + ' public post(s)');
  console.log('[build-posts] wrote ' + privatePosts.length + ' encrypted private post(s)');
  console.log('[build-posts] diary password source: ' + (process.env.DIARY_PASSWORD ? 'environment variable' : 'none (static diary stays locked)'));
  console.log('[build-posts] diary protection: ' + (encrypted ? 'ENABLED' : 'DISABLED (no password set)'));
}

main();
