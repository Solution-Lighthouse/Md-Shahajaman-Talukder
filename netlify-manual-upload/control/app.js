/* =========================================================
   ST. CONTROL — vanilla SPA client for the Netlify Function API
   No build step. Every write goes through the API.
   ========================================================= */

'use strict';

// All environments intentionally use the same function path.
const API = '/.netlify/functions/api';

const CHUNK_BYTES = 3 * 1024 * 1024; // ~4 MB base64, safely below common function payload limits.
const MAX_UPLOAD_BYTES = 240 * 1024 * 1024;
const SECTION_TITLES = {
  dashboard: 'Dashboard',
  site: 'Site settings',
  blog: 'Blog',
  diary: 'Diary',
  contact: 'Contact',
  media: 'Media',
  backups: 'Backups',
  security: 'Security'
};

const CONTACT_STATUSES = ['new', 'read', 'replied', 'archived'];

const state = {
  session: { authenticated: false, username: '', csrfToken: '', expiresAt: '' },
  activeSection: 'dashboard',
  navToken: 0,
  settings: null,
  media: [],
  mediaPosts: [],
  blogs: [],
  diaries: [],
  diaryAccess: { hasPassword: false },
  timedReveal: null,
  requests: [],
  visitors: [],
  contacts: [],
  backups: [],
  dashboard: null,
  diaryTab: 'posts',
  pendingRestore: null,
  restorePreview: null
};

let diaryPanelTimerTick = 0;

const $ = (selector, root = document) => root.querySelector(selector);
const $$ = (selector, root = document) => Array.from(root.querySelectorAll(selector));

/* ------------------------------------------------------------------ *
 * Utilities
 * ------------------------------------------------------------------ */

function esc(value) {
  return String(value ?? '').replace(/[&<>"']/g, (ch) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  })[ch]);
}

function safeUrl(value) {
  const raw = String(value ?? '').trim();
  if (!raw) return '';
  // Match the public allow-list: no protocol-relative, data: or blob: URLs.
  const normalized = raw.replace(/\\/g, '/');
  if (/^\/\//.test(normalized)) return '';
  if (/^(https?:\/\/|mailto:|\/(?!\/)|#|\.\/|\.\.\/)/i.test(normalized)) return normalized;
  return '';
}

function uuid() {
  if (globalThis.crypto && typeof globalThis.crypto.randomUUID === 'function') return globalThis.crypto.randomUUID();
  return 'u-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 12);
}

function titleCase(value) {
  const text = String(value ?? '');
  return text ? text.charAt(0).toUpperCase() + text.slice(1) : '';
}

function statusClass(value) {
  return 'status-' + String(value ?? '').toLowerCase().replace(/[^a-z0-9-]/g, '');
}

function normStatus(value) {
  return String(value ?? 'draft').toLowerCase().replace(/\s+/g, '-');
}

function toList(value) {
  if (Array.isArray(value)) return value.map((v) => String(v).trim()).filter(Boolean);
  return String(value ?? '').split(',').map((v) => v.trim()).filter(Boolean);
}

function slugify(value) {
  return String(value ?? '')
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9\u00c0-\uffff]+/gi, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80) || 'untitled';
}

function displayValue(value) {
  if (value === null || value === undefined || value === '') return '—';
  if (typeof value === 'object') return value.label || value.status || value.message || value.name || 'Ready';
  return String(value);
}

function formatNumber(value) {
  const num = Number(value);
  if (!Number.isFinite(num)) return '—';
  return num.toLocaleString();
}

function formatBytes(value) {
  const num = Number(value);
  if (!Number.isFinite(num) || num < 0) return '—';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let size = num;
  let index = 0;
  while (size >= 1024 && index < units.length - 1) {
    size /= 1024;
    index += 1;
  }
  const rounded = index === 0 || size >= 10 ? Math.round(size) : size.toFixed(1);
  return `${rounded} ${units[index]}`;
}

function formatDate(value, withTime = false) {
  if (!value) return '—';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '—';
  const base = date.toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: '2-digit' });
  if (!withTime) return base;
  return `${base}, ${date.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })}`;
}

function toLocalInput(value) {
  if (!value) return '';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  const shifted = new Date(date.getTime() - date.getTimezoneOffset() * 60000);
  return shifted.toISOString().slice(0, 16);
}

function fromInputDate(value) {
  if (!value) return '';
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? '' : date.toISOString();
}

const IMAGE_EXT = /\.(png|jpe?g|gif|webp|svg|avif|ico|bmp)(\?|$)/i;
const AUDIO_EXT = /\.(mp3|wav|ogg|oga|m4a|aac|flac|opus)(\?|$)/i;
const VIDEO_EXT = /\.(mp4|m4v|webm|ogv|mov)(\?|$)/i;

function detectKind(file) {
  const mime = String(file?.type || '').toLowerCase();
  const name = String(file?.name || file?.path || '');
  if (mime.startsWith('image/') || IMAGE_EXT.test(name)) return 'image';
  if (mime.startsWith('video/') || VIDEO_EXT.test(name)) return 'video';
  if (mime.startsWith('audio/') || AUDIO_EXT.test(name)) return 'audio';
  return 'file';
}

function mediaKindOf(item) {
  const mime = String(item?.mime || '').toLowerCase();
  const path = String(item?.path || item?.publicPath || item?.url || '');
  if (mime.startsWith('video/') || VIDEO_EXT.test(path)) return 'video';
  if (mime.startsWith('image/') || IMAGE_EXT.test(path)) return 'image';
  if (mime.startsWith('audio/') || AUDIO_EXT.test(path)) return 'audio';
  const kind = String(item?.kind || '');
  return ['image', 'audio', 'video'].includes(kind) ? kind : 'file';
}

function mediaMatchesKind(item, kind) {
  if (!kind || kind === 'auto') return true;
  return mediaKindOf(item) === kind;
}

function youtubeVideoId(value) {
  try {
    const url = new URL(String(value || '').trim());
    const host = url.hostname.toLowerCase().replace(/^www\./, '');
    let id = '';
    if (host === 'youtu.be') {
      id = url.pathname.split('/').filter(Boolean)[0] || '';
    } else if (
      host === 'youtube.com' || host === 'm.youtube.com' ||
      host === 'music.youtube.com' || host === 'youtube-nocookie.com'
    ) {
      id = url.searchParams.get('v') || '';
      if (!id) {
        const parts = url.pathname.split('/').filter(Boolean);
        const marker = parts.findIndex((part) => ['embed', 'shorts', 'live'].includes(part));
        id = marker >= 0 ? (parts[marker + 1] || '') : '';
      }
    }
    id = id.replace(/[^A-Za-z0-9_-]/g, '');
    return /^[A-Za-z0-9_-]{11}$/.test(id) ? id : '';
  } catch (_) {
    return '';
  }
}

function isExternalAudioUrl(value) {
  const clean = safeUrl(value);
  if (!/^https?:\/\//i.test(clean)) return false;
  if (youtubeVideoId(clean)) return true;
  try {
    const url = new URL(clean);
    return AUDIO_EXT.test(url.pathname + url.search);
  } catch (_) {
    return AUDIO_EXT.test(clean);
  }
}

function blobToBase64(blob) {
  if (typeof blob.arrayBuffer === 'function') {
    return blob.arrayBuffer().then((buffer) => {
      const bytes = new Uint8Array(buffer);
      let binary = '';
      const step = 0x8000;
      for (let i = 0; i < bytes.length; i += step) {
        binary += String.fromCharCode.apply(null, bytes.subarray(i, i + step));
      }
      return btoa(binary);
    });
  }
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || '').split(',')[1] || '');
    reader.onerror = () => reject(new Error('Could not read the selected file.'));
    reader.readAsDataURL(blob);
  });
}

function mediaPublicUrl(item) {
  return String(item?.publicPath || item?.url || item?.path || '');
}

function mediaPreviewUrl(item) {
  return String(item?.url || item?.publicPath || item?.path || '');
}

function emptyState(message) {
  return `<p class="empty-note">${esc(message)}</p>`;
}

/* ------------------------------------------------------------------ *
 * API + feedback
 * ------------------------------------------------------------------ */

class ApiError extends Error {
  constructor(message, status = 0) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
  }
}

async function api(route, options = {}, allowSessionRetry = true) {
  const method = String(options.method || 'GET').toUpperCase();
  const url = new URL(API, location.href);
  url.searchParams.set('route', route);
  Object.entries(options.params || {}).forEach(([key, value]) => {
    if (value !== undefined && value !== null && value !== '') url.searchParams.set(key, String(value));
  });

  const headers = { Accept: 'application/json' };
  if (options.body !== undefined) headers['Content-Type'] = 'application/json';
  if (method !== 'GET' && route !== 'auth/login' && state.session.csrfToken) {
    headers['x-csrf-token'] = state.session.csrfToken;
  }

  let response;
  // GET calls are idempotent, so retry them briefly if the backend is momentarily
  // unreachable (e.g. a local dev server restarting). Mutations are never retried
  // to avoid accidentally submitting twice.
  const attempts = method === 'GET' ? 3 : 1;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      response = await fetch(url.toString(), {
        method,
        headers,
        credentials: 'include',
        cache: 'no-store',
        body: options.body === undefined ? undefined : JSON.stringify(options.body)
      });
      break;
    } catch (error) {
      if (attempt === attempts - 1) {
        throw new ApiError('Unable to reach the API. Check your connection and try again.', 0);
      }
      await new Promise((resolve) => setTimeout(resolve, 250 * (attempt + 1)));
    }
  }

  let data;
  try {
    data = await response.json();
  } catch (error) {
    throw new ApiError('The API returned an unreadable response.', response.status);
  }

  if (!response.ok || data.ok === false) {
    let message = data.error || data.message || data.detail || `Request failed (${response.status}).`;
    if (response.status === 503) message += ' See /.netlify/functions/health for setup details.';
    if (response.status === 401 && !['auth/login', 'auth/session', 'auth/change-credentials'].includes(route)) {
      // A freshly issued cookie can be briefly unavailable to the next GET on
      // some CDNs. Confirm the session, then retry once before logging out.
      if (allowSessionRetry && method === 'GET') {
        try {
          const check = await api('auth/session', { method: 'GET' }, false);
          if (check.authenticated) return api(route, options, false);
        } catch (_) { /* fall through to session loss */ }
      }
      handleSessionLoss('Your session expired. Please sign in again.');
    }
    throw new ApiError(message, response.status);
  }
  return data;
}

function toast(message, type = 'success') {
  const host = $('#toastHost');
  if (!host) return;
  const node = document.createElement('div');
  node.className = `toast toast-${type}`;
  node.textContent = String(message);
  host.appendChild(node);
  window.setTimeout(() => {
    node.style.opacity = '0';
    node.style.transform = 'translateX(14px)';
    window.setTimeout(() => node.remove(), 220);
  }, 3600);
}

function showInline(element, message, kind = 'error') {
  if (!element) return;
  element.textContent = String(message);
  element.className = kind === 'success' ? 'inline-status' : element.id === 'globalError' ? 'global-error' : 'inline-error';
  element.hidden = false;
}

function clearInline(element) {
  if (!element) return;
  element.textContent = '';
  element.hidden = true;
}

function showError(error, inline) {
  const message = error instanceof Error ? error.message : String(error);
  toast(message, 'error');
  showInline(inline, message, 'error');
}

async function runButton(button, task, inline) {
  if (!button || button.disabled) return;
  const label = button.innerHTML;
  button.disabled = true;
  button.classList.add('is-working');
  try {
    return await task();
  } catch (error) {
    showError(error, inline);
  } finally {
    if (button.isConnected) {
      button.disabled = false;
      button.classList.remove('is-working');
      button.innerHTML = label;
    }
  }
}

async function runControl(control, task, inline) {
  if (!control || control.disabled) return;
  control.disabled = true;
  control.classList.add('is-working');
  try {
    return await task();
  } catch (error) {
    showError(error, inline);
  } finally {
    if (control.isConnected) {
      control.disabled = false;
      control.classList.remove('is-working');
    }
  }
}

const CONTROL_FOCUSABLE = 'a[href], button:not([disabled]), input:not([disabled]), textarea:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])';
let activeControlModal = null;
const controlModalState = new WeakMap();

/* One small dialog utility shared by the confirm and rich-editor dialogs:
   focus trap, background isolation and focus restoration. */
function openControlModal(modal, focusEl) {
  if (!modal) return;
  if (activeControlModal && activeControlModal !== modal) closeControlModal(activeControlModal, true);
  const ignored = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'SVG']);
  const snapshot = Array.from(document.body.children)
    .filter((element) => element !== modal && element.id !== 'toastHost' && !ignored.has(element.tagName))
    .map((element) => ({
      element,
      inert: element.inert === true,
      hadAriaHidden: element.hasAttribute('aria-hidden'),
      ariaHidden: element.getAttribute('aria-hidden')
    }));
  snapshot.forEach(({ element }) => {
    element.inert = true;
    if (!element.hasAttribute('aria-hidden')) element.setAttribute('aria-hidden', 'true');
  });
  controlModalState.set(modal, { snapshot, previousFocus: document.activeElement });
  activeControlModal = modal;
  modal.hidden = false;
  modal.setAttribute('aria-hidden', 'false');
  const target = focusEl || modal.querySelector(CONTROL_FOCUSABLE);
  if (target && typeof target.focus === 'function') target.focus();
}

function closeControlModal(modal, skipFocus = false) {
  if (!modal || (activeControlModal && activeControlModal !== modal)) return;
  const saved = controlModalState.get(modal);
  if (saved) {
    saved.snapshot.forEach(({ element, inert, hadAriaHidden, ariaHidden }) => {
      element.inert = inert;
      if (hadAriaHidden) element.setAttribute('aria-hidden', ariaHidden);
      else element.removeAttribute('aria-hidden');
    });
  }
  modal.hidden = true;
  modal.setAttribute('aria-hidden', 'true');
  if (activeControlModal === modal) activeControlModal = null;
  controlModalState.delete(modal);
  if (!skipFocus && saved?.previousFocus?.isConnected) saved.previousFocus.focus();
}

document.addEventListener('keydown', (event) => {
  if (!activeControlModal || event.key !== 'Tab') return;
  const items = Array.from(activeControlModal.querySelectorAll(CONTROL_FOCUSABLE))
    .filter((element) => !element.hidden && element.offsetParent !== null);
  if (!items.length) { event.preventDefault(); return; }
  const first = items[0];
  const last = items[items.length - 1];
  if (event.shiftKey && document.activeElement === first) {
    event.preventDefault();
    last.focus();
  } else if (!event.shiftKey && document.activeElement === last) {
    event.preventDefault();
    first.focus();
  }
});

function confirmAction(title, message, confirmLabel = 'Confirm', danger = true) {
  return new Promise((resolve) => {
    const modal = $('#confirmModal');
    const titleNode = $('#confirmTitle');
    const messageNode = $('#confirmMessage');
    const ok = $('#confirmOk');
    const cancel = $('#confirmCancel');
    titleNode.textContent = title;
    messageNode.textContent = message;
    ok.textContent = confirmLabel;
    ok.className = `btn ${danger ? 'btn-danger' : 'btn-gold'}`;

    const finish = (value) => {
      closeControlModal(modal);
      ok.onclick = null;
      cancel.onclick = null;
      modal.onclick = null;
      document.removeEventListener('keydown', onKey);
      resolve(value);
    };
    const onKey = (event) => {
      if (event.key === 'Escape') { event.preventDefault(); finish(false); }
    };
    document.addEventListener('keydown', onKey);
    ok.onclick = () => finish(true);
    cancel.onclick = () => finish(false);
    modal.onclick = (event) => { if (event.target === modal) finish(false); };
    openControlModal(modal, ok);
  });
}

/* Small text prompt using the same focus-trapped dialog as confirmAction.
   window.prompt() is suppressed in some embedded browsers and cannot be
   validated before submit. */
function promptText(title, initial = '', confirmLabel = 'Save') {
  return new Promise((resolve) => {
    const modal = document.createElement('div');
    modal.className = 'modal';
    modal.setAttribute('role', 'dialog');
    modal.setAttribute('aria-modal', 'true');
    modal.setAttribute('aria-label', title);
    const card = document.createElement('div');
    card.className = 'modal-card';
    const heading = document.createElement('h3');
    heading.textContent = title;
    const input = document.createElement('input');
    input.type = 'text';
    input.maxLength = 200;
    input.value = String(initial || '');
    input.setAttribute('aria-label', title);
    const actions = document.createElement('div');
    actions.className = 'modal-actions';
    const cancel = document.createElement('button');
    cancel.type = 'button';
    cancel.className = 'btn';
    cancel.textContent = 'Cancel';
    const ok = document.createElement('button');
    ok.type = 'button';
    ok.className = 'btn btn-gold';
    ok.textContent = confirmLabel;
    actions.append(cancel, ok);
    card.append(heading, input, actions);
    modal.appendChild(card);
    document.body.appendChild(modal);

    const finish = (value) => {
      ok.onclick = null;
      cancel.onclick = null;
      modal.onclick = null;
      document.removeEventListener('keydown', onKey);
      closeControlModal(modal);
      modal.remove();
      resolve(value);
    };
    const onKey = (event) => {
      if (event.key === 'Escape') { event.preventDefault(); finish(null); }
      if (event.key === 'Enter') { event.preventDefault(); finish(input.value.trim()); }
    };
    document.addEventListener('keydown', onKey);
    ok.onclick = () => finish(input.value.trim());
    cancel.onclick = () => finish(null);
    modal.onclick = (event) => { if (event.target === modal) finish(null); };
    openControlModal(modal, input);
    input.select();
  });
}

/* ------------------------------------------------------------------ *
 * Session, boot + navigation
 * ------------------------------------------------------------------ */

function updateSessionUser() {
  const name = state.session.username || 'admin';
  const top = $('#sessionUser');
  const dash = $('#dashUsername');
  if (top) top.textContent = name;
  if (dash) dash.textContent = name;
}

function clearCaches() {
  state.settings = null;
  state.media = [];
  state.mediaPosts = [];
  state.blogs = [];
  state.diaries = [];
  state.requests = [];
  state.visitors = [];
  state.contacts = [];
  state.backups = [];
  state.dashboard = null;
  state.pendingRestore = null;
  state.restorePreview = null;
  const confirm = $('#restoreConfirm');
  if (confirm) confirm.disabled = true;
  const count = $('#requestCount');
  if (count) count.textContent = '0';
}

function showLogin(message = '') {
  $('#appShell').hidden = true;
  $('#loginScreen').hidden = false;
  $('#loginPassword').value = '';
  if (message) showInline($('#loginError'), message, 'error');
  else clearInline($('#loginError'));
  window.setTimeout(() => $('#loginUsername').focus(), 30);
}

function showApp() {
  $('#loginScreen').hidden = true;
  $('#appShell').hidden = false;
  updateSessionUser();
}

function handleSessionLoss(message) {
  state.session = { authenticated: false, username: '', csrfToken: '', expiresAt: '' };
  clearCaches();
  showLogin(message || 'Please sign in again to continue.');
}

async function refreshSession(silent = true) {
  const data = await api('auth/session', { method: 'GET' });
  state.session = {
    authenticated: Boolean(data.authenticated),
    username: data.username || '',
    csrfToken: data.csrfToken || '',
    expiresAt: data.expiresAt || state.session.expiresAt || ''
  };
  if (!silent && !state.session.authenticated) handleSessionLoss('Session is not authenticated.');
  return data;
}

// A 200 login response only proves the credentials were correct. The browser
// must also prove the new cookie is stored and accepted by the next function
// invocation before we claim the user is signed in. Retry briefly because a
// freshly issued cookie can be briefly unavailable at an edge.
async function confirmSessionAfterLogin() {
  let last = null;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      last = await api('auth/session', { method: 'GET' }, false);
      if (last.authenticated) return last;
    } catch (_) { /* retry below */ }
    if (attempt < 2) await new Promise((resolve) => setTimeout(resolve, 180 * (attempt + 1)));
  }
  throw new ApiError(
    'Signed in, but the session cookie was not accepted. Check the site URL and redeploy the latest files.',
    401
  );
}

function initialSection() {
  const hash = String(location.hash || '').replace(/^#/, '');
  return SECTION_TITLES[hash] ? hash : 'dashboard';
}

function navigate(section) {
  if (!SECTION_TITLES[section]) return;
  // A stale request from a previous section must never overwrite the current
  // one after the user has navigated again.
  const token = ++state.navToken;
  state.activeSection = section;
  $$('.side-nav [data-section]').forEach((button) => {
    button.classList.toggle('active', button.dataset.section === section);
  });
  $$('[data-panel]').forEach((panel) => {
    panel.hidden = panel.dataset.panel !== section;
  });
  $('#sectionTitle').textContent = SECTION_TITLES[section];
  clearInline($('#globalError'));
  try {
    history.replaceState(null, '', `#${section}`);
  } catch (error) {
    location.hash = section;
  }
  window.scrollTo({ top: 0, behavior: 'smooth' });
  loadSection(section, token);
}

function isCurrentSection(section, token) {
  return token === state.navToken && state.activeSection === section;
}

async function loadSection(section, token = state.navToken) {
  try {
    if (section === 'dashboard') await loadDashboard(token);
    if (section === 'site') await loadSettings(token);
    if (section === 'blog') await loadBlogList(token);
    if (section === 'diary') await loadDiarySection(state.diaryTab, token);
    if (section === 'contact') await loadContacts(token);
    if (section === 'media') await loadMedia(token);
    if (section === 'backups') await loadBackups(token);
    if (section === 'security') await refreshSession(true);
  } catch (error) {
    if (isCurrentSection(section, token)) showError(error, $('#globalError'));
  }
}

/* ------------------------------------------------------------------ *
 * Dashboard
 * ------------------------------------------------------------------ */

function normalizeRecent(recent) {
  if (!Array.isArray(recent)) return [];
  return recent.slice(-7).map((row, index) => {
    if (typeof row === 'number') return { label: `D${index + 1}`, value: row };
    if (!row || typeof row !== 'object') return { label: `D${index + 1}`, value: 0 };
    const raw = row.visitors ?? row.pageviews ?? row.views ?? row.count ?? row.value ?? row.total ?? 0;
    const value = Number(raw);
    return {
      label: String(row.label || row.date || row.day || row.name || `D${index + 1}`),
      value: Number.isFinite(value) ? value : 0
    };
  });
}

function renderChart(recent) {
  const host = $('#visitorChart');
  const rows = normalizeRecent(recent);
  if (!rows.length) {
    host.innerHTML = '<div class="chart-empty">No visitor data has been recorded yet.</div>';
    return;
  }
  const max = Math.max(1, ...rows.map((row) => row.value));
  host.innerHTML = rows.map((row) => {
    const height = Math.max(4, Math.round((row.value / max) * 100));
    const label = row.label.length > 10 ? `${row.label.slice(-5)}` : row.label;
    return `<div class="chart-col">
      <span class="chart-value">${esc(formatNumber(row.value))}</span>
      <div class="chart-track"><div class="chart-bar" style="height:${height}%"></div></div>
      <span class="chart-label" title="${esc(row.label)}">${esc(label)}</span>
    </div>`;
  }).join('');
}

function renderActivities(activities) {
  const host = $('#activityList');
  if (!Array.isArray(activities) || !activities.length) {
    host.innerHTML = emptyState('No recent activity. Your changes will appear here.');
    return;
  }
  host.innerHTML = activities.slice(0, 12).map((entry) => {
    if (typeof entry === 'string') {
      return `<div class="activity-row"><span class="activity-mark">•</span><div class="activity-copy"><strong>${esc(entry)}</strong></div><span class="activity-time">—</span></div>`;
    }
    const item = entry || {};
    const title = item.title || item.action || item.type || item.label || 'Activity';
    const detail = item.message || item.detail || item.description || '';
    const time = item.createdAt || item.timestamp || item.date || '';
    return `<div class="activity-row">
      <span class="activity-mark" aria-hidden="true">${esc(String(title).charAt(0).toUpperCase())}</span>
      <div class="activity-copy"><strong>${esc(title)}</strong><span>${esc(detail)}</span></div>
      <span class="activity-time">${esc(formatDate(time))}</span>
    </div>`;
  }).join('');
}

function renderDashboard(data) {
  const stats = [
    { label: 'Visitors', value: formatNumber(data.visitors) },
    { label: 'Pageviews', value: formatNumber(data.pageviews) },
    { label: 'Blog posts', value: formatNumber(data.blogPosts) },
    { label: 'Personal posts', value: formatNumber(data.personalPosts) },
    { label: 'Contact messages', value: formatNumber(data.contactMessages) },
    { label: 'Pending requests', value: formatNumber(data.pendingRequests) },
    { label: 'Backup status', value: displayValue(data.backupStatus), text: true },
    { label: 'Storage', value: data.storageLabel || formatBytes(data.storageBytes), text: true }
  ];
  $('#dashboardStats').innerHTML = stats.map((stat) => `<article class="stat-card">
    <p class="stat-label">${esc(stat.label)}</p>
    <p class="stat-value${stat.text ? ' is-text' : ''}">${esc(stat.value)}</p>
    <p class="stat-sub">${stat.text ? 'Current state' : 'Recorded by analytics'}</p>
  </article>`).join('');
  renderChart(data.recent);
  renderActivities(data.activities);
}

async function loadDashboard(token = state.navToken) {
  const data = await api('dashboard/get', { method: 'GET' });
  if (!isCurrentSection('dashboard', token)) return;
  state.dashboard = data.dashboard || {};
  updateSessionUser();
  renderDashboard(state.dashboard);
}

/* ------------------------------------------------------------------ *
 * Media pickers + chunked uploads
 * ------------------------------------------------------------------ */

async function ensureMedia() {
  if (state.media.length) return;
  const data = await api('media/list', { method: 'GET' });
  state.media = Array.isArray(data.items) ? data.items : [];
}

if (window.STEditor) {
  window.STEditor.init({
    getMedia: () => state.media,
    ensureMedia: () => ensureMedia(),
    toast: (message, type) => toast(message, type),
    openModal: (modal, focusEl) => openControlModal(modal, focusEl),
    closeModal: (modal) => closeControlModal(modal)
  });
}

function mediaPreviewHtml(url) {
  const clean = safeUrl(url);
  if (!clean) return '<span class="muted">No media selected</span>';
  if (youtubeVideoId(clean)) {
    return '<span class="field-hint">YouTube music link — plays through the background player.</span>';
  }
  const match = state.media.find((item) => mediaPublicUrl(item) === clean || mediaPreviewUrl(item) === clean);
  const matchedKind = match ? mediaKindOf(match) : '';
  const isAudio = /^data:audio/i.test(clean) || isExternalAudioUrl(clean) || matchedKind === 'audio';
  const isVideo = /^data:video/i.test(clean) || VIDEO_EXT.test(clean) || matchedKind === 'video';
  const isImage = /^data:image/i.test(clean) || IMAGE_EXT.test(clean) || matchedKind === 'image';
  if (isAudio) return `<audio controls preload="none" src="${esc(clean)}"></audio>`;
  if (isVideo) return `<video controls preload="metadata" src="${esc(clean)}"></video>`;
  if (isImage) return `<img src="${esc(clean)}" alt="Selected media preview" loading="lazy" />`;
  return `<a href="${esc(clean)}" target="_blank" rel="noopener">Open selected file ↗</a>`;
}

function mediaPickerHtml(key, label, value, media, kind = 'image', hint = '') {
  const requested = safeUrl(value);
  const choices = media.filter((item) => mediaMatchesKind(item, kind));
  const libraryMatch = choices.some((item) => mediaPublicUrl(item) === requested);
  const externalAudio = kind === 'audio' && isExternalAudioUrl(requested);
  const current = (libraryMatch || externalAudio) ? requested : '';
  const invalid = Boolean(requested && !current);
  const emptyLabel = choices.length
    ? (kind === 'audio' ? 'Choose uploaded audio…' : 'Choose uploaded image…')
    : (kind === 'audio' ? 'No audio uploaded yet — use Upload' : 'No images uploaded yet — use Upload');
  const options = choices.map((item) => {
    const url = mediaPublicUrl(item);
    if (!url) return '';
    const name = String(item.title || item.name || item.path || item.publicPath || url).split('/').pop();
    const mark = mediaKindOf(item) === 'audio' ? '♫ ' : '';
    return `<option value="${esc(url)}"${url === current ? ' selected' : ''}>${esc(mark + name)}</option>`;
  }).filter(Boolean).join('');
  const accept = kind === 'audio' ? 'audio/*,.mp3,.wav,.ogg,.m4a,.aac,.flac,.opus' : 'image/*,.png,.jpg,.jpeg,.gif,.webp,.avif,.ico';
  const note = invalid
    ? (kind === 'audio'
      ? 'The saved link is not playable audio. Use an audio file URL or a YouTube link, or upload a track.'
      : 'The saved file is not a valid image. Choose or upload a new one.')
    : hint;
  return `<div class="field media-field">
    <label for="media-input-${esc(key)}">${esc(label)}</label>
    <div class="media-control" data-media-kind="${esc(kind)}">
      <input id="media-input-${esc(key)}" data-media-input="${esc(key)}" type="text" value="${esc(current)}" placeholder="${kind === 'audio' ? 'Audio URL or YouTube link' : '/assets/uploads/...'}" autocomplete="off" />
      <select data-media-select="${esc(key)}" data-media-kind="${esc(kind)}" aria-label="Choose uploaded ${esc(label)}">
        <option value="">${esc(emptyLabel)}</option>${options}
      </select>
      <label class="btn btn-outline btn-sm upload-label">Upload<input type="file" data-media-upload="${esc(key)}" data-kind="${esc(kind)}" accept="${esc(accept)}" hidden /></label>
    </div>
    ${note ? `<small class="field-hint${invalid ? ' warning' : ''}">${esc(note)}</small>` : ''}
    <div class="media-preview" data-media-preview="${esc(key)}">${mediaPreviewHtml(current)}</div>
  </div>`;
}

function setMediaFieldValue(key, value) {
  const input = $(`[data-media-input="${key}"]`);
  if (input) input.value = value || '';
  $$(`[data-media-preview="${key}"]`).forEach((node) => { node.innerHTML = mediaPreviewHtml(value); });
  $$(`[data-media-select="${key}"]`).forEach((select) => {
    const exists = Array.from(select.options).some((option) => option.value === value);
    if (value && !exists) {
      const option = document.createElement('option');
      option.value = value;
      option.textContent = 'Current selection';
      select.appendChild(option);
    }
    select.value = value || '';
  });
}

function addMediaOption(item) {
  const url = mediaPublicUrl(item) || mediaPreviewUrl(item);
  if (!url) return;
  if (!state.media.some((existing) => mediaPublicUrl(existing) === url)) state.media.unshift(item);
  $$('[data-media-select]').forEach((select) => {
    if (!mediaMatchesKind(item, select.dataset.mediaKind)) return;
    if (Array.from(select.options).some((option) => option.value === url)) return;
    const option = document.createElement('option');
    option.value = url;
    option.textContent = String(item.title || item.name || item.path || item.publicPath || url).split('/').pop();
    select.appendChild(option);
  });
}

async function uploadFile(file, isPublic, requestedKind, onProgress, postTitle = '') {
  if (!file.size) throw new Error(`${file.name || 'This file'} is empty.`);
  if (file.size > MAX_UPLOAD_BYTES) throw new Error(`${file.name || 'This file'} is larger than 240 MB and cannot be uploaded.`);
  const uploadId = uuid();
  const total = Math.max(1, Math.ceil(file.size / CHUNK_BYTES));
  const detected = detectKind(file);
  const kind = requestedKind && requestedKind !== 'auto'
    ? (detected === 'file' ? requestedKind : detected)
    : detected;
  const mime = file.type || 'application/octet-stream';
  let item = null;
  for (let index = 0; index < total; index += 1) {
    const start = index * CHUNK_BYTES;
    const end = Math.min(start + CHUNK_BYTES, file.size);
    const dataBase64 = await blobToBase64(file.slice(start, end));
    const result = await api('media/upload', {
      method: 'POST',
      body: {
        name: file.name,
        title: String(postTitle || '').trim(),
        mime,
        kind,
        public: Boolean(isPublic),
        uploadId,
        index,
        total,
        dataBase64
      }
    });
    if (result.item) item = result.item;
    if (onProgress) onProgress(Math.round(((index + 1) / total) * 100), index + 1, total);
  }
  return item;
}

async function uploadForPicker(input) {
  const file = input.files && input.files[0];
  if (!file) return;
  const key = input.dataset.mediaUpload;
  const kind = input.dataset.kind || 'image';
  const detected = detectKind(file);
  if (kind !== 'auto' && detected !== 'file' && detected !== kind) {
    input.value = '';
    const label = (value) => (value === 'audio' ? 'an audio file' : value === 'video' ? 'a video' : 'an image');
    toast(`That is ${label(detected)}; this field needs ${label(kind)}.`, 'error');
    return;
  }
  const item = await uploadFile(file, true, kind === 'auto' ? detected : (detected === 'file' ? kind : detected), null);
  let selected = item;
  if (!selected) {
    const data = await api('media/list', { method: 'GET' });
    state.media = Array.isArray(data.items) ? data.items : [];
    selected = state.media.find((entry) => entry.name === file.name || String(entry.path || '').endsWith(file.name));
  }
  if (selected) addMediaOption(selected);
  const url = selected ? (mediaPublicUrl(selected) || mediaPreviewUrl(selected)) : '';
  setMediaFieldValue(key, url);
  input.value = '';
  if (key === 'music' && url) {
    await applyMusicNow(url);
    return;
  }
  toast(url ? 'File uploaded and selected.' : 'Upload finished. Refresh the library to find the file.');
}

/* ------------------------------------------------------------------ *
 * Site settings
 * ------------------------------------------------------------------ */

const SETTINGS_GROUPS = [
  {
    title: 'Identity', note: 'The words visitors see first.',
    fields: [
      { key: 'siteTitle', label: 'Browser / site title' },
      { key: 'name', label: 'Display name' },
      { key: 'tagline', label: 'Tagline', full: true },
      { key: 'profession', label: 'Profession' },
      { key: 'education', label: 'Education' },
      { key: 'address', label: 'Address' },
      { key: 'email', label: 'Email', type: 'email' },
      { key: 'phone', label: 'Phone' }
    ]
  },
  {
    title: 'About / Information card', note: 'Everything shown inside the visitor Information card.',
    fields: [
      { key: 'infoTitle', label: 'Card heading' },
      { key: 'aboutBio', label: 'Biography', type: 'textarea', full: true },
      { key: 'skillsTitle', label: 'Skills heading' },
      { key: 'skills', label: 'Skills — add, edit, reorder', type: 'skills', full: true },
      { key: 'infoItems', label: 'Information fields — add, edit, reorder', type: 'infoItems', full: true },
      { key: 'servicesTitle', label: '“What I can do” heading' },
      { key: 'services', label: 'What I can do (your work)', type: 'services', full: true }
    ]
  },
  {
    title: 'Loading screen', note: 'Text shown on the intro loader before the site opens.',
    fields: [
      { key: 'loaderName', label: 'Main line', hint: 'Leave blank to use the display name above.' },
      { key: 'loaderWelcome', label: 'Welcome line' },
      { key: 'loaderLoading', label: 'Progress line (before the dots)' }
    ]
  },
  {
    title: 'Visual identity', note: 'Choose from the media library or upload a fresh file.',
    fields: [
      { key: 'brandLogo', label: 'Brand logo', type: 'media', mediaKind: 'image' },
      { key: 'profileImage', label: 'Profile image', type: 'media', mediaKind: 'image' },
      { key: 'favicon', label: 'Favicon', type: 'media', mediaKind: 'image' },
      { key: 'music', label: 'Background music', type: 'media', mediaKind: 'audio', hint: 'Paste a direct audio URL or a YouTube watch/share link, or upload a track. Playback turns on by itself; if a browser blocks sound, it starts muted and unmutes at the first click.' },
      { key: 'musicEnabled', label: 'Play music automatically', type: 'checkbox' },
      { key: 'musicVolume', label: 'Music volume (0–100)', type: 'range', hint: '0 = silent · 100 = full volume' }
    ]
  },
  {
    title: 'Social links', note: 'Leave any network blank to hide it.',
    fields: [
      { key: 'facebook', label: 'Facebook' },
      { key: 'twitter', label: 'Twitter / X' },
      { key: 'pinterest', label: 'Pinterest' },
      { key: 'linkedin', label: 'LinkedIn' },
      { key: 'instagram', label: 'Instagram' },
      { key: 'whatsapp', label: 'WhatsApp' },
      { key: 'tiktok', label: 'TikTok' }
    ]
  },
  {
    title: 'SEO, footer & theme', note: 'Theme is locked to the dark editorial palette.',
    fields: [
      { key: 'description', label: 'Meta description', type: 'textarea', full: true },
      { key: 'keywords', label: 'Meta keywords', full: true },
      { key: 'footerText', label: 'Footer text', full: true },
      { key: 'theme', label: 'Theme', type: 'select', options: ['dark'] },
      { key: 'language', label: 'Language', type: 'select', options: ['en', 'bn'] }
    ]
  }
];

const SETTINGS_FIELDS = SETTINGS_GROUPS.flatMap((group) => group.fields);

const SETTINGS_DEFAULTS = {
  siteTitle: 'ST. — Personal Website',
  name: 'Md. Shahajaman Talukder',
  tagline: '',
  profession: '',
  education: '',
  address: '',
  email: '',
  phone: '',
  infoTitle: 'Information',
  infoLabelName: 'Name',
  infoLabelProfession: 'Profession',
  infoLabelEducation: 'Education',
  infoLabelAddress: 'Address',
  infoLabelEmail: 'Email',
  infoLabelPhone: 'Phone',
  skillsTitle: 'Skills',
  servicesTitle: 'What I can do',
  services: [],
  infoRows: [],
  loaderName: '',
  loaderWelcome: 'WELCOME TO MY WEBSITE',
  loaderLoading: 'LOADING',
  aboutBio: 'I build things for the web and write about what I learn along the way. This site is my small patch of the internet — public notes on one side, a private diary behind a password on the other. Everything here is edited from this control panel.',
  skills: [
    { label: 'HTML / CSS', level: 90 },
    { label: 'JavaScript', level: 85 },
    { label: 'React / Node', level: 75 },
    { label: 'Netlify / Git', level: 80 }
  ],
  brandLogo: '',
  profileImage: '',
  favicon: '',
  music: '',
  musicEnabled: false,
  musicVolume: 55,
  facebook: '',
  twitter: '',
  pinterest: '',
  linkedin: '',
  instagram: '',
  whatsapp: '',
  tiktok: '',
  description: '',
  keywords: '',
  footerText: 'Built with HTML, CSS & JavaScript. Content managed from the secure control panel.',
  theme: 'dark',
  language: 'en'
};

const INFO_ADMIN_FIELDS = [
  { key: 'name', labelKey: 'infoLabelName', label: 'Name', valueKey: 'name', i18nKey: 'lblName' },
  { key: 'profession', labelKey: 'infoLabelProfession', label: 'Profession', valueKey: 'profession', i18nKey: 'lblProfession', i18nValueKey: 'valProfession' },
  { key: 'education', labelKey: 'infoLabelEducation', label: 'Education', valueKey: 'education', i18nKey: 'lblEducation', i18nValueKey: 'valEducation' },
  { key: 'address', labelKey: 'infoLabelAddress', label: 'Address', valueKey: 'address', i18nKey: 'lblAddress', i18nValueKey: 'valAddress' },
  { key: 'email', labelKey: 'infoLabelEmail', label: 'Email', valueKey: 'email', i18nKey: 'lblEmail' },
  { key: 'phone', labelKey: 'infoLabelPhone', label: 'Phone', valueKey: 'phone', i18nKey: 'lblPhone' },
];

function clampAdminPercent(value, fallback = 0) {
  if (value === undefined || value === null || value === '' || typeof value === 'boolean') return fallback;
  const number = Number(value);
  return Number.isFinite(number) ? Math.min(100, Math.max(0, Math.round(number))) : fallback;
}

function defaultAdminInfoItems(settings = {}) {
  return INFO_ADMIN_FIELDS.map((field) => {
    const customLabel = String(settings[field.labelKey] ?? '').trim();
    const storedValue = String(settings[field.valueKey] ?? '').trim();
    return {
      key: field.key,
      i18nKey: customLabel ? '' : field.i18nKey,
      i18nValueKey: storedValue ? '' : (field.i18nValueKey || ''),
      label: customLabel || field.label,
      value: storedValue,
      url: '',
    };
  });
}

function rowActionsHtml(prefix, label) {
  return `<div class="row-actions">
    <button type="button" class="btn btn-ghost btn-sm row-move" data-${prefix}-up title="Move up" aria-label="Move ${label} up">↑</button>
    <button type="button" class="btn btn-ghost btn-sm row-move" data-${prefix}-down title="Move down" aria-label="Move ${label} down">↓</button>
    <button type="button" class="btn btn-ghost btn-sm row-remove" data-${prefix}-remove title="Remove" aria-label="Remove ${label}">×</button>
  </div>`;
}

function moveRepeatableRow(button, upAttr, downAttr, rowSelector) {
  const row = button.closest(rowSelector);
  if (!row || !row.parentElement) return;
  if (button.hasAttribute(upAttr)) {
    const previous = row.previousElementSibling;
    if (previous) row.parentElement.insertBefore(row, previous);
  } else if (button.hasAttribute(downAttr)) {
    const next = row.nextElementSibling;
    if (next) row.parentElement.insertBefore(next, row);
  }
}

function confirmRowRemove(kind, name) {
  const label = String(name || '').trim() || 'this item';
  return confirmAction(
    `Remove ${kind}?`,
    `“${label}” will be removed from the list. Click Save settings to apply the change.`,
    'Remove row',
    true
  );
}

function skillRowHtml(skill = {}, index = 0) {
  const level = clampAdminPercent(skill.level);
  const bar = clampAdminPercent(skill.value, level);
  return `<div class="skill-row" data-skill-row>
    <input type="text" data-skill-label value="${esc(skill.label || '')}" placeholder="Skill name ${index + 1}" aria-label="Skill name" />
    <input type="number" data-skill-level min="0" max="100" step="1" value="${esc(level)}" placeholder="Read %" aria-label="Displayed percentage" />
    <input type="number" data-skill-value min="0" max="100" step="1" value="${esc(bar)}" placeholder="Bar %" aria-label="Progress bar value" />
    ${rowActionsHtml('skill', 'skill')}
  </div>`;
}

function skillsFieldHtml(value) {
  const rows = Array.isArray(value) ? value : SETTINGS_DEFAULTS.skills;
  return `<div class="field full skills-field" data-skills-field>
    <label>Skills <small>Name, read-out % and bar value %. Use ↑ ↓ to reorder; removal asks first. Changes apply after Save.</small></label>
    <div class="skill-rows" data-skill-rows>${rows.map((skill, index) => skillRowHtml(skill, index)).join('')}</div>
    <button type="button" class="btn btn-outline btn-sm" data-skill-add>+ Add skill</button>
  </div>`;
}

function infoItemRowHtml(row = {}, index = 0) {
  return `<div class="info-row" data-info-row
    data-key="${esc(row.key || '')}"
    data-i18n-key="${esc(row.i18nKey || '')}"
    data-i18n-value-key="${esc(row.i18nValueKey || '')}">
    <input type="text" data-info-label value="${esc(row.label || '')}" placeholder="Field ${index + 1}" aria-label="Information field name" />
    <input type="text" data-info-value value="${esc(row.value || '')}" placeholder="Value" aria-label="Information value" />
    <input type="text" data-info-url value="${esc(row.url || '')}" placeholder="Optional link" aria-label="Optional link" />
    ${rowActionsHtml('info', 'information field')}
  </div>`;
}

function infoItemsFieldHtml(value, settings) {
  const rows = Array.isArray(value) ? value : defaultAdminInfoItems(settings);
  return `<div class="field full info-rows-field" data-info-rows-field>
    <label>Information fields <small>All six original fields plus custom ones. Edit, reorder with ↑ ↓ or delete (asks first). Changes apply after Save.</small></label>
    <div class="info-rows" data-info-rows>${rows.map((row, index) => infoItemRowHtml(row, index)).join('')}</div>
    <button type="button" class="btn btn-outline btn-sm" data-info-add>+ Add information field</button>
  </div>`;
}

function serviceRowHtml(row = {}, index = 0) {
  return `<div class="service-row" data-service-row>
    <input type="text" data-service-title value="${esc(row.title || '')}" placeholder="Work title ${index + 1}" aria-label="Work title" />
    <input type="text" data-service-text value="${esc(row.text || '')}" placeholder="Short description" aria-label="Work description" />
    <input type="text" data-service-url value="${esc(row.url || '')}" placeholder="Optional link" aria-label="Optional link" />
    <button type="button" class="btn btn-ghost btn-sm" data-service-remove aria-label="Remove work">×</button>
  </div>`;
}

function servicesFieldHtml(value) {
  const rows = Array.isArray(value) && value.length ? value : [];
  return `<div class="field full services-field" data-services-field>
    <label>What I can do <small>Add your work, skills or services. Each item appears under the information card.</small></label>
    <div class="service-rows" data-service-rows>${rows.map((row, index) => serviceRowHtml(row, index)).join('')}</div>
    <button type="button" class="btn btn-outline btn-sm" data-service-add>+ Add work</button>
  </div>`;
}

function settingFieldHtml(field, settings) {
  const value = settings[field.key] ?? SETTINGS_DEFAULTS[field.key] ?? '';
  const full = field.full ? ' full' : '';
  if (field.type === 'skills') return skillsFieldHtml(value);
  if (field.type === 'infoItems') return infoItemsFieldHtml(value, settings);
  if (field.type === 'services') return servicesFieldHtml(value);
  if (field.type === 'media') {
    const picker = mediaPickerHtml(field.key, field.label, value, state.media, field.mediaKind || 'image', field.hint || '');
    if (field.key !== 'music') return picker;
    return `${picker}<button type="button" class="btn btn-outline btn-sm" data-apply-music>Apply music now</button>`;
  }
  if (field.type === 'checkbox') {
    const checked = value === true || value === 1 || String(value).toLowerCase() === 'true';
    return `<div class="field checkbox-field${full}"><label class="check-line">
      <input data-setting="${esc(field.key)}" type="checkbox"${checked ? ' checked' : ''} /><span>${esc(field.label)}</span>
    </label></div>`;
  }
  if (field.type === 'range') {
    const min = field.min ?? 0;
    const max = field.max ?? 100;
    const step = field.step ?? 1;
    const hint = field.hint ? `<small>${esc(field.hint)}</small>` : '';
    return `<div class="field${full}"><label for="setting-${esc(field.key)}">${esc(field.label)}</label>
      <input id="setting-${esc(field.key)}" data-setting="${esc(field.key)}" type="range" min="${esc(min)}" max="${esc(max)}" step="${esc(step)}" value="${esc(value)}" />
      ${hint}</div>`;
  }
  if (field.type === 'select') {
    const options = field.options.map((option) => {
      const label = field.labels && Object.hasOwn(field.labels, option) ? field.labels[option] : (option === 'dark' ? 'dark (fixed)' : option);
      return `<option value="${esc(option)}"${String(value) === option ? ' selected' : ''}>${esc(label)}</option>`;
    }).join('');
    return `<div class="field${full}"><label for="setting-${esc(field.key)}">${esc(field.label)}</label>
      <select id="setting-${esc(field.key)}" data-setting="${esc(field.key)}"${field.key === 'theme' ? ' disabled' : ''}>${options}</select></div>`;
  }
  if (field.type === 'textarea') {
    return `<div class="field${full}"><label for="setting-${esc(field.key)}">${esc(field.label)}</label>
      <textarea id="setting-${esc(field.key)}" data-setting="${esc(field.key)}" rows="3">${esc(value)}</textarea></div>`;
  }
  const inputType = field.type === 'email' ? 'email' : 'text';
  const hint = field.hint ? `<small>${esc(field.hint)}</small>` : '';
  return `<div class="field${full}"><label for="setting-${esc(field.key)}">${esc(field.label)}</label>
    <input id="setting-${esc(field.key)}" data-setting="${esc(field.key)}" type="${inputType}" value="${esc(value)}" autocomplete="off" />${hint}</div>`;
}

function renderSettingsForm() {
  const settings = { ...SETTINGS_DEFAULTS, ...(state.settings || {}) };
  $('#settingsForm').innerHTML = SETTINGS_GROUPS.map((group) => `<section class="glass-card settings-section">
    <h3>${esc(group.title)}</h3>
    <p class="section-note">${esc(group.note)}</p>
    <div class="form-grid">${group.fields.map((field) => settingFieldHtml(field, settings)).join('')}</div>
  </section>`).join('');
  // Saving before this point would persist empty repeatable fields.
  const save = $('#saveSettings');
  if (save) save.disabled = false;
}

function collectSettings() {
  const output = {};
  SETTINGS_FIELDS.forEach((field) => {
    if (field.type === 'media') {
      const input = $(`[data-media-input="${field.key}"]`);
      const raw = String(input?.value || '').trim();
      output[field.key] = raw ? safeUrl(raw) : '';
      return;
    }
    if (field.type === 'skills') {
      const host = $('[data-skills-field]');
      output[field.key] = host ? Array.from(host.querySelectorAll('[data-skill-row]')).map((row) => {
        const label = String(row.querySelector('[data-skill-label]')?.value || '').trim();
        const level = clampAdminPercent(row.querySelector('[data-skill-level]')?.value);
        const bar = clampAdminPercent(row.querySelector('[data-skill-value]')?.value, level);
        return { label, level, value: bar };
      }).filter((skill) => skill.label) : (Array.isArray(state.settings?.skills) ? state.settings.skills : []);
      return;
    }
    if (field.type === 'infoItems') {
      const host = $('[data-info-rows-field]');
      output[field.key] = host ? Array.from(host.querySelectorAll('[data-info-row]')).map((row) => {
        const label = String(row.querySelector('[data-info-label]')?.value || '').trim();
        const value = String(row.querySelector('[data-info-value]')?.value || '').trim();
        const rawUrl = String(row.querySelector('[data-info-url]')?.value || '').trim();
        const url = rawUrl ? safeUrl(rawUrl) : '';
        return {
          key: row.dataset.key || '',
          i18nKey: row.dataset.i18nKey || '',
          i18nValueKey: row.dataset.i18nValueKey || '',
          label,
          value,
          url: url === '#' ? '' : url
        };
      }).filter((info) => info.key || info.label || info.value).slice(0, 30)
        : (Array.isArray(state.settings?.infoItems) ? state.settings.infoItems : []);
      return;
    }
    if (field.type === 'services') {
      const host = $('[data-services-field]');
      output[field.key] = host ? Array.from(host.querySelectorAll('[data-service-row]')).map((row) => {
        const title = String(row.querySelector('[data-service-title]')?.value || '').trim();
        const text = String(row.querySelector('[data-service-text]')?.value || '').trim();
        const rawUrl = String(row.querySelector('[data-service-url]')?.value || '').trim();
        const url = rawUrl ? safeUrl(rawUrl) : '';
        return { title, text, url: url === '#' ? '' : url };
      }).filter((service) => service.title || service.text).slice(0, 30)
        : (Array.isArray(state.settings?.services) ? state.settings.services : []);
      return;
    }
    const input = $(`[data-setting="${field.key}"]`);
    if (!input) return;
    if (field.type === 'checkbox') output[field.key] = Boolean(input.checked);
    else if (field.type === 'range') output[field.key] = Number(input.value || 0);
    else output[field.key] = input.value;
  });
  // Choosing or uploading a new music track turns playback on by itself.
  // Unchecking it later still works because an unchanged URL is not "new".
  const previousMusic = String(state.settings?.music || '').trim();
  const nextMusic = String(output.music || '').trim();
  if (nextMusic && nextMusic !== previousMusic) output.musicEnabled = true;
  output.theme = 'dark';
  return output;
}

function dynamicSettingsChanged(settings) {
  return ['skills', 'infoItems', 'services', 'servicesTitle'].some((key) => (
    JSON.stringify(settings[key] ?? null) !== JSON.stringify(state.settings?.[key] ?? null)
  ));
}

function announceSettingsUpdate() {
  try {
    const channel = new BroadcastChannel('site-settings');
    channel.postMessage({ type: 'updated' });
    channel.close();
  } catch (_) {
    /* The saved store is still authoritative on the next page load. */
  }
}

// Apply a music URL immediately without waiting for the whole settings form.
// Used by the dedicated button and by the inline upload in the music field.
async function applyMusicNow(url = '') {
  const input = $('[data-media-input="music"]');
  const raw = String(url || input?.value || '').trim();
  const music = raw ? safeUrl(raw) : '';
  if (!music) throw new Error('Choose a track, paste a direct audio URL, or use a YouTube link first.');
  const result = await api('site/update', {
    method: 'POST',
    body: { settings: { music, musicEnabled: true } }
  });
  state.settings = { ...(state.settings || {}), music, musicEnabled: true };
  const toggle = $('[data-setting="musicEnabled"]');
  if (toggle) toggle.checked = true;
  setMediaFieldValue('music', music);
  announceSettingsUpdate();
  toast(result?.settings?.music === music ? 'Background music applied to the website.' : 'Music saved.');
}

function adminCountdownText(targetMs) {
  let seconds = Math.max(0, Math.floor((targetMs - Date.now()) / 1000));
  const years = Math.floor(seconds / 31536000);
  seconds -= years * 31536000;
  const months = Math.floor(seconds / 2592000);
  seconds -= months * 2592000;
  const days = Math.floor(seconds / 86400);
  seconds -= days * 86400;
  const hours = Math.floor(seconds / 3600);
  seconds -= hours * 3600;
  const minutes = Math.floor(seconds / 60);
  seconds -= minutes * 60;
  const chunks = [];
  if (years) chunks.push(`${years}y`);
  if (months) chunks.push(`${months}mo`);
  chunks.push(`${days}d`);
  chunks.push(`${String(hours).padStart(2, '0')}h`);
  chunks.push(`${String(minutes).padStart(2, '0')}m`);
  chunks.push(`${String(seconds).padStart(2, '0')}s`);
  return chunks.join(' ');
}

function stopDiaryPanelTimer() {
  if (diaryPanelTimerTick) {
    window.clearInterval(diaryPanelTimerTick);
    diaryPanelTimerTick = 0;
  }
}

function renderDiaryPanelTimer() {
  const node = $('#diaryPanelTimer');
  if (!node) { stopDiaryPanelTimer(); return; }
  const due = Date.parse(String(state.diaryAccess?.passwordExpiresAt || ''));
  if (!Number.isFinite(due)) {
    node.hidden = true;
    node.textContent = '';
    stopDiaryPanelTimer();
    return;
  }
  if (due - Date.now() <= 0) {
    node.hidden = false;
    node.textContent = ' · Timer has ended.';
    stopDiaryPanelTimer();
    return;
  }
  node.hidden = false;
  node.textContent = ` · ${adminCountdownText(due)} remaining`;
  if (!diaryPanelTimerTick) {
    diaryPanelTimerTick = window.setInterval(renderDiaryPanelTimer, 1000);
  }
}

function diaryPanelTimerNode() {
  let node = $('#diaryPanelTimer');
  if (!node) {
    node = document.createElement('span');
    node.id = 'diaryPanelTimer';
    node.className = 'admin-expiry-timer';
    node.hidden = true;
  }
  return node;
}

async function loadDiaryGlobalMeta(token = state.navToken) {
  const [data, noteData, viewData] = await Promise.all([
    api('diary/password-meta', { method: 'GET' }),
    api('timed-reveal/get', { method: 'GET' }).catch(() => ({ item: null })),
    api('diary/password-view', { method: 'GET' }).catch(() => ({ password: '' })),
  ]);
  if (!isCurrentSection('diary', token)) return;
  const item = data.item || {};
  state.diaryAccess = item;
  const password = $('#diaryPanelPassword');
  const clear = $('#diaryPanelClear');
  const ttl = $('#diaryPanelTtl');
  const expires = $('#diaryPanelExpiresAt');
  const note = $('#diaryPanelNote');
  const timerNote = $('#diaryPanelTimerNote');
  const timerNoteStatus = $('#diaryPanelTimerNoteStatus');
  const clearTimerNote = $('#diaryPanelClearTimerNote');
  const clearExpiry = $('#diaryPanelClearExpiry');
  const savedPassword = $('#diaryPanelSavedPassword');
  const viewPassword = $('#viewDiaryPanelPassword');
  if (!password || !clear || !ttl || !expires || !note) return;
  password.value = '';
  clear.checked = false;
  if (clearExpiry) clearExpiry.checked = false;
  expires.value = toLocalInput(item.passwordExpiresAt);
  ttl.value = String(Number(item.passwordTtlMinutes) || 0);
  if (savedPassword) {
    savedPassword.value = String(viewData.password || '');
    savedPassword.type = 'password';
    savedPassword.placeholder = viewData.password ? 'Saved — click Show to reveal' : 'No password saved yet';
  }
  if (viewPassword) viewPassword.textContent = 'Show';
  if (timerNote) timerNote.value = String(noteData.item?.body || '');
  if (timerNoteStatus) {
    const capsuleState = noteData.item?.unlocked
      ? ' TIME CAPSULE has ended — the private diary is public until this note is removed.'
      : '';
    timerNoteStatus.textContent = noteData.item?.body
      ? `Timer message is saved. Changing the date above updates when it appears.${capsuleState}`
      : `No timer message saved yet.${capsuleState}`;
  }
  if (clearTimerNote) clearTimerNote.checked = false;
  const expiry = item.passwordExpiresAt
    ? ` Current password expires ${formatDate(item.passwordExpiresAt, true)}.`
    : '';
  note.textContent = item.hasPassword
    ? `Diary password is active. Leave the field blank to keep it.${expiry}`
    : 'No password set yet. Entries stay hidden until you set one here.';
  note.appendChild(diaryPanelTimerNode());
  renderDiaryPanelTimer();
}

async function loadTimedRevealAdmin(token = state.navToken) {
  const data = await api('timed-reveal/get', { method: 'GET' });
  if (!isCurrentSection('diary', token)) return;
  const item = data.item || null;
  state.timedReveal = item;
  const title = $('#timedRevealTitle');
  const body = $('#timedRevealBody');
  const revealAt = $('#timedRevealAt');
  const clear = $('#timedRevealClear');
  const note = $('#timedRevealNote');
  if (!title || !body || !revealAt || !clear || !note) return;
  title.value = item?.title || '';
  body.value = item?.body || '';
  revealAt.value = toLocalInput(item?.revealAt);
  clear.checked = false;
  note.textContent = item
    ? `Reveals ${formatDate(item.revealAt, true)}${item.unlocked ? ' — already unlocked for visitors' : ''}.`
    : 'No timed note yet.';
}

async function loadSettings(token = state.navToken) {
  const [siteData, mediaData] = await Promise.all([
    api('site/get', { method: 'GET' }),
    state.media.length ? Promise.resolve({ items: state.media }) : api('media/list', { method: 'GET' })
  ]);
  if (!isCurrentSection('site', token)) return;
  state.settings = siteData.settings || {};
  state.media = Array.isArray(mediaData.items) ? mediaData.items : state.media;
  renderSettingsForm();
}

/* ------------------------------------------------------------------ *
 * Blog
 * ------------------------------------------------------------------ */

function chipHtml(value) {
  return toList(value).slice(0, 8).map((item) => `<span>${esc(item)}</span>`).join('');
}

function showBlogList() {
  $('#blogEditorView').hidden = true;
  $('#blogListView').hidden = false;
  clearInline($('#blogEditorError'));
}

async function loadBlogList(token = state.navToken) {
  const data = await api('blog/list', { method: 'GET' });
  if (!isCurrentSection('blog', token)) return;
  state.blogs = Array.isArray(data.items) ? data.items : [];
  const host = $('#blogList');
  if (!state.blogs.length) {
    host.innerHTML = emptyState('No posts yet. Create your first one.');
    return;
  }
  host.innerHTML = state.blogs.map((item, index) => {
    const status = normStatus(item.status);
    const cover = safeUrl(item.coverImage);
    return `<article class="item-card">
      ${cover ? `<img class="item-cover" src="${esc(cover)}" alt="" loading="lazy" />` : '<div class="item-cover-fallback" aria-hidden="true">✦</div>'}
      <div class="item-body">
        <div class="item-top"><span class="badge ${esc(statusClass(status))}">${esc(titleCase(status))}</span><span class="item-meta">${esc(formatDate(item.publishedAt || item.createdAt))}</span></div>
        <h3 class="item-title">${esc(item.title || 'Untitled post')}</h3>
        <p class="item-excerpt">${esc(item.excerpt || '')}</p>
        <div class="item-meta">${chipHtml(item.categories)}${chipHtml(item.tags)}</div>
        <div class="item-actions">
          <button type="button" class="btn btn-outline btn-sm" data-blog-edit="${index}">Edit</button>
          <button type="button" class="btn btn-ghost btn-sm" data-blog-delete="${index}">Delete</button>
        </div>
      </div>
    </article>`;
  }).join('');
}

async function openBlogEditor(item, index, button) {
  const target = item || (index !== null && index !== undefined ? state.blogs[index] : null);
  const task = async () => {
    await ensureMedia();
    const form = $('#blogForm');
    form.reset();
    $('#blogId').value = target?.id || '';
    $('#blogTitle').value = target?.title || '';
    $('#blogSlug').value = target?.slug || '';
    $('#blogExcerpt').value = target?.excerpt || '';
    if (window.STEditor) window.STEditor.set('blog', target?.body || '');
    else $('#blogBody').value = target?.body || '';
    $('#blogCategories').value = toList(target?.categories).join(', ');
    $('#blogTags').value = toList(target?.tags).join(', ');
    $('#blogPublishedAt').value = toLocalInput(target?.publishedAt);
    $('#blogEditorTitle').textContent = target ? 'Edit post' : 'New post';
    $('#blogCoverPicker').innerHTML = mediaPickerHtml('blogCoverImage', 'Cover image', target?.coverImage || '', state.media, 'image');
    clearInline($('#blogEditorError'));
    $('#blogListView').hidden = true;
    $('#blogEditorView').hidden = false;
    window.scrollTo({ top: 0, behavior: 'smooth' });
  };
  if (button) await runButton(button, task, $('#globalError'));
  else await task();
}

async function saveBlog(status, button) {
  await runButton(button, async () => {
    clearInline($('#blogEditorError'));
    const title = $('#blogTitle').value.trim();
    const id = $('#blogId').value.trim();
    if (!title) throw new Error('A title is required before saving.');
    const slug = $('#blogSlug').value.trim() || slugify(title);
    const bodyPayload = {
      slug,
      title,
      excerpt: $('#blogExcerpt').value,
      body: window.STEditor ? window.STEditor.get('blog') : $('#blogBody').value,
      status,
      coverImage: $('[data-media-input="blogCoverImage"]')?.value || '',
      categories: toList($('#blogCategories').value),
      tags: toList($('#blogTags').value),
      publishedAt: fromInputDate($('#blogPublishedAt').value) || (status === 'published' ? new Date().toISOString() : '')
    };
    if (id) bodyPayload.id = id;
    await api('blog/save', { method: 'POST', body: bodyPayload });
    toast(status === 'published' ? 'Post published.' : 'Draft saved.');
    await loadBlogList();
    showBlogList();
  }, $('#blogEditorError'));
}

/* ------------------------------------------------------------------ *
 * Diary: entries, requests, visitors
 * ------------------------------------------------------------------ */

function setDiaryTab(tab, button) {
  if (!['posts', 'requests', 'visitors'].includes(tab)) return;
  const task = async () => {
    state.diaryTab = tab;
    $$('[data-diary-tab]').forEach((node) => {
      const active = node.dataset.diaryTab === tab;
      node.classList.toggle('active', active);
      node.setAttribute('aria-selected', active ? 'true' : 'false');
    });
    $$('[data-diary-view]').forEach((view) => { view.hidden = view.dataset.diaryView !== tab; });
    // The list/editor views live inside the posts panel; keep their state intact
    // so switching tabs away and back never hides diary post management.
    await loadDiarySection(tab);
  };
  if (button) runButton(button, task, $('#globalError'));
  else task();
}

async function loadDiarySection(tab = state.diaryTab, token = state.navToken) {
  await loadDiaryGlobalMeta(token);
  await loadTimedRevealAdmin(token);
  if (!isCurrentSection('diary', token)) return;
  const requests = await api('diary/requests', { method: 'GET' });
  if (!isCurrentSection('diary', token)) return;
  state.requests = Array.isArray(requests.items) ? requests.items : [];
  const count = $('#requestCount');
  const pendingCount = state.requests.filter((item) => !['approved', 'rejected', 'revoked'].includes(normStatus(item.status))).length;
  if (count) count.textContent = String(pendingCount);

  if (tab === 'requests') {
    renderRequests();
    return;
  }
  if (tab === 'visitors') {
    const data = await api('diary/visitors', { method: 'GET' });
    if (!isCurrentSection('diary', token)) return;
    state.visitors = Array.isArray(data.items) ? data.items : [];
    renderVisitors();
    return;
  }
  const data = await api('diary/list', { method: 'GET' });
  if (!isCurrentSection('diary', token)) return;
  state.diaries = Array.isArray(data.items) ? data.items : [];
  renderDiaryList();
}

function renderDiaryList() {
  const host = $('#diaryList');
  if (!state.diaries.length) {
    host.innerHTML = emptyState('No private entries yet.');
    return;
  }
  host.innerHTML = state.diaries.map((item, index) => {
    const status = normStatus(item.status);
    const cover = safeUrl(item.coverImage);
    return `<article class="item-card">
      ${cover ? `<img class="item-cover" src="${esc(cover)}" alt="" loading="lazy" />` : '<div class="item-cover-fallback" aria-hidden="true">◈</div>'}
      <div class="item-body">
        <div class="item-top"><span class="badge ${esc(statusClass(status))}">${esc(titleCase(status))}</span><span class="item-meta">${esc(formatDate(item.publishedAt || item.createdAt))}</span></div>
        <h3 class="item-title">${esc(item.title || 'Untitled entry')}</h3>
        <p class="item-excerpt">${esc(item.excerpt || '')}</p>
        <div class="item-meta">
          <span>${esc(titleCase(item.accessMode || 'password'))}</span>
          <span>${state.diaryAccess?.hasPassword
            ? 'Unlocked by diary password'
            : item.hasPassword ? 'Legacy password' : 'Waiting for diary password'}</span>
          ${item.passwordExpiresAt ? `<span>Expires ${esc(formatDate(item.passwordExpiresAt, true))}</span>` : ''}
        </div>
        <div class="item-actions">
          <button type="button" class="btn btn-outline btn-sm" data-diary-edit="${index}">Edit</button>
          <button type="button" class="btn btn-ghost btn-sm" data-diary-delete="${index}">Delete</button>
        </div>
      </div>
    </article>`;
  }).join('');
}

function renderRequests() {
  const host = $('#requestList');
  if (!state.requests.length) {
    host.innerHTML = `<tr><td colspan="6">${emptyState('No access requests yet.')}</td></tr>`;
    return;
  }
  host.innerHTML = state.requests.map((item, index) => {
    const status = normStatus(item.status);
    return `<tr>
      <td class="cell-strong">${esc(item.name || '—')}<br /><span class="cell-wrap">${esc(item.email || '')}</span></td>
      <td>${esc(item.diaryTitle || '—')}</td>
      <td class="cell-wrap">${esc(item.message || '—')}</td>
      <td><span class="badge ${esc(statusClass(status))}">${esc(titleCase(status))}</span></td>
      <td>${esc(formatDate(item.createdAt, true))}</td>
      <td><div class="cell-actions">
        <button type="button" class="btn btn-gold btn-sm" data-request-action="approved" data-index="${index}">Approve</button>
        <button type="button" class="btn btn-outline btn-sm" data-request-action="rejected" data-index="${index}">Reject</button>
        <button type="button" class="btn btn-ghost btn-sm" data-request-action="revoked" data-index="${index}">Revoke</button>
      </div></td>
    </tr>`;
  }).join('');
}

function renderVisitors() {
  const host = $('#visitorList');
  if (!state.visitors.length) {
    host.innerHTML = `<tr><td colspan="5">${emptyState('No approved visitors yet.')}</td></tr>`;
    return;
  }
  host.innerHTML = state.visitors.map((item, index) => `<tr>
    <td class="cell-strong">${esc(item.email || '—')}${item.accessCode ? `<br /><span class="cell-wrap">Code: ${esc(item.accessCode)}</span>` : ''}</td>
    <td>${esc(item.diaryTitle || '—')}</td>
    <td>${esc(formatDate(item.grantedAt, true))}</td>
    <td>${esc(formatDate(item.revokedAt, true))}</td>
    <td><button type="button" class="btn btn-danger btn-sm" data-visitor-revoke="${index}">Revoke access</button></td>
  </tr>`).join('');
}

async function openDiaryEditor(item, index, button) {
  const listed = item || (index !== null && index !== undefined ? state.diaries[index] : null);
  const task = async () => {
    await ensureMedia();
    let full = listed;
    if (listed?.id) {
      const data = await api('diary/get', { method: 'GET', params: { id: listed.id } });
      full = data.item || listed;
    }
    const form = $('#diaryForm');
    form.reset();
    $('#diaryId').value = full?.id || '';
    $('#diaryTitle').value = full?.title || '';
    $('#diarySlug').value = full?.slug || '';
    $('#diaryExcerpt').value = full?.excerpt || '';
    if (window.STEditor) window.STEditor.set('diary', full?.body || '');
    else $('#diaryBody').value = full?.body || '';
    $('#diaryPublishedAt').value = toLocalInput(full?.publishedAt);
    $('#diaryAccessMode').value = ['password', 'approval', 'both', 'disabled'].includes(full?.accessMode) ? full.accessMode : 'password';
    $('#diaryEditorTitle').textContent = full ? 'Edit entry' : 'New entry';
    $('#diaryCoverPicker').innerHTML = mediaPickerHtml('diaryCoverImage', 'Cover image', full?.coverImage || '', state.media, 'image');
    clearInline($('#diaryEditorError'));
    $('#diaryListView').hidden = true;
    $('#diaryEditorView').hidden = false;
    window.scrollTo({ top: 0, behavior: 'smooth' });
  };
  if (button) await runButton(button, task, $('#globalError'));
  else await task();
}

function showDiaryList() {
  $('#diaryEditorView').hidden = true;
  $('#diaryListView').hidden = false;
  clearInline($('#diaryEditorError'));
}

async function saveDiary(status, button) {
  await runButton(button, async () => {
    clearInline($('#diaryEditorError'));
    const title = $('#diaryTitle').value.trim();
    const id = $('#diaryId').value.trim();
    if (!title) throw new Error('A title is required before saving.');
    // Entries are always saved without a password. The shared diary password
    // is set separately in the card above and unlocks every published entry.
    const bodyPayload = {
      slug: $('#diarySlug').value.trim() || slugify(title),
      title,
      excerpt: $('#diaryExcerpt').value,
      body: window.STEditor ? window.STEditor.get('diary') : $('#diaryBody').value,
      status,
      coverImage: $('[data-media-input="diaryCoverImage"]')?.value || '',
      accessMode: $('#diaryAccessMode').value,
      publishedAt: fromInputDate($('#diaryPublishedAt').value) || (status === 'published' ? new Date().toISOString() : '')
    };
    if (id) bodyPayload.id = id;
    await api('diary/save', { method: 'POST', body: bodyPayload });
    announceSettingsUpdate();
    toast(status === 'published' ? 'Private entry published.' : 'Private draft saved.');
    await loadDiarySection('posts');
    showDiaryList();
  }, $('#diaryEditorError'));
}

/* ------------------------------------------------------------------ *
 * Contact
 * ------------------------------------------------------------------ */

async function loadContacts(token = state.navToken) {
  const data = await api('contact/list', { method: 'GET' });
  if (!isCurrentSection('contact', token)) return;
  state.contacts = Array.isArray(data.items) ? data.items : [];
  const host = $('#contactList');
  if (!state.contacts.length) {
    host.innerHTML = `<tr><td colspan="6">${emptyState('No contact messages yet.')}</td></tr>`;
    return;
  }
  host.innerHTML = state.contacts.map((item, index) => {
    const status = normStatus(item.status || 'new');
    const options = CONTACT_STATUSES.map((option) => `<option value="${esc(option)}"${option === status ? ' selected' : ''}>${esc(titleCase(option))}</option>`).join('');
    const extra = CONTACT_STATUSES.includes(status) ? '' : `<option value="${esc(status)}" selected>${esc(titleCase(status))}</option>`;
    return `<tr>
      <td class="cell-strong">${esc(item.name || '—')}</td>
      <td>${esc(item.email || '—')}</td>
      <td class="cell-wrap">${esc(item.message || '—')}</td>
      <td><span class="badge ${esc(statusClass(status))}">${esc(titleCase(status))}</span></td>
      <td>${esc(formatDate(item.createdAt, true))}</td>
      <td><div class="cell-actions">
        <select data-contact-status="${index}" aria-label="Change status for ${esc(item.name || 'message')}">${extra}${options}</select>
        <button type="button" class="btn btn-ghost btn-sm" data-contact-delete="${index}">Delete</button>
      </div></td>
    </tr>`;
  }).join('');
}

/* ------------------------------------------------------------------ *
 * Media library
 * ------------------------------------------------------------------ */

function mediaCardHtml(item, index) {
  const url = mediaPreviewUrl(item);
  const clean = safeUrl(url);
  const mime = String(item.mime || '');
  const kind = mediaKindOf(item);
  let preview;
  if (clean && kind === 'image' && !String(clean).match(/\.svg(\?|$)/i)) {
    preview = `<img src="${esc(clean)}" alt="${esc(item.path || 'Uploaded image')}" loading="lazy" />`;
  } else if (clean && kind === 'audio') {
    preview = `<audio controls preload="none" src="${esc(clean)}"></audio>`;
  } else if (clean && kind === 'video') {
    preview = `<video controls preload="metadata" src="${esc(clean)}"></video>`;
  } else if (clean && mime.startsWith('image/')) {
    preview = `<img src="${esc(clean)}" alt="${esc(item.path || 'Uploaded image')}" loading="lazy" />`;
  } else {
    preview = `<span class="media-file-mark">${kind === 'audio' ? '♫' : kind === 'video' ? '▶' : '◇'}</span>`;
  }
  return `<article class="media-card">
    <div class="media-preview-box">${preview}</div>
    <div class="media-meta"><strong title="${esc(item.path || '')}">${esc(item.title || item.name || item.path || item.publicPath || 'Untitled')}</strong><span>${esc(titleCase(String(kind)))} · ${esc(formatBytes(item.sizeBytes))}</span></div>
    <div class="media-actions">
      <button type="button" class="btn btn-outline btn-sm" data-media-copy="${index}">Copy URL</button>
      <button type="button" class="btn btn-ghost btn-sm" data-media-delete="${index}">Delete</button>
    </div>
  </article>`;
}

async function publishMediaPost(item, title) {
  if (!item || !['image', 'video'].includes(item.kind) || !item.publicPath) return false;
  const resolved = String(title || item.title || item.name || '').trim().slice(0, 200) ||
    String(item.path || 'Media').split('/').pop();
  await api('media-posts/save', {
    method: 'POST',
    body: { title: resolved, mediaPath: item.path, kind: item.kind },
  });
  return true;
}

function renderMediaPosts(items) {
  state.mediaPosts = Array.isArray(items) ? items : [];
  const count = $('#mediaPostCount');
  const list = $('#mediaPostList');
  const picker = $('#mediaPostAsset');
  if (count) count.textContent = `${state.mediaPosts.length} post${state.mediaPosts.length === 1 ? '' : 's'}`;
  if (list) {
    list.innerHTML = state.mediaPosts.length
      ? state.mediaPosts.map((post, index) => `<div class="media-post-item">
        <span><strong>${esc(post.title || 'Untitled')}</strong><small>${esc(titleCase(String(post.kind || 'image')))} · ${esc(formatDate(post.publishedAt || post.createdAt))}</small></span>
        <button type="button" class="btn btn-ghost btn-sm" data-media-post-edit="${index}">Rename</button>
        <button type="button" class="btn btn-ghost btn-sm" data-media-post-delete="${index}">Remove</button>
      </div>`).join('')
      : '<p class="panel-note">Nothing published yet.</p>';
  }
  if (picker) {
    const previous = picker.value;
    const choices = state.media.filter((item) => ['image', 'video'].includes(item.kind) &&
      (item.publicPath || /^https?:\/\//i.test(String(item.url || ''))));
    picker.innerHTML = choices.length
      ? choices.map((item) => `<option value="${esc(item.path || '')}">${esc(item.title || item.name || item.path || 'Media')}</option>`).join('')
      : '<option value="">Upload an image or video first</option>';
    if (previous && Array.from(picker.options).some((option) => option.value === previous)) picker.value = previous;
  }
}

async function loadMedia(token = state.navToken) {
  const [data, postData] = await Promise.all([
    api('media/list', { method: 'GET' }),
    api('media-posts/list', { method: 'GET' }),
  ]);
  if (!isCurrentSection('media', token)) return;
  state.media = Array.isArray(data.items) ? data.items : [];
  renderMediaPosts(postData.items);
  $('#mediaCount').textContent = `${state.media.length} file${state.media.length === 1 ? '' : 's'}`;
  $('#mediaList').innerHTML = state.media.length
    ? state.media.map(mediaCardHtml).join('')
    : emptyState('The library is empty. Upload an image, audio file, video or document.');
}

function setUploadProgress(message, percent) {
  const bar = $('#uploadBar');
  const note = $('#uploadNote');
  const wrap = $('#uploadProgress');
  if (wrap) wrap.hidden = false;
  if (bar) bar.style.width = `${Math.max(0, Math.min(100, Number(percent) || 0))}%`;
  if (note) note.textContent = message;
}

async function copyText(text) {
  if (!text) throw new Error('This item has no public URL to copy.');
  try {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      await navigator.clipboard.writeText(text);
    } else {
      const area = document.createElement('textarea');
      area.value = text;
      area.style.position = 'fixed';
      area.style.opacity = '0';
      document.body.appendChild(area);
      area.select();
      const copied = document.execCommand('copy');
      area.remove();
      if (!copied) throw new Error('Copy was blocked by the browser.');
    }
    toast('URL copied to clipboard.');
  } catch (error) {
    toast(error.message || 'Could not copy the URL.', 'error');
  }
}

/* ------------------------------------------------------------------ *
 * Backups
 * ------------------------------------------------------------------ */

function renderBackups() {
  const host = $('#backupList');
  if (!state.backups.length) {
    host.innerHTML = `<tr><td colspan="6">${emptyState('No backups yet. Create a full website snapshot.')}</td></tr>`;
    return;
  }
  host.innerHTML = state.backups.map((item, index) => `<tr>
    <td class="cell-strong">${esc(item.filename || 'Backup')}</td>
    <td>${esc(item.version || '—')}</td>
    <td>${esc(formatBytes(item.sizeBytes))}</td>
    <td>${esc(formatDate(item.createdAt, true))}</td>
    <td>${esc(formatDate(item.verifiedAt, true))}</td>
    <td><div class="cell-actions">
      <button type="button" class="btn btn-outline btn-sm" data-backup-download="${index}">Download</button>
      <button type="button" class="btn btn-ghost btn-sm" data-backup-verify="${index}">Verify</button>
      <button type="button" class="btn btn-ghost btn-sm" data-backup-restore="${index}">Restore</button>
      <button type="button" class="btn btn-ghost btn-sm" data-backup-delete="${index}">Delete</button>
    </div></td>
  </tr>`).join('');
}

async function loadBackups(token = state.navToken) {
  const data = await api('backups/list', { method: 'GET' });
  if (!isCurrentSection('backups', token)) return;
  state.backups = Array.isArray(data.items) ? data.items : [];
  renderBackups();
}

async function downloadBackup(item) {
  if (!item?.url) throw new Error('This backup has no download URL.');
  const url = new URL(item.url, location.href).toString();
  let response = await fetch(url, { credentials: 'include', cache: 'no-store' });
  if (response.status === 401) {
    // A cookie issued moments ago may not yet be visible to every edge. The
    // signed cookie authenticates immediately on auth/session; never log the
    // owner out on the first failed download.
    try {
      const check = await api('auth/session', { method: 'GET' }, false);
      if (check.authenticated) response = await fetch(url, { credentials: 'include', cache: 'no-store' });
    } catch (_) { /* fall through to the normal session-loss path */ }
  }
  if (response.status === 401) handleSessionLoss('Your session expired. Please sign in again.');
  if (!response.ok) throw new Error(`Download failed (${response.status}).`);
  const blob = await response.blob();
  const link = document.createElement('a');
  link.href = URL.createObjectURL(blob);
  link.download = item.filename || 'website-backup.zip';
  document.body.appendChild(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(link.href), 2000);
  toast('Backup downloaded.');
}

function renderRestorePreview(preview) {
  const host = $('#restorePreview');
  if (!preview) {
    host.innerHTML = emptyState('Preview a snapshot or uploaded archive first.');
    return;
  }
  const counts = preview.counts && typeof preview.counts === 'object'
    ? Object.entries(preview.counts).map(([key, value]) => `<span>${esc(key)}: ${esc(formatNumber(value))}</span>`).join('')
    : '';
  const rawFiles = Array.isArray(preview.files) ? preview.files : [];
  const files = rawFiles.slice(0, 40).map((file) => `<li>${esc(typeof file === 'string' ? file : file?.path || file?.name || 'file')}</li>`).join('');
  const more = rawFiles.length > 40 ? `<li>…and ${rawFiles.length - 40} more</li>` : '';
  host.innerHTML = `<h4>${esc(preview.version || 'Backup preview')}</h4>
    <p>Created ${esc(formatDate(preview.createdAt, true))}</p>
    <div class="restore-counts">${counts}</div>
    ${files || more ? `<ul>${files}${more}</ul>` : ''}`;
}

async function previewRestore(button) {
  await runButton(button, async () => {
    const file = $('#restoreFile').files && $('#restoreFile').files[0];
    if (!file) throw new Error('Choose a backup file to preview first.');
    const dataBase64 = await blobToBase64(file);
    state.pendingRestore = { dataBase64, filename: file.name };
    const data = await api('backups/restore-preview', { method: 'POST', body: state.pendingRestore });
    state.restorePreview = data.preview || null;
    renderRestorePreview(state.restorePreview);
    $('#restoreConfirm').disabled = false;
    toast('Backup preview ready. Review it before confirming.');
  }, $('#globalError'));
}

async function prepareStoredRestore(item, button) {
  await runButton(button, async () => {
    state.pendingRestore = { id: item.id };
    const data = await api('backups/restore-preview', { method: 'POST', body: state.pendingRestore });
    state.restorePreview = data.preview || null;
    renderRestorePreview(state.restorePreview);
    $('#restoreConfirm').disabled = false;
    $('#restorePanel').scrollIntoView({ behavior: 'smooth', block: 'center' });
    toast('Snapshot preview ready. Review it before confirming.');
  }, $('#globalError'));
}

async function confirmRestore(button) {
  if (!state.pendingRestore) {
    toast('Preview a backup before restoring.', 'error');
    return;
  }
  const agreed = await confirmAction(
    'Restore this backup?',
    'The server will create a safety backup first, then overwrite the current site data with this snapshot. This cannot be undone from the console.',
    'Yes, restore now',
    true
  );
  if (!agreed) return;
  await runButton(button, async () => {
    const data = await api('backups/restore', { method: 'POST', body: { ...state.pendingRestore, confirmed: true } });
    toast(`Restore started${data.restoreId ? ` (${data.restoreId})` : ''}.`);
    state.pendingRestore = null;
    state.restorePreview = null;
    $('#restoreConfirm').disabled = true;
    $('#restoreFile').value = '';
    renderRestorePreview(null);
    await Promise.all([loadBackups(), loadDashboard()]);
  }, $('#globalError'));
}

/* ------------------------------------------------------------------ *
 * Security
 * ------------------------------------------------------------------ */

async function logout(button) {
  await runButton(button, async () => {
    await api('auth/logout', { method: 'POST' });
    state.session = { authenticated: false, username: '', csrfToken: '', expiresAt: '' };
    clearCaches();
    showLogin();
    toast('Signed out.');
  }, $('#globalError'));
}

async function changeCredentials() {
  const button = $('#changeCredentials');
  await runButton(button, async () => {
    const currentPassword = $('#currentPassword').value;
    const newUsername = $('#newUsername').value.trim();
    const newPassword = $('#newPassword').value;
    if (!currentPassword || !newUsername || !newPassword) throw new Error('Fill in all three credential fields.');
    await api('auth/change-credentials', {
      method: 'POST',
      body: { currentPassword, newUsername, newPassword }
    });
    await refreshSession(false);
    updateSessionUser();
    $('#securityForm').reset();
    showInline($('#securityStatus'), 'Credentials updated. Keep the new details somewhere safe.', 'success');
    toast('Credentials updated.');
  }, $('#securityStatus'));
}

/* ------------------------------------------------------------------ *
 * Events
 * ------------------------------------------------------------------ */

function bindGlobalEvents() {
  document.addEventListener('click', (event) => {
    const nav = event.target.closest('[data-section]');
    if (nav) {
      navigate(nav.dataset.section);
      return;
    }
    const tab = event.target.closest('[data-diary-tab]');
    if (tab) {
      setDiaryTab(tab.dataset.diaryTab, tab);
      return;
    }
    const skillAdd = event.target.closest('[data-skill-add]');
    if (skillAdd) {
      const rows = skillAdd.closest('[data-skills-field]')?.querySelector('[data-skill-rows]');
      if (rows) rows.insertAdjacentHTML('beforeend', skillRowHtml({ label: '', level: 50, value: 50 }, rows.children.length));
      return;
    }
    const skillUp = event.target.closest('[data-skill-up], [data-skill-down]');
    if (skillUp) {
      moveRepeatableRow(skillUp, 'data-skill-up', 'data-skill-down', '[data-skill-row]');
      return;
    }
    const skillRemove = event.target.closest('[data-skill-remove]');
    if (skillRemove) {
      const row = skillRemove.closest('[data-skill-row]');
      const name = row?.querySelector('[data-skill-label]')?.value;
      if (row) confirmRowRemove('skill', name).then((yes) => { if (yes) row.remove(); });
      return;
    }
    const infoAdd = event.target.closest('[data-info-add]');
    if (infoAdd) {
      const rows = infoAdd.closest('[data-info-rows-field]')?.querySelector('[data-info-rows]');
      if (rows) rows.insertAdjacentHTML('beforeend', infoItemRowHtml({}, rows.children.length));
      return;
    }
    const infoUp = event.target.closest('[data-info-up], [data-info-down]');
    if (infoUp) {
      moveRepeatableRow(infoUp, 'data-info-up', 'data-info-down', '[data-info-row]');
      return;
    }
    const infoRemove = event.target.closest('[data-info-remove]');
    if (infoRemove) {
      const row = infoRemove.closest('[data-info-row]');
      const name = row?.querySelector('[data-info-label]')?.value;
      if (row) confirmRowRemove('information field', name).then((yes) => { if (yes) row.remove(); });
      return;
    }
    const serviceAdd = event.target.closest('[data-service-add]');
    if (serviceAdd) {
      const rows = serviceAdd.closest('[data-services-field]')?.querySelector('[data-service-rows]');
      if (rows) rows.insertAdjacentHTML('beforeend', serviceRowHtml({}, rows.children.length));
      return;
    }
    const serviceRemove = event.target.closest('[data-service-remove]');
    if (serviceRemove) {
      const row = serviceRemove.closest('[data-service-row]');
      const title = row?.querySelector('[data-service-title]')?.value;
      if (row) confirmRowRemove('work item', title).then((yes) => { if (yes) row.remove(); });
      return;
    }
    const applyMusic = event.target.closest('[data-apply-music]');
    if (applyMusic) {
      runControl(applyMusic, applyMusicNow, $('#globalError'));
      return;
    }
    const modal = event.target.closest('#confirmModal');
    if (modal) return;
  });

  document.addEventListener('change', (event) => {
    const target = event.target;
    const select = target.closest('[data-media-select]');
    if (select) {
      setMediaFieldValue(select.dataset.mediaSelect, select.value);
      return;
    }
    const picker = target.closest('[data-media-upload]');
    if (picker) {
      runControl(picker, () => uploadForPicker(picker), $('#globalError'));
      return;
    }
    const contact = target.closest('[data-contact-status]');
    if (contact) {
      const item = state.contacts[Number(contact.dataset.contactStatus)];
      if (!item) return;
      runControl(contact, async () => {
        await api('contact/update', { method: 'POST', body: { id: item.id, status: contact.value } });
        toast('Message status updated.');
        await loadContacts();
      }, $('#globalError'));
      return;
    }
    if (target.id === 'restoreFile') {
      state.pendingRestore = null;
      state.restorePreview = null;
      $('#restoreConfirm').disabled = true;
      renderRestorePreview(null);
    }
  });

  document.addEventListener('input', (event) => {
    const input = event.target.closest('[data-media-input]');
    if (input) updateMediaPreviewFromInput(input);
  });
}

function updateMediaPreviewFromInput(input) {
  const key = input.dataset.mediaInput;
  $$(`[data-media-preview="${key}"]`).forEach((node) => { node.innerHTML = mediaPreviewHtml(input.value); });
}

function bindStaticEvents() {
  $('#loginForm').addEventListener('submit', (event) => {
    event.preventDefault();
    const button = $('#loginButton');
    runButton(button, async () => {
      clearInline($('#loginError'));
      const data = await api('auth/login', {
        method: 'POST',
        body: {
          username: $('#loginUsername').value.trim(),
          password: $('#loginPassword').value
        }
      });
      const confirmed = await confirmSessionAfterLogin();
      state.session = {
        authenticated: true,
        username: confirmed.username || data.username || '',
        csrfToken: confirmed.csrfToken || data.csrfToken || '',
        expiresAt: confirmed.expiresAt || data.expiresAt || ''
      };
      showApp();
      navigate('dashboard');
      toast(`Welcome, ${state.session.username || 'admin'}.`);
    }, $('#loginError'));
  });

  $('#logoutButton').addEventListener('click', (event) => logout(event.currentTarget));
  $('#securityLogout').addEventListener('click', (event) => logout(event.currentTarget));

  $('#refreshDashboard').addEventListener('click', (event) => runButton(event.currentTarget, loadDashboard, $('#globalError')));
  $('#refreshActivity').addEventListener('click', (event) => runButton(event.currentTarget, loadDashboard, $('#globalError')));

  $('#settingsForm').addEventListener('submit', (event) => {
    event.preventDefault();
    const button = $('#saveSettings');
    runButton(button, async () => {
      const settings = collectSettings();
      const dynamicChanged = dynamicSettingsChanged(settings);
      if (dynamicChanged) {
        const agreed = await confirmAction(
          'Apply these edits?',
          'Your Skills, Information and “What I can do” changes will be saved to the website database and shown to visitors. Continue?',
          'Save changes',
          false
        );
        if (!agreed) return;
      }
      const saved = await api('site/update', { method: 'POST', body: { settings } });
      state.settings = saved?.settings || settings;
      if (dynamicChanged) announceSettingsUpdate();
      showInline($('#settingsStatus'), 'Settings saved successfully.', 'success');
      toast('Site settings saved.');
    }, $('#settingsStatus'));
  });

  const viewDiaryPassword = $('#viewDiaryPanelPassword');
  if (viewDiaryPassword) {
    viewDiaryPassword.addEventListener('click', async () => {
      const field = $('#diaryPanelSavedPassword');
      if (!field || viewDiaryPassword.disabled) return;
      viewDiaryPassword.disabled = true;
      try {
        if (field.type === 'text') {
          field.type = 'password';
        } else {
          if (!field.value) {
            const data = await api('diary/password-view', { method: 'GET' });
            field.value = String(data.password || '');
          }
          if (!field.value) throw new Error('No saved password copy is available. Set a new password below.');
          field.type = 'text';
        }
      } catch (error) {
        showError(error, $('#diaryPanelStatus'));
      } finally {
        viewDiaryPassword.disabled = false;
        viewDiaryPassword.textContent = field.type === 'text' ? 'Hide' : 'Show';
      }
    });
  }

  $('#saveDiaryPanelPassword').addEventListener('click', (event) => runButton(event.currentTarget, async () => {
    let clear = $('#diaryPanelClear').checked;
    let clearExpiry = $('#diaryPanelClearExpiry')?.checked === true;
    let clearTimerNote = $('#diaryPanelClearTimerNote').checked;
    const timerNote = $('#diaryPanelTimerNote');
    const noteText = String(timerNote?.value || '').trim();

    if (clear) {
      const agreed = await confirmAction(
        'Remove the diary password?',
        'The timer message and any TIME CAPSULE stay saved. Existing locked posts will need a new password.',
        'Remove password',
        true
      );
      clear = agreed;
      const box = $('#diaryPanelClear');
      if (box) box.checked = false;
    }
    if (clearExpiry) {
      const agreed = await confirmAction(
        'Remove the password timer?',
        'The password and its saved message stay exactly as they are.',
        'Remove timer',
        true
      );
      clearExpiry = agreed;
      const box = $('#diaryPanelClearExpiry');
      if (box) box.checked = false;
    }
    if (clearTimerNote) {
      const agreed = await confirmAction(
        'Remove the saved timer message?',
        'The message and its TIME CAPSULE will be hidden from visitors immediately. You can write a new one any time.',
        'Remove message',
        true
      );
      clearTimerNote = agreed;
      const box = $('#diaryPanelClearTimerNote');
      if (box) box.checked = false;
    }

    const requestedExpiry = clear || clearExpiry ? '' : fromInputDate($('#diaryPanelExpiresAt').value);
    const saved = await api('diary/password-save', {
      method: 'POST',
      body: {
        password: clear ? '' : $('#diaryPanelPassword').value,
        clearPassword: clear,
        clearExpiry,
        ttlMinutes: Number($('#diaryPanelTtl').value || 0),
        expiresAt: requestedExpiry,
      },
    });
    const revealAt = String(saved.item?.passwordExpiresAt || requestedExpiry);
    let noteResult = '';
    if (clearTimerNote) {
      await api('timed-reveal/save', { method: 'POST', body: { clear: true } });
      noteResult = ' The saved timer message and TIME CAPSULE were removed.';
    } else if (noteText && revealAt) {
      await api('timed-reveal/save', {
        method: 'POST',
        body: { title: 'A note for later', body: noteText, revealAt },
      });
      noteResult = ' The timer message was saved and will float up when the timer ends.';
    } else if (noteText) {
      noteResult = ' The saved timer message is unchanged.';
    }

    await loadDiaryGlobalMeta();
    await loadTimedRevealAdmin();
    announceSettingsUpdate();
    const main = clear
      ? 'Diary password removed. It no longer opens private posts.'
      : clearExpiry
        ? 'Password timer removed. The password and message were kept.'
        : 'Diary password saved. Share it privately with the people you allow.';
    showInline($('#diaryPanelStatus'), main + noteResult, 'success');
    toast(clear ? 'Diary password removed.' : clearExpiry ? 'Password timer removed.' : 'Diary password saved.');
  }, $('#diaryPanelStatus')));

  $('#saveTimedReveal').addEventListener('click', (event) => runButton(event.currentTarget, async () => {
    let clear = $('#timedRevealClear').checked;
    const revealAt = fromInputDate($('#timedRevealAt').value);
    if (!clear && !revealAt) throw new Error('Choose a valid reveal date and time.');
    if (clear) {
      const agreed = await confirmAction(
        'Remove this TIME CAPSULE?',
        'The note will disappear and private diary posts will be locked again behind the shared password.',
        'Remove capsule',
        true
      );
      clear = agreed;
      const box = $('#timedRevealClear');
      if (box) box.checked = false;
      if (!clear) return;
    }
    const saved = await api('timed-reveal/save', {
      method: 'POST',
      body: {
        clear,
        title: $('#timedRevealTitle').value,
        body: $('#timedRevealBody').value,
        revealAt,
      },
    });
    await loadTimedRevealAdmin();
    await loadDiaryGlobalMeta();
    announceSettingsUpdate();
    showInline(
      $('#timedRevealStatus'),
      clear
        ? 'Timed note removed. Private diary posts are back behind the shared password.'
        : `Saved. It unlocks for everyone on ${formatDate(saved.item?.revealAt, true)}, then opens every published private diary post.`,
      'success'
    );
  }, $('#timedRevealStatus')));

  $('#refreshBlog').addEventListener('click', (event) => runButton(event.currentTarget, loadBlogList, $('#globalError')));
  $('#newBlog').addEventListener('click', (event) => openBlogEditor(null, null, event.currentTarget));
  $('#backBlog').addEventListener('click', showBlogList);
  $('#blogSaveDraft').addEventListener('click', (event) => saveBlog('draft', event.currentTarget));
  $('#blogPublish').addEventListener('click', (event) => saveBlog('published', event.currentTarget));
  $('#blogForm').addEventListener('submit', (event) => { event.preventDefault(); $('#blogSaveDraft').click(); });
  $('#blogList').addEventListener('click', (event) => {
    const edit = event.target.closest('[data-blog-edit]');
    if (edit) { openBlogEditor(null, Number(edit.dataset.blogEdit), edit); return; }
    const remove = event.target.closest('[data-blog-delete]');
    if (!remove) return;
    const item = state.blogs[Number(remove.dataset.blogDelete)];
    if (!item) return;
    confirmAction('Delete this post?', `“${item.title || 'Untitled post'}” will be permanently removed.`, 'Delete post', true).then((yes) => {
      if (!yes) return;
      runButton(remove, async () => {
        await api('blog/delete', { method: 'POST', body: { id: item.id } });
        toast('Post deleted.');
        await loadBlogList();
      }, $('#globalError'));
    });
  });

  $('#refreshDiary').addEventListener('click', (event) => runButton(event.currentTarget, () => loadDiarySection('posts'), $('#globalError')));
  $('#newDiary').addEventListener('click', (event) => openDiaryEditor(null, null, event.currentTarget));
  $('#backDiary').addEventListener('click', showDiaryList);
  $('#diarySaveDraft').addEventListener('click', (event) => saveDiary('draft', event.currentTarget));
  $('#diaryPublish').addEventListener('click', (event) => saveDiary('published', event.currentTarget));
  $('#diaryForm').addEventListener('submit', (event) => { event.preventDefault(); $('#diarySaveDraft').click(); });
  $('#diaryList').addEventListener('click', (event) => {
    const edit = event.target.closest('[data-diary-edit]');
    if (edit) { openDiaryEditor(null, Number(edit.dataset.diaryEdit), edit); return; }
    const remove = event.target.closest('[data-diary-delete]');
    if (!remove) return;
    const item = state.diaries[Number(remove.dataset.diaryDelete)];
    if (!item) return;
    confirmAction('Delete this private entry?', `“${item.title || 'Untitled entry'}” and its encrypted body will be removed.`, 'Delete entry', true).then((yes) => {
      if (!yes) return;
      runButton(remove, async () => {
        await api('diary/delete', { method: 'POST', body: { id: item.id } });
        announceSettingsUpdate();
        toast('Private entry deleted.');
        await loadDiarySection('posts');
      }, $('#globalError'));
    });
  });

  $('#refreshRequests').addEventListener('click', (event) => runButton(event.currentTarget, () => loadDiarySection('requests'), $('#globalError')));
  $('#refreshVisitors').addEventListener('click', (event) => runButton(event.currentTarget, () => loadDiarySection('visitors'), $('#globalError')));
  $('#requestList').addEventListener('click', (event) => {
    const action = event.target.closest('[data-request-action]');
    if (!action) return;
    const item = state.requests[Number(action.dataset.index)];
    if (!item) return;
    const decision = action.dataset.requestAction;
    const proceed = decision === 'revoked'
      ? confirmAction('Revoke this reader?', `Access for ${item.email || 'this person'} will be withdrawn.`, 'Revoke access', true)
      : Promise.resolve(true);
    proceed.then((yes) => {
      if (!yes) return;
      runButton(action, async () => {
        await api('diary/decide-request', { method: 'POST', body: { id: item.id, decision } });
        toast(`Request ${decision}.`);
        await loadDiarySection('requests');
      }, $('#globalError'));
    });
  });
  $('#visitorList').addEventListener('click', (event) => {
    const action = event.target.closest('[data-visitor-revoke]');
    if (!action) return;
    const item = state.visitors[Number(action.dataset.visitorRevoke)];
    if (!item) return;
    confirmAction('Revoke visitor access?', `${item.email || 'This visitor'} will lose access immediately.`, 'Revoke access', true).then((yes) => {
      if (!yes) return;
      runButton(action, async () => {
        await api('diary/revoke-visitor', { method: 'POST', body: { id: item.id } });
        toast('Visitor access revoked.');
        await loadDiarySection('visitors');
      }, $('#globalError'));
    });
  });

  $('#refreshContact').addEventListener('click', (event) => runButton(event.currentTarget, loadContacts, $('#globalError')));
  $('#contactList').addEventListener('click', (event) => {
    const remove = event.target.closest('[data-contact-delete]');
    if (!remove) return;
    const item = state.contacts[Number(remove.dataset.contactDelete)];
    if (!item) return;
    confirmAction('Delete this message?', `The message from ${item.name || item.email || 'this person'} will be removed.`, 'Delete message', true).then((yes) => {
      if (!yes) return;
      runButton(remove, async () => {
        await api('contact/delete', { method: 'POST', body: { id: item.id } });
        toast('Message deleted.');
        await loadContacts();
      }, $('#globalError'));
    });
  });

  $('#refreshMedia').addEventListener('click', (event) => runButton(event.currentTarget, loadMedia, $('#globalError')));
  $('#uploadMedia').addEventListener('click', (event) => {
    runButton(event.currentTarget, async () => {
      const input = $('#mediaFileInput');
      const files = Array.from(input.files || []);
      if (!files.length) throw new Error('Choose at least one file first.');
      const isPublic = $('#mediaPublic').checked;
      const shouldPublish = $('#mediaPublish').checked;
      const requestedTitle = $('#mediaUploadTitle').value.trim();
      input.disabled = true;
      try {
        for (let fileIndex = 0; fileIndex < files.length; fileIndex += 1) {
          const file = files[fileIndex];
          setUploadProgress(`Uploading ${file.name} (${fileIndex + 1}/${files.length})…`, (fileIndex / files.length) * 100);
          const item = await uploadFile(file, isPublic, null, (percent, chunk, total) => {
            const overall = ((fileIndex + percent / 100) / files.length) * 100;
            setUploadProgress(`${file.name} — chunk ${chunk}/${total}`, overall);
          }, files.length === 1 ? requestedTitle : (requestedTitle ? `${requestedTitle} ${fileIndex + 1}` : ''));
          if (shouldPublish && isPublic) {
            await publishMediaPost(item, files.length === 1 ? requestedTitle : (requestedTitle ? `${requestedTitle} ${fileIndex + 1}` : ''));
          }
        }
        setUploadProgress('Upload complete.', 100);
        input.value = '';
        $('#mediaUploadTitle').value = '';
        await loadMedia();
        toast(`${files.length} file${files.length === 1 ? '' : 's'} uploaded.`);
      } finally {
        input.disabled = false;
      }
    }, $('#globalError'));
  });
  $('#mediaLinkAdd').addEventListener('click', (event) => runButton(event.currentTarget, async () => {
    const url = $('#mediaLinkInput').value.trim();
    if (!url) throw new Error('Enter a URL first.');
    const name = $('#mediaLinkLabel').value.trim();
    const result = await api('media/add-link', {
      method: 'POST',
      body: { url, name, title: name },
    });
    if ($('#mediaLinkPublish').checked && result.item) {
      await publishMediaPost(result.item, name);
    }
    $('#mediaLinkInput').value = '';
    $('#mediaLinkLabel').value = '';
    setUploadProgress('Link added to your library.', 100);
    await loadMedia();
    toast('Link added. Open Blog or Diary and use Insert → Media to place it in a post.');
  }, $('#globalError')));
  $('#mediaList').addEventListener('click', (event) => {
    const copy = event.target.closest('[data-media-copy]');
    if (copy) {
      const item = state.media[Number(copy.dataset.mediaCopy)];
      if (item) copyText(mediaPublicUrl(item) || mediaPreviewUrl(item));
      return;
    }
    const remove = event.target.closest('[data-media-delete]');
    if (!remove) return;
    const item = state.media[Number(remove.dataset.mediaDelete)];
    if (!item) return;
    confirmAction('Delete this item?', `${item.path || 'This item'} will be removed from your library.`, 'Delete item', true).then((yes) => {
      if (!yes) return;
      runButton(remove, async () => {
        await api('media/delete', { method: 'POST', body: { path: item.path } });
        toast('File deleted.');
        await loadMedia();
      }, $('#globalError'));
    });
  });

  $('#mediaPostAsset').addEventListener('change', (event) => {
    const item = state.media.find((entry) => entry.path === event.target.value);
    const title = $('#mediaPostTitleInput');
    if (item && title && !title.value.trim()) title.value = item.title || item.name || '';
  });
  $('#mediaPostPublish').addEventListener('click', (event) => runButton(event.currentTarget, async () => {
    const mediaPath = $('#mediaPostAsset').value;
    const item = state.media.find((entry) => entry.path === mediaPath);
    if (!item) throw new Error('Add an image or video to your library first.');
    await publishMediaPost(item, $('#mediaPostTitleInput').value.trim());
    $('#mediaPostTitleInput').value = '';
    setUploadProgress('Media post published below Personal Diary.', 100);
    toast('Media post published. It will scroll in the gallery below Personal Diary.');
    await loadMedia();
  }, $('#globalError')));
  $('#mediaPostList').addEventListener('click', (event) => {
    const edit = event.target.closest('[data-media-post-edit]');
    if (edit) {
      const post = state.mediaPosts[Number(edit.dataset.mediaPostEdit)];
      if (!post) return;
      promptText('New media post title', post.title || '', 'Save title').then((title) => {
        if (title === null) return;
        if (!title || title.length > 200) {
          toast('Enter a title between 1 and 200 characters.');
          return;
        }
        runButton(edit, async () => {
          await api('media-posts/save', {
            method: 'POST',
            body: { id: post.id, title, mediaPath: post.mediaPath, kind: post.kind },
          });
          toast('Media post renamed.');
          await loadMedia();
        }, $('#globalError'));
      });
      return;
    }
    const remove = event.target.closest('[data-media-post-delete]');
    if (!remove) return;
    const post = state.mediaPosts[Number(remove.dataset.mediaPostDelete)];
    if (!post) return;
    confirmAction('Remove this media post?', `“${post.title || 'Untitled'}” will be hidden from the public gallery. The file stays in your library.`, 'Remove post', true).then((yes) => {
      if (!yes) return;
      runButton(remove, async () => {
        await api('media-posts/delete', { method: 'POST', body: { id: post.id } });
        toast('Media post removed.');
        await loadMedia();
      }, $('#globalError'));
    });
  });

  $('#refreshBackups').addEventListener('click', (event) => runButton(event.currentTarget, loadBackups, $('#globalError')));
  $('#createBackup').addEventListener('click', (event) => {
    runButton(event.currentTarget, async () => {
      const data = await api('backups/create', { method: 'POST' });
      toast('Full website backup created.');
      await loadBackups();
      if (data.item) toast(`Snapshot: ${data.item.filename || data.item.id}`);
    }, $('#globalError'));
  });
  $('#backupList').addEventListener('click', (event) => {
    const download = event.target.closest('[data-backup-download]');
    if (download) {
      const item = state.backups[Number(download.dataset.backupDownload)];
      if (item) runButton(download, () => downloadBackup(item), $('#globalError'));
      return;
    }
    const verify = event.target.closest('[data-backup-verify]');
    if (verify) {
      const item = state.backups[Number(verify.dataset.backupVerify)];
      if (item) runButton(verify, async () => {
        await api('backups/verify', { method: 'POST', body: { id: item.id } });
        toast('Backup verified.');
        await loadBackups();
      }, $('#globalError'));
      return;
    }
    const restore = event.target.closest('[data-backup-restore]');
    if (restore) {
      const item = state.backups[Number(restore.dataset.backupRestore)];
      if (item) prepareStoredRestore(item, restore);
      return;
    }
    const remove = event.target.closest('[data-backup-delete]');
    if (!remove) return;
    const item = state.backups[Number(remove.dataset.backupDelete)];
    if (!item) return;
    confirmAction('Delete this backup?', `${item.filename || 'This snapshot'} will be permanently removed.`, 'Delete backup', true).then((yes) => {
      if (!yes) return;
      runButton(remove, async () => {
        await api('backups/delete', { method: 'POST', body: { id: item.id } });
        toast('Backup deleted.');
        await loadBackups();
      }, $('#globalError'));
    });
  });
  $('#previewRestore').addEventListener('click', (event) => previewRestore(event.currentTarget));
  $('#restoreConfirm').addEventListener('click', (event) => confirmRestore(event.currentTarget));

  $('#securityForm').addEventListener('submit', (event) => {
    event.preventDefault();
    clearInline($('#securityStatus'));
    changeCredentials();
  });
}

/* ------------------------------------------------------------------ *
 * Boot
 * ------------------------------------------------------------------ */

async function init() {
  bindGlobalEvents();
  bindStaticEvents();
  let bootError = '';
  try {
    const data = await api('auth/session', { method: 'GET' });
    state.session = {
      authenticated: Boolean(data.authenticated),
      username: data.username || '',
      csrfToken: data.csrfToken || '',
      expiresAt: data.expiresAt || ''
    };
  } catch (error) {
    bootError = error.message || 'Session check failed.';
    state.session = { authenticated: false, username: '', csrfToken: '', expiresAt: '' };
  }
  $('#boot').hidden = true;
  if (state.session.authenticated) {
    showApp();
    navigate(initialSection());
  } else {
    showLogin(bootError);
  }
}

if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
else init();
