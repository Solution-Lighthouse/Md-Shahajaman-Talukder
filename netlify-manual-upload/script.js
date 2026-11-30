/* =========================================================
   Professional personal site — frontend logic
   Dark only · English default · bilingual UI · password diary
   Side reveals · twinkling star particles · silent admin-controlled music
   No password, API key or secret is ever written here.
   ========================================================= */

'use strict';

const SITE_CONFIG = {
  contactEmail: 'hello@example.com',
  musicFile: '',
  musicEnabled: false,
  musicVolume: 55
};

const API_ENDPOINT = '/.netlify/functions/api';

/* Non-critical work (music player, analytics) waits for idle time so it never
   competes with first paint on a phone. */
const scheduleIdle = (fn) => (
  typeof window.requestIdleCallback === 'function'
    ? window.requestIdleCallback(fn, { timeout: 2500 })
    : window.setTimeout(fn, 600)
);

/* One independent scroller per list: the public blog and the media strip
   under Personal Diary can both drift at the same time without cancelling
   each other. Declared early so language changes can refresh their labels. */
const autoScrollers = new Map();

/* Optional backend call. The static site keeps working when the API is absent
   or hangs, so never let one request block the static fallbacks forever. */
async function apiCall(route, options = {}) {
  const controller = typeof AbortController === 'function' ? new AbortController() : null;
  const timer = controller ? window.setTimeout(() => controller.abort(), 8000) : 0;
  try {
    const response = await fetch(API_ENDPOINT + '?route=' + encodeURIComponent(route), {
      method: options.method || 'GET',
      credentials: 'same-origin',
      cache: 'no-store',
      signal: controller ? controller.signal : undefined,
      headers: options.body ? { 'Content-Type': 'application/json' } : {},
      body: options.body ? JSON.stringify(options.body) : undefined
    });
    const result = await response.json();
    return { ok: response.ok && result.ok !== false, status: response.status, data: result };
  } catch (error) {
    console.warn('[api]', route, error && error.name ? error.name : error);
    return null;
  } finally {
    if (timer) window.clearTimeout(timer);
  }
}

/* =========================================================
   0. Premium intro loader — EVERY full page load, never stuck.
   Sits above every layer; fades away as soon as the page is ready.
   F5, Ctrl+R, reload() and direct URL opens always replay it.
   Hash-only internal navigation never reloads the document, so it
   does not replay it.
   ========================================================= */
(function initPreloader() {
  const loader = document.getElementById('preloader');
  if (!loader) return;

  const bar = document.getElementById('preloaderBar');
  const track = document.getElementById('preloaderTrack');
  const percentLabel = document.getElementById('preloaderPercent');
  let lastPercent = -1;
  // Intentionally no sessionStorage/localStorage gate here.

  let finished = false;

  function finish() {
    if (finished) return;
    finished = true;
    if (bar) bar.style.width = '100%';
    if (percentLabel) percentLabel.textContent = '100%';
    if (track) track.setAttribute('aria-valuenow', '100');
    document.body.classList.remove('is-loading');
    loader.classList.add('is-hidden');
    // Keep it in the DOM until the original fade-out completes; the next
    // reload starts fresh because no "seen" flag is ever written.
    window.setTimeout(() => { loader.hidden = true; }, 700);
  }

  document.body.classList.add('is-loading');

  const started = performance.now();
  // Light and quick, but long enough to actually see the progress bar.
  const minimum = 2400;
  function tick(now) {
    if (finished) return;
    const progress = Math.min(1, (now - started) / 2200);
    // One DOM write per whole percent instead of one per animation frame.
    const percent = Math.min(100, Math.round(progress * 100));
    if (percent !== lastPercent) {
      lastPercent = percent;
      if (bar) bar.style.width = percent + '%';
      if (percentLabel) percentLabel.textContent = percent + '%';
      if (track) track.setAttribute('aria-valuenow', String(percent));
    }
    if (progress < 1) window.requestAnimationFrame(tick);
  }
  window.requestAnimationFrame(tick);

  // Finish only when both the page and the uploaded brand assets are ready.
  // The hard cap below guarantees it can never get stuck.
  let pageReady = document.readyState === 'complete';
  let settingsReady = false;
  let scheduled = false;
  function onReady() {
    if (scheduled) return;
    scheduled = true;
    window.setTimeout(finish, Math.max(0, minimum - (performance.now() - started)));
  }
  function checkReady() { if (pageReady && settingsReady) onReady(); }
  window.addEventListener('load', () => { pageReady = true; checkReady(); }, { once: true });
  window.addEventListener('site-settings-ready', () => { settingsReady = true; checkReady(); }, { once: true });
  checkReady();
  window.setTimeout(finish, 4000);
})();

/* =========================================================
   1. Bilingual UI (interface only — post bodies stay as authored)
   ========================================================= */
const I18N = {
  bn: {
    navHome: 'হোম', navAbout: 'পরিচয়', navBlog: 'ব্লগ', navPersonal: 'ব্যক্তিগত', navContact: 'যোগাযোগ',
    heroKicker: 'আমার ছোট্ট জগতে স্বাগতম',
    heroTagline: 'ওয়েব ডেভেলপার, কৌতূহলী শিক্ষার্থী এবং লিখতে ভালোবাসি।',
    heroCta: 'আমার কাজ দেখুন',
    metaRole: 'পেশা', metaBase: 'অবস্থান',
    statusAvailable: 'উপলব্ধ',
    portraitCaption: 'প্রতিকৃতি',
    portraitYear: '২০২৬',
    scrollCue: 'নিচে স্ক্রল করুন',
    kickerAbout: '০১ — আমাকে জানুন', titleAbout: 'পরিচয় <span>&amp; লেখা</span>', information: 'তথ্য',
    lblName: 'নাম', lblProfession: 'পেশা', valProfession: 'ফুল-স্ট্যাক ওয়েব ডেভেলপার',
    lblEducation: 'শিক্ষা', valEducation: 'কম্পিউটার সায়েন্সে বিএসসি',
    lblAddress: 'ঠিকানা', valAddress: 'ঢাকা, বাংলাদেশ', lblEmail: 'ইমেইল', lblPhone: 'ফোন',
    bio: 'আমি ওয়েবের জন্য জিনিস তৈরি করি এবং যা শিখি তা লিখে রাখি। এই সাইটটা ইন্টারনেটে আমার ছোট্ট জায়গা — এক পাশে সবার জন্য খোলা নোট, অন্য পাশে পাসওয়ার্ডের পেছনে ব্যক্তিগত ডায়েরি। সবকিছু নিরাপদ কন্ট্রোল প্যানেল থেকে সম্পাদনা করি।',
    skills: 'দক্ষতা',
    servicesTitle: 'আমি যা করতে পারি',
    publicBlog: 'পাবলিক ব্লগ', openToAll: 'সবার জন্য উন্মুক্ত',
    blogNote: 'পোস্টগুলো Markdown-এ লেখা হয় এবং নিরাপদ কন্ট্রোল প্যানেল থেকে প্রকাশ করা হয়।',
    loadingPosts: 'পাবলিক পোস্ট লোড হচ্ছে…',
    publicEmpty: 'এখনো কোনো পাবলিক পোস্ট নেই। কন্ট্রোল প্যানেল থেকে লিখুন।',
    publicError: 'পাবলিক পোস্ট লোড করা যায়নি।',
    mediaGallery: 'মিডিয়া গ্যালারি', mediaNote: 'আপলোড করা ছবি ও ভিডিও এখানে দেখা যায়।',
    loadingMedia: 'মিডিয়া লোড হচ্ছে…', mediaEmpty: 'এখনো কোনো মিডিয়া পোস্ট নেই।',
    readMore: 'আরো পড়ুন', untitled: 'শিরোনামহীন',
    pauseScroll: 'থামান', resumeScroll: 'চালান',
    pauseScrollTitle: 'স্বয়ংক্রিয় স্ক্রলিং থামান', resumeScrollTitle: 'স্বয়ংক্রিয় স্ক্রলিং চালান',
    diaryUnavailable: 'সংযোগ করা যায়নি। পরে আবার চেষ্টা করুন।',
    kickerPersonal: '০২ — শুধু আমার জন্য', titlePersonal: 'ব্যক্তিগত <span>ডায়েরি</span>',
    privateLabel: 'ব্যক্তিগত / AES-256', secureLabel: 'নিরাপদ প্রবেশ',
    lockedTitle: 'ব্যক্তিগত ডায়েরি',
    lockedNote: 'এক পাসওয়ার্ড দিয়ে সব ব্যক্তিগত পোস্ট আনলক করুন।',
    unlockBtn: 'পাসওয়ার্ড দিয়ে আনলক',
    loadingPrivate: 'ব্যক্তিগত পোস্ট ডিক্রিপ্ট হচ্ছে…',
    privateEmpty: 'এখনো কোনো ব্যক্তিগত পোস্ট নেই। কন্ট্রোল প্যানেল থেকে লিখুন।',
    errorTitle: 'পোস্ট লোড করা যায়নি',
    retry: 'আবার চেষ্টা করুন',
    privateLoadError: 'ডায়েরি ফাইলটি লোড করা যায়নি। আবার চেষ্টা করুন।',
    kickerContact: '০৩ — যোগাযোগ', titleContact: 'আমার সাথে <span>যোগাযোগ</span>',
    getInTouch: 'যোগাযোগ করুন', lblLocation: 'অবস্থান',
    findMe: 'নিচের যেকোনো নেটওয়ার্কে আমাকে খুঁজুন।',
    sendMessage: 'বার্তা পাঠান', yourName: 'আপনার নাম', yourEmail: 'আপনার ইমেইল', message: 'বার্তা',
    phName: 'আপনার নাম', phEmail: 'you@example.com', phMessage: 'কিছু লিখুন…',
    openEmail: 'ইমেইল অ্যাপ খুলুন',
    formNote: 'বার্তাগুলো নিরাপদভাবে অ্যাডমিন প্যানেলে সংরক্ষিত হয়।',
    rights: 'সব অধিকার সংরক্ষিত।',
    footerNote: 'HTML, CSS ও JavaScript দিয়ে তৈরি। কন্টেন্ট নিরাপদ কন্ট্রোল প্যানেল থেকে পরিচালিত।',
    passwordTitle: 'ব্যক্তিগত ডায়েরি আনলক করুন',
    passwordNote: 'ব্যক্তিগত পোস্ট পড়তে আপনার পাসওয়ার্ড দিন।',
    phPassword: 'পাসওয়ার্ড দিন',
    lblEmailAddress: 'ইমেইল ঠিকানা',
    phAccessCode: 'অনুমোদিত অ্যাক্সেস কোড',
    unlockFieldsNeeded: 'পাসওয়ার্ড অথবা বৈধ ইমেইল ও অ্যাক্সেস কোড দিন।',
    passwordWrong: 'পাসওয়ার্ড ভুল। আবার চেষ্টা করুন।',
    passwordExpired: 'এই পাসওয়ার্ডের মেয়াদ শেষ হয়ে গেছে। নতুন পাসওয়ার্ডের জন্য অ্যাডমিনকে জিজ্ঞেস করুন।',
    passwordNeed: 'এই এন্ট্রির জন্য পাসওয়ার্ড সেট করা নেই। কন্ট্রোল প্যানেল থেকে যোগ করুন।',
    passwordReadyHint: 'আপনার পাসওয়ার্ড দিয়ে ব্যক্তিগত ডায়েরি খুলুন।',
    diaryPublicHint: 'TIME CAPSULE শেষ — ব্যক্তিগত ডায়েরি এখন সবার জন্য উন্মুক্ত।',
    passwordMissingHint: 'এখনো কোনো পাসওয়ার্ড সেট করা হয়নি। অ্যাডমিন কন্ট্রোল প্যানেল থেকে সেট করুন।',
    diaryExpiryCountdown: 'পাসওয়ার্ড টাইমার:',
    timedRevealKicker: 'সময়-ক্যাপসুল',
    timedRevealLocked: 'খোলা হবে:',
    timedRevealUnlocked: 'এখন সবার জন্য খোলা',
    timedRevealYear: 'বছর', timedRevealMonth: 'মাস', timedRevealDay: 'দিন',
    timedRevealHour: 'ঘণ্টা', timedRevealMinute: 'মিনিট', timedRevealSecond: 'সেকেন্ড',
    lockedBadge: 'আনলক করা হয়েছে',
    diaryChoose: 'একটি এন্ট্রি বেছে নিন',
    unlockEntry: 'আনলক করুন',
    approveNote: 'অনুমোদন-ভিত্তিক এন্ট্রির জন্য ইমেইল ও মালিকের দেওয়া কোড দিন।',
    requestAccess: 'অ্যাক্সেসের অনুরোধ পাঠান',
    requestSent: 'অনুরোধ পাঠানো হয়েছে। অ্যাডমিন যাচাই করবেন।',
    requestFail: 'অনুরোধ পাঠানো যায়নি। আবার চেষ্টা করুন।',
    messageSent: 'বার্তা সংরক্ষিত হয়েছে। ধন্যবাদ।',
    messageFail: 'বার্তা পাঠানো যায়নি। পরে আবার চেষ্টা করুন।'
  },
  en: {
    navHome: 'Home', navAbout: 'About', navBlog: 'Blog', navPersonal: 'Personal', navContact: 'Contact',
    heroKicker: 'WELCOME TO MY CORNER OF THE WEB',
    heroTagline: 'Web developer, lifelong learner, and someone who writes things down.',
    heroCta: 'Explore my work',
    metaRole: 'ROLE', metaBase: 'BASE',
    statusAvailable: 'AVAILABLE',
    portraitCaption: 'Portrait',
    portraitYear: '2026',
    scrollCue: 'Scroll down',
    kickerAbout: '01 — KNOW ME', titleAbout: 'About <span>&amp; Writing</span>', information: 'Information',
    lblName: 'Name', lblProfession: 'Profession', valProfession: 'Full-Stack Web Developer',
    lblEducation: 'Education', valEducation: 'BSc in Computer Science',
    lblAddress: 'Address', valAddress: 'Dhaka, Bangladesh', lblEmail: 'Email', lblPhone: 'Phone',
    bio: 'I build things for the web and write about what I learn along the way. This site is my small patch of the internet — public notes on one side, a private diary behind a password on the other. Everything here is edited from the secure control panel.',
    skills: 'Skills',
    servicesTitle: 'What I can do',
    publicBlog: 'Public Blog', openToAll: 'Open to everyone',
    blogNote: 'Posts are written in Markdown and published from the secure control panel.',
    loadingPosts: 'Loading public posts…',
    publicEmpty: 'No public posts yet. Write one in the control panel.',
    publicError: 'Could not load public posts.',
    mediaGallery: 'Media Gallery', mediaNote: 'Images and videos you upload appear here.',
    loadingMedia: 'Loading media…', mediaEmpty: 'No media posts yet.',
    readMore: 'Read More', untitled: 'Untitled',
    pauseScroll: 'Pause', resumeScroll: 'Play',
    pauseScrollTitle: 'Pause automatic scrolling', resumeScrollTitle: 'Resume automatic scrolling',
    diaryUnavailable: 'Could not reach the server. Please try again later.',
    kickerPersonal: '02 — JUST FOR ME', titlePersonal: 'Personal <span>Diary</span>',
    privateLabel: 'PRIVATE / AES-256', secureLabel: 'SECURE ACCESS',
    lockedTitle: 'Private diary',
    lockedNote: 'One password unlocks every private entry.',
    unlockBtn: 'Unlock with password',
    loadingPrivate: 'Decrypting your private posts…',
    privateEmpty: 'No private posts yet. Write one in the control panel.',
    errorTitle: 'Could not load posts',
    retry: 'Retry',
    privateLoadError: 'The diary file could not be loaded. Try again.',
    kickerContact: '03 — SAY HELLO', titleContact: 'Contact <span>Me</span>',
    getInTouch: 'Get in touch', lblLocation: 'Location',
    findMe: 'Find me on any of these networks.',
    sendMessage: 'Send a message', yourName: 'Your name', yourEmail: 'Your email', message: 'Message',
    phName: 'Your name', phEmail: 'you@example.com', phMessage: 'Write something…',
    openEmail: 'Open email app',
    formNote: 'Messages are saved securely in the admin panel.',
    rights: 'All rights reserved.',
    footerNote: 'Built with HTML, CSS & JavaScript. Content managed from the secure control panel.',
    passwordTitle: 'Unlock private diary',
    passwordNote: 'Enter your password to read personal posts.',
    phPassword: 'Enter password',
    lblEmailAddress: 'Email address',
    phAccessCode: 'Approved access code',
    unlockFieldsNeeded: 'Enter the password, or a valid email and access code.',
    passwordWrong: 'Incorrect password. Please try again.',
    passwordExpired: 'This password has expired. Ask the owner for a new one.',
    passwordNeed: 'No password is configured for this entry. Add one in the control panel.',
    passwordReadyHint: 'Enter your password to open the private diary.',
    diaryPublicHint: 'TIME CAPSULE ended — the private diary is now open to everyone.',
    passwordMissingHint: 'No diary password has been set yet. The owner can add one in the control panel.',
    diaryExpiryCountdown: 'Password timer:',
    timedRevealKicker: 'TIME CAPSULE',
    timedRevealLocked: 'Opens in:',
    timedRevealUnlocked: 'Open for everyone now',
    timedRevealYear: 'yr', timedRevealMonth: 'mo', timedRevealDay: 'd',
    timedRevealHour: 'h', timedRevealMinute: 'm', timedRevealSecond: 's',
    lockedBadge: 'Unlocked',
    diaryChoose: 'Choose an entry',
    unlockEntry: 'Unlock entry',
    approveNote: 'For approval-based entries, enter your email and the access code from the owner.',
    requestAccess: 'Request access',
    requestSent: 'Request sent. The admin will review it.',
    requestFail: 'Could not send the request. Please try again.',
    messageSent: 'Message saved. Thank you.',
    messageFail: 'Could not send your message. Please try again later.'
  }
};

/* Default language is English. */
let currentLang = 'en';

/* ---------------------------------------------------------
   Helpers
   --------------------------------------------------------- */
const $ = (selector) => document.querySelector(selector);
const $$ = (selector, root = document) => Array.from(root.querySelectorAll(selector));

function safeGet(key, fallback) {
  try {
    const value = localStorage.getItem(key);
    return value === null ? fallback : value;
  } catch (_) { return fallback; }
}

function safeSet(key, value) {
  try { localStorage.setItem(key, String(value)); } catch (_) { /* storage blocked */ }
}

function t(key) {
  const dict = I18N[currentLang] || I18N.en;
  return Object.prototype.hasOwnProperty.call(dict, key) ? dict[key] : (I18N.en[key] || key);
}

function escapeHtml(value) {
  return String(value)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

/* One shared observer keeps the side-sweep reusable: an element animates in
   every time it scrolls back into view instead of only on the first visit. */
let siteRevealObserver = null;
const pendingRevealTargets = [];
function observeRevealTarget(element) {
  if (!element) return;
  if (siteRevealObserver) siteRevealObserver.observe(element);
  else pendingRevealTargets.push(element);
}

/* Give freshly created post cards the same repeating side-sweep as static boxes. */
function revealCards(root) {
  if (!root) return;
  const cards = $$('.post-card, .personal-card, .media-card-public', root);
  cards.forEach((card, index) => {
    card.classList.add('reveal', index % 2 === 0 ? 'from-left' : 'from-right');
    observeRevealTarget(card);
  });
}

function applyI18n() {
  document.documentElement.lang = currentLang === 'bn' ? 'bn' : 'en';

  // Admin-edited values carry data-admin-value and must survive language switches.
  $$('[data-i18n]:not([data-admin-value])').forEach((node) => {
    const value = t(node.dataset.i18n);
    if (value.includes('<')) node.innerHTML = value;
    else node.textContent = value;
  });

  $$('[data-i18n-ph]').forEach((node) => node.setAttribute('placeholder', t(node.dataset.i18nPh)));
  $$('[data-i18n-aria]').forEach((node) => node.setAttribute('aria-label', t(node.dataset.i18nAria)));
  refreshAutoScrollToggles();

  const current = $('#langCurrent');
  const other = $('#langOther');
  const toggle = $('#langToggle');
  if (current) current.textContent = currentLang === 'bn' ? 'বাং' : 'EN';
  if (other) other.textContent = currentLang === 'bn' ? 'EN' : 'বাং';
  if (toggle) toggle.setAttribute('title', currentLang === 'bn' ? 'Switch to English' : 'বাংলায় বদলান');

  $$('[data-read-more]').forEach((node) => { if (node.firstChild) node.firstChild.textContent = t('readMore') + ' '; });
  // Dynamic widgets (timer countdown) re-render their own labels on a switch.
  window.dispatchEvent(new Event('site-language-change'));
}

(function initLanguage() {
  const saved = safeGet('site-lang-v2', null);
  currentLang = saved === 'bn' || saved === 'en' ? saved : 'en';
  applyI18n();

  const toggle = $('#langToggle');
  if (toggle) {
    toggle.addEventListener('click', () => {
      currentLang = currentLang === 'bn' ? 'en' : 'bn';
      safeSet('site-lang-v2', currentLang);
      applyI18n();
    });
  }
})();

/* =========================================================
   2. Navbar, sections, skill bars
   ========================================================= */
(function initNav() {
  const hamburger = $('#hamburger');
  const links = $('#navLinks');

  function closeMenu() {
    if (!links || !hamburger) return;
    links.classList.remove('open');
    hamburger.classList.remove('open');
    hamburger.setAttribute('aria-expanded', 'false');
  }

  if (hamburger && links) {
    hamburger.addEventListener('click', () => {
      const open = !links.classList.contains('open');
      links.classList.toggle('open', open);
      hamburger.classList.toggle('open', open);
      hamburger.setAttribute('aria-expanded', String(open));
    });
    $$('.nav-link').forEach((link) => link.addEventListener('click', closeMenu));
    document.addEventListener('click', (event) => {
      if (!links.contains(event.target) && !hamburger.contains(event.target)) closeMenu();
    });
  }

  // Observe only top-level sections; #blog is an article nested inside #about.
  const sections = ['home', 'about', 'personal', 'contact']
    .map((id) => document.getElementById(id)).filter(Boolean);

  if ('IntersectionObserver' in window && sections.length) {
    const visible = new Set();
    const observer = new IntersectionObserver((entries) => {
      entries.forEach((entry) => {
        if (entry.isIntersecting) visible.add(entry.target);
        else visible.delete(entry.target);
      });
      if (!visible.size) return;
      const midpoint = window.innerHeight / 2;
      const active = Array.from(visible).sort((a, b) => {
        const centre = (node) => {
          const rect = node.getBoundingClientRect();
          return Math.abs(rect.top + rect.height / 2 - midpoint);
        };
        return centre(a) - centre(b);
      })[0];
      const activeId = active.id === 'about' && location.hash === '#blog' ? 'blog' : active.id;
      $$('.nav-link').forEach((link) => {
        link.classList.toggle('active', link.getAttribute('href') === '#' + activeId);
      });
    }, { rootMargin: '-45% 0px -50% 0px' });
    sections.forEach((section) => observer.observe(section));
  }

  const bars = $$('.bar-fill');
  if (bars.length) {
    if ('IntersectionObserver' in window) {
      const skillsObserver = new IntersectionObserver((entries, obs) => {
        if (entries.some((entry) => entry.isIntersecting)) { fillSkillBars(); obs.disconnect(); }
      }, { threshold: 0.3 });
      const skills = $('#skills');
      if (skills) skillsObserver.observe(skills);
    } else { fillSkillBars(); }
  }

  const year = $('#year');
  if (year) year.textContent = String(new Date().getFullYear());
})();

/* =========================================================
   3. Markdown renderer + frontmatter
   ========================================================= */
function safeUrl(url) {
  const value = String(url || '').trim().replace(/\\/g, '/');
  // "//host" is protocol-relative and would silently point to another site.
  if (/^\/\//.test(value)) return '#';
  return /^(https?:\/\/|mailto:|\/(?!\/)|#|\.\/|\.\.\/)/i.test(value) ? value : '#';
}

function renderInline(text) {
  let out = escapeHtml(text);
  // The whole line was escaped above, so URL/alt/label are already safe here.
  // Escaping again would turn "&amp;" into "&amp;amp;" and break query strings.
  out = out.replace(/!\[([^\]]*)\]\(([^)]+)\)/g,
    (_, alt, url) => '<img src="' + safeUrl(url) + '" alt="' + alt + '" />');
  out = out.replace(/\[([^\]]+)\]\(([^)]+)\)/g,
    (_, label, url) => '<a href="' + safeUrl(url) + '" target="_blank" rel="noopener">' + label + '</a>');
  out = out.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
  out = out.replace(/__([^_]+)__/g, '<strong>$1</strong>');
  out = out.replace(/\*([^*]+)\*/g, '<em>$1</em>');
  out = out.replace(/_([^_]+)_/g, '<em>$1</em>');
  out = out.replace(/`([^`]+)`/g, '<code>$1</code>');
  return out;
}

function renderMarkdown(markdown) {
  const lines = String(markdown || '').replace(/\r\n?/g, '\n').split('\n');
  const html = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];

    const embed = line.match(/^\s*\[(video|audio):([^\]]*)\]\(([^)\s]+)\)\s*$/i);
    if (embed) {
      const type = embed[1].toLowerCase();
      html.push('<' + type + ' controls preload="metadata" title="' + escapeHtml(embed[2].trim()) +
        '" src="' + escapeHtml(safeUrl(embed[3])) + '"></' + type + '>');
      i += 1;
      continue;
    }

    if (/^\s*```/.test(line)) {
      const code = [];
      i += 1;
      while (i < lines.length && !/^\s*```/.test(lines[i])) { code.push(lines[i]); i += 1; }
      i += 1;
      html.push('<pre><code>' + escapeHtml(code.join('\n')) + '</code></pre>');
      continue;
    }
    if (/^\s*(---+|\*\*\*+)\s*$/.test(line)) { html.push('<hr />'); i += 1; continue; }

    const heading = line.match(/^\s*(#{1,6})\s+(.*)$/);
    if (heading) {
      const level = Math.min(heading[1].length + 1, 6);
      html.push('<h' + level + '>' + renderInline(heading[2]) + '</h' + level + '>');
      i += 1;
      continue;
    }
    if (/^\s*>\s?/.test(line)) {
      const quote = [];
      while (i < lines.length && /^\s*>\s?/.test(lines[i])) {
        quote.push(lines[i].replace(/^\s*>\s?/, '')); i += 1;
      }
      html.push('<blockquote>' + renderInline(quote.join(' ')) + '</blockquote>');
      continue;
    }
    if (/^\s*[-*+]\s+/.test(line)) {
      const items = [];
      while (i < lines.length && /^\s*[-*+]\s+/.test(lines[i])) {
        items.push('<li>' + renderInline(lines[i].replace(/^\s*[-*+]\s+/, '')) + '</li>'); i += 1;
      }
      html.push('<ul>' + items.join('') + '</ul>');
      continue;
    }
    if (/^\s*\d+\.\s+/.test(line)) {
      const items = [];
      while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i])) {
        items.push('<li>' + renderInline(lines[i].replace(/^\s*\d+\.\s+/, '')) + '</li>'); i += 1;
      }
      html.push('<ol>' + items.join('') + '</ol>');
      continue;
    }
    if (!line.trim()) { i += 1; continue; }

    const paragraph = [line.trim()];
    i += 1;
    while (i < lines.length && lines[i].trim() &&
           !/^\s*(#{1,6}\s|>|[-*+]\s|\d+\.\s|```|---+|\*\*\*+|\[(?:video|audio):)/i.test(lines[i])) {
      paragraph.push(lines[i].trim()); i += 1;
    }
    html.push('<p>' + renderInline(paragraph.join(' ')) + '</p>');
  }
  return html.join('\n');
}

function formatDate(value) {
  if (!value) return '';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return String(value);
  return date.toLocaleDateString(currentLang === 'bn' ? 'bn-BD' : 'en-GB',
    { day: '2-digit', month: 'short', year: 'numeric' });
}

function makeExcerpt(body, limit) {
  const plain = String(body || '')
    .replace(/```[\s\S]*?```/g, '')
    .replace(/[#>*_`\[\]]/g, '')
    .replace(/\s+/g, ' ').trim();
  return plain.length > limit ? plain.slice(0, limit).trim() + '…' : plain;
}

/* =========================================================
   4. Shared dialog handling + post modal (supports cover images)
   ========================================================= */
const FOCUSABLE = 'a[href], button:not([disabled]), input:not([disabled]), textarea:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])';
let activeModal = null;
let lastFocused = null;
const modalBackgrounds = new WeakMap();

/* aria-modal alone does not stop assistive tech reaching the page behind a
   dialog. Make every top-level sibling inert while a modal is open, then put
   the original state back exactly as it was. */
function isolateModalBackground(modal) {
  restoreModalBackground(modal);
  const ignored = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT']);
  const snapshot = Array.from(document.body.children)
    .filter((element) => element !== modal && !ignored.has(element.tagName))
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
  modalBackgrounds.set(modal, snapshot);
}

function restoreModalBackground(modal) {
  const snapshot = modalBackgrounds.get(modal);
  if (!snapshot) return;
  snapshot.forEach(({ element, inert, hadAriaHidden, ariaHidden }) => {
    element.inert = inert;
    if (hadAriaHidden) element.setAttribute('aria-hidden', ariaHidden);
    else element.removeAttribute('aria-hidden');
  });
  modalBackgrounds.delete(modal);
}

function openDialog(modal, focusEl) {
  if (!modal) return;
  if (activeModal && activeModal !== modal) closeDialog(activeModal, true);
  lastFocused = document.activeElement;
  activeModal = modal;
  modal.hidden = false;
  modal.setAttribute('aria-hidden', 'false');
  isolateModalBackground(modal);
  document.body.style.overflow = 'hidden';
  const target = focusEl || modal.querySelector(FOCUSABLE);
  if (target && typeof target.focus === 'function') target.focus();
}

function closeDialog(modal, skipFocus) {
  if (!modal || (activeModal && activeModal !== modal)) return;
  restoreModalBackground(modal);
  modal.hidden = true;
  modal.setAttribute('aria-hidden', 'true');
  if (activeModal === modal) activeModal = null;
  if (!activeModal) document.body.style.overflow = '';
  if (modal.id === 'passwordModal') restoreDiaryState();
  if (!skipFocus && lastFocused && typeof lastFocused.focus === 'function') lastFocused.focus();
  lastFocused = null;
}

document.addEventListener('keydown', (event) => {
  if (!activeModal) return;
  if (event.key === 'Escape') {
    event.preventDefault();
    closeDialog(activeModal);
    return;
  }
  if (event.key !== 'Tab') return;

  const items = Array.from(activeModal.querySelectorAll(FOCUSABLE))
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

(function initModal() {
  const modal = $('#postModal');
  const closeBtn = $('#modalClose');

  window.openPostModal = function openPostModal(post) {
    if (!modal) return;
    const title = $('#modalTitle');
    const date = $('#modalDate');
    const body = $('#modalBody');
    const image = $('#modalImage');

    if (title) title.textContent = post.title || t('untitled');
    if (date) date.textContent = post.date ? formatDate(post.date) : '';
    if (body) body.innerHTML = renderMarkdown(post.body || '');

    if (image) {
      if (post.image) {
        image.src = safeUrl(post.image); image.alt = post.title || ''; image.hidden = false;
      } else {
        image.removeAttribute('src'); image.hidden = true;
      }
    }

    openDialog(modal, closeBtn);
  };

  function close() { closeDialog(modal); }
  if (closeBtn) closeBtn.addEventListener('click', close);
  if (modal) modal.addEventListener('click', (event) => { if (event.target === modal) close(); });
})();

/* =========================================================
   5. Public posts (generated at build time)
   ========================================================= */
function stopAutoScroll(key) {
  const state = autoScrollers.get(key);
  if (!state) return;
  if (state.raf) window.cancelAnimationFrame(state.raf);
  if (state.observer) state.observer.disconnect();
  if (state.resizeHandler) window.removeEventListener('resize', state.resizeHandler);
  autoScrollers.delete(key);
  if (state.toggleSelector) {
    const button = $(state.toggleSelector);
    if (button) delete button.dataset.bound;
  }
  if (state.bindings) {
    const { list, handlers } = state.bindings;
    list.removeEventListener('mouseenter', handlers.hold);
    list.removeEventListener('mouseleave', handlers.release);
    list.removeEventListener('focusin', handlers.hold);
    list.removeEventListener('focusout', handlers.focusOut);
    list.removeEventListener('wheel', handlers.nudge, { passive: true });
    list.removeEventListener('touchstart', handlers.nudge, { passive: true });
  }
}

function applyAutoScrollToggle(button, key) {
  const state = autoScrollers.get(key);
  const paused = !!(state && state.userPaused);
  button.textContent = paused ? t('resumeScroll') : t('pauseScroll');
  button.title = paused ? t('resumeScrollTitle') : t('pauseScrollTitle');
  button.setAttribute('aria-pressed', String(paused));
}

function refreshAutoScrollToggles() {
  for (const [key, state] of autoScrollers) {
    if (!state.toggleSelector) continue;
    const button = $(state.toggleSelector);
    if (button && !button.hidden) applyAutoScrollToggle(button, key);
  }
}

function bindAutoScrollToggle(key, selector, state) {
  const button = $(selector);
  if (!button) return;
  state.toggleSelector = selector;
  button.hidden = false;
  applyAutoScrollToggle(button, key);
  if (button.dataset.bound === key) return;
  button.addEventListener('click', () => {
    // Installed once: always toggle the *current* scroller, never the state
    // object captured by an earlier setupAutoScroll() call.
    const current = autoScrollers.get(key);
    if (!current) return;
    current.userPaused = !current.userPaused;
    applyAutoScrollToggle(button, key);
  });
  button.dataset.bound = key;
}

/* The public list keeps drifting downward by itself and loops back to the
   first card. Hover, keyboard focus, an open post or manual wheel/touch input
   holds it briefly so a visitor can actually click a card, then it resumes.
   The visible Pause/Play button gives a permanent opt-out. */
function setupAutoScroll(key, list, toggleSelector) {
  stopAutoScroll(key);
  const state = {
    raf: 0, held: false, pauseUntil: 0, lastFrame: 0, offset: 0,
    bindings: null, userPaused: false, toggleSelector: null,
    visible: true, scrollable: true, observer: null, resizeHandler: null
  };
  autoScrollers.set(key, state);
  bindAutoScrollToggle(key, toggleSelector, state);
  if (!list) return;

  const hold = () => { state.held = true; };
  const release = () => { state.held = false; state.pauseUntil = Date.now() + 2500; };
  const nudge = () => { state.pauseUntil = Date.now() + 4000; };
  const focusOut = () => {
    if (!list.contains(document.activeElement)) release();
  };
  list.addEventListener('mouseenter', hold);
  list.addEventListener('mouseleave', release);
  list.addEventListener('focusin', hold);
  list.addEventListener('focusout', focusOut);
  list.addEventListener('wheel', nudge, { passive: true });
  list.addEventListener('touchstart', nudge, { passive: true });
  state.bindings = { list, handlers: { hold, release, nudge, focusOut } };

  // Visibility and scrollability are cached instead of forcing a layout read
  // on every animation frame — this is the main mobile jank source.
  state.resizeHandler = () => {
    state.scrollable = list.scrollHeight > list.clientHeight + 2;
  };
  state.resizeHandler();
  window.addEventListener('resize', state.resizeHandler, { passive: true });
  if ('IntersectionObserver' in window) {
    state.observer = new IntersectionObserver((entries) => {
      state.visible = entries.some((entry) => entry.isIntersecting);
    }, { rootMargin: '80px 0px' });
    state.observer.observe(list);
  }

  const step = (now) => {
    if (!list.isConnected) { stopAutoScroll(key); return; }
    const delta = Math.min(64, Math.max(0, now - (state.lastFrame || now)));
    state.lastFrame = now;
    const modalOpen = !!(activeModal && !activeModal.hidden);
    if (modalOpen) state.pauseUntil = Date.now() + 1200;
    // No getBoundingClientRect / scrollHeight here: those force synchronous
    // layout on every frame and made the whole page feel sluggish on phones.
    if (!state.visible || document.hidden) {
      state.lastFrame = now;
      state.raf = window.requestAnimationFrame(step);
      return;
    }
    const paused = state.userPaused || state.held || modalOpen || !state.scrollable ||
      Date.now() < state.pauseUntil;
    if (!paused) {
      state.offset += (delta / 1000) * 26;
      const move = Math.floor(state.offset);
      if (move) {
        list.scrollTop += move;
        state.offset -= move;
      }
      const bottom = list.scrollHeight - list.clientHeight;
      if (list.scrollTop >= bottom - 1) {
        list.scrollTop = 0;
        state.pauseUntil = Date.now() + 1200;
      } else if (list.scrollTop <= 1) {
        state.pauseUntil = Date.now() + 700;
      }
    }
    state.raf = window.requestAnimationFrame(step);
  };
  state.raf = window.requestAnimationFrame(step);
}

function setupBlogAutoScroll(list) { setupAutoScroll('blog', list, '#blogScrollToggle'); }
function setupMediaAutoScroll(list) { setupAutoScroll('media', list, '#mediaScrollToggle'); }
function stopBlogAutoScroll() { stopAutoScroll('blog'); }
function stopMediaAutoScroll() { stopAutoScroll('media'); }

async function loadPublicPosts() {
  const list = $('#blogList');
  if (!list) return;

  try {
    let posts = [];
    const remote = await apiCall('blog/public');
    if (remote && remote.ok && Array.isArray(remote.data.posts)) {
      posts = remote.data.posts;
    } else {
      const response = await fetch('assets/posts.json', { cache: 'no-cache' });
      if (!response.ok) throw new Error('posts.json returned ' + response.status);
      posts = await response.json();
    }
    if (!Array.isArray(posts) || !posts.length) {
      stopBlogAutoScroll();
      list.innerHTML = '<p class="loading">' + escapeHtml(t('publicEmpty')) + '</p>';
      return;
    }

    posts.sort((a, b) => String(b.date || '').localeCompare(String(a.date || '')));
    list.innerHTML = posts.map((post, index) => `
      <article class="post-card">
        <p class="post-date">${escapeHtml(formatDate(post.date))}</p>
        <h4>${escapeHtml(post.title || t('untitled'))}</h4>
        <p class="post-excerpt">${escapeHtml(post.excerpt || makeExcerpt(post.body, 140))}</p>
        <button class="read-more" type="button" data-public-index="${index}" data-read-more>${t('readMore')} <span>→</span></button>
      </article>
    `).join('');

    revealCards(list);
    setupBlogAutoScroll(list);

    $$('[data-public-index]', list).forEach((button) => {
      button.addEventListener('click', () => {
        const post = posts[Number(button.dataset.publicIndex)];
        if (post && typeof window.openPostModal === 'function') window.openPostModal(post);
      });
    });
  } catch (error) {
    stopBlogAutoScroll();
    list.innerHTML = '<p class="loading">' + escapeHtml(t('publicError')) + '</p>';
    console.warn('[public posts]', error);
  }
}

/* Public media posts are created in /control/ → Media. They sit below the
   Personal Diary section and scroll exactly like the public blog. */
async function loadPublicVideos() {
  const list = $('#mediaList');
  if (!list) return;
  try {
    const remote = await apiCall('media-posts/public');
    let items = [];
    if (remote && remote.ok && Array.isArray(remote.data.items)) {
      items = remote.data.items;
    } else {
      // Static-only hosting has no API: use the generated fallback file.
      const fallback = await fetch('assets/media.json', { cache: 'no-cache' });
      if (fallback.ok) {
        const data = await fallback.json();
        if (Array.isArray(data.items)) items = data.items;
      }
    }
    if (!items.length) {
      stopMediaAutoScroll();
      list.innerHTML = '<p class="loading">' + escapeHtml(t('mediaEmpty')) + '</p>';
      return;
    }
    list.innerHTML = items.map((item) => {
      const url = safeUrl(item.url);
      if (!url || url === '#') return '';
      const title = escapeHtml(item.title || t('untitled'));
      const media = item.kind === 'video'
        ? '<video controls preload="metadata" src="' + escapeHtml(url) + '"></video>'
        : '<img src="' + escapeHtml(url) + '" alt="' + title + '" loading="lazy" />';
      return '<article class="media-card-public">' + media +
        '<h4>' + title + '</h4><p class="post-date">' + escapeHtml(formatDate(item.date)) + '</p></article>';
    }).join('');
    revealCards(list);
    setupMediaAutoScroll(list);
  } catch (error) {
    stopMediaAutoScroll();
    list.innerHTML = '<p class="loading">' + escapeHtml(t('mediaEmpty')) + '</p>';
    console.warn('[public media]', error);
  }
}

/* =========================================================
   6. Site settings from /control/ (static JSON is the fallback)
   ========================================================= */
/* Admin-uploaded logo replaces the ST. mark in the nav and the preloader. */
function applyBrandLogo(url) {
  const target = url && url !== '#' ? safeUrl(url) : '';
  return Promise.all([
    { image: '#brandLogoImg', fallback: '#brandText' },
    { image: '#preloaderLogo', fallback: '#preloaderMonogram' }
  ].map(({ image, fallback }) => new Promise((resolve) => {
    const img = $(image);
    const mark = $(fallback);
    if (!img) { resolve(); return; }

    const showLogo = () => {
      img.hidden = false;
      if (mark) mark.hidden = true;
      resolve();
    };
    const showFallback = () => {
      if (img.naturalWidth > 0) { showLogo(); return; }
      img.hidden = true;
      if (mark) mark.hidden = false;
      resolve();
    };

    img.addEventListener('load', showLogo, { once: true });
    img.addEventListener('error', showFallback, { once: true });
    img.decoding = 'async';
    if (!target || target === '#') { showFallback(); return; }
    img.src = target;
    // Never let the intro wait forever on a slow or stalled image.
    window.setTimeout(showFallback, 1500);
  })));
}

function applyProfileImage(url) {
  const img = $('#profileImg');
  const ring = $('#profileRing');
  return new Promise((resolve) => {
    if (!img) { resolve(); return; }
    const done = () => resolve();
    img.addEventListener('load', () => { if (ring) ring.classList.remove('no-photo'); done(); }, { once: true });
    img.addEventListener('error', () => { if (ring) ring.classList.add('no-photo'); done(); }, { once: true });
    img.decoding = 'async';

    const target = url && url !== '#' ? safeUrl(url) : '';
    if (!target || target === '#') {
      img.removeAttribute('src');
      if (ring) ring.classList.add('no-photo');
      done();
      return;
    }
    img.src = target;
    if (img.complete && img.naturalWidth === 0) {
      if (ring) ring.classList.add('no-photo');
      done();
      return;
    }
    window.setTimeout(done, 1500);
  });
}

function applyDirectValue(selector, value) {
  if (value === undefined || value === null) return;
  const node = $(selector);
  if (!node) return;
  const text = String(value);
  if (text) {
    node.textContent = text;
    node.setAttribute('data-admin-value', text);
    // Keep data-i18n so an empty value saved later can fall back cleanly.
    return;
  }
  // An empty admin value falls back to the translation instead of leaving a
  // permanently blank field that can never be restored on language switch.
  node.removeAttribute('data-admin-value');
  node.textContent = node.hasAttribute('data-i18n') ? t(node.dataset.i18n) : text;
}

function applyMetaContent(selector, value) {
  if (value === undefined || value === null) return;
  const node = $(selector);
  if (node) node.setAttribute('content', String(value));
}

function applyFavicon(url) {
  const link = $('#siteFavicon');
  if (!link) return;
  const target = url && url !== '#' ? safeUrl(url) : '';
  link.href = !target || target === '#' ? 'data:,' : target;
}

function fillSkillBars() {
  $$('.bar-fill').forEach((bar) => { bar.style.width = (bar.dataset.level || '0') + '%'; });
}

function clampSkillPercent(value, fallback = 0) {
  if (value === undefined || value === null || value === '' || typeof value === 'boolean') return fallback;
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.min(100, Math.max(0, Math.round(number)));
}

function applySkills(skills) {
  const host = $('#skills');
  if (!host || !Array.isArray(skills)) return;
  host.innerHTML = skills.map((skill) => {
    const label = String(skill?.label || '').trim();
    if (!label) return '';
    const level = clampSkillPercent(skill.level);
    const bar = clampSkillPercent(skill.value, level);
    return '<div class="skill"><div class="skill-top"><span>' + escapeHtml(label) +
      '</span><span>' + level + '%</span></div><div class="bar"><div class="bar-fill" data-level="' +
      bar + '" style="width:' + bar + '%"></div></div></div>';
  }).join('');
  host.setAttribute('data-admin-skills', 'true');
  fillSkillBars();
}

/* The Information card is fully admin-owned now. These mappings only keep the
   original ids and Bengali fallbacks for the six built-in fields; every row,
   label, value, link and order comes from the saved settings list. */
const INFO_FIELD_MAP = {
  name: { labelId: 'infoLabelName', valueId: 'infoName' },
  profession: { labelId: 'infoLabelProfession', valueId: 'infoProfession', valueI18n: 'valProfession' },
  education: { labelId: 'infoLabelEducation', valueId: 'infoEducation', valueI18n: 'valEducation' },
  address: { labelId: 'infoLabelAddress', valueId: 'infoAddress', valueI18n: 'valAddress' },
  email: { labelId: 'infoLabelEmail', valueId: 'infoEmail' },
  phone: { labelId: 'infoLabelPhone', valueId: 'infoPhone' },
};

function defaultInfoItems(data = {}) {
  const value = (key) => String(data?.[key] ?? '').trim();
  return [
    { key: 'name', i18nKey: 'lblName', label: value('name'), value: value('name') },
    { key: 'profession', i18nKey: 'lblProfession', i18nValueKey: value('profession') ? '' : 'valProfession', label: value('profession'), value: value('profession') },
    { key: 'education', i18nKey: 'lblEducation', i18nValueKey: value('education') ? '' : 'valEducation', label: value('education'), value: value('education') },
    { key: 'address', i18nKey: 'lblAddress', i18nValueKey: value('address') ? '' : 'valAddress', label: value('address'), value: value('address') },
    { key: 'email', i18nKey: 'lblEmail', label: value('email'), value: value('email') },
    { key: 'phone', i18nKey: 'lblPhone', label: value('phone'), value: value('phone') },
  ];
}

/* Built entirely with DOM APIs so admin-written text can never inject markup. */
function applyInfoItems(items, data = {}) {
  const grid = $('#infoGrid');
  if (!grid) return;
  let list = items;
  if (!Array.isArray(list)) {
    list = defaultInfoItems(data);
    if (Array.isArray(data.infoRows)) {
      list = list.concat(data.infoRows.slice(0, 30));
    }
  }
  const nodes = [];
  list.slice(0, 30).forEach((row) => {
    const label = String(row?.label ?? '').trim();
    const value = String(row?.value ?? '').trim();
    if (!label && !value) return;
    const key = String(row?.key ?? '');
    const map = INFO_FIELD_MAP[key] || {};
    const i18nKey = String(row?.i18nKey ?? '');
    const i18nValueKey = String(row?.i18nValueKey ?? '');
    const rawLink = String(row?.url ?? '').trim();
    const url = rawLink ? safeUrl(rawLink) : '';

    const item = document.createElement('div');
    item.className = 'info-item';
    item.dataset.infoKey = key || 'custom';
    if (!key) item.dataset.customInfo = 'true';

    const labelNode = document.createElement('span');
    if (map.labelId) labelNode.id = map.labelId;
    if (/^lbl(?:Name|Profession|Education|Address|Email|Phone)$/.test(i18nKey)) {
      labelNode.dataset.i18n = i18nKey;
      labelNode.textContent = t(i18nKey);
    } else {
      labelNode.dataset.adminValue = 'true';
      labelNode.textContent = label;
    }

    const linked = Boolean(url && url !== '#');
    const valueNode = document.createElement(linked ? 'a' : 'strong');
    if (map.valueId) valueNode.id = map.valueId;
    if (map.valueI18n && i18nValueKey === map.valueI18n && !linked) {
      valueNode.dataset.i18n = i18nValueKey;
      valueNode.textContent = t(i18nValueKey);
    } else {
      valueNode.dataset.adminValue = 'true';
      valueNode.textContent = value || '—';
      if (linked) {
        valueNode.href = url;
        if (/^https?:\/\//i.test(url)) {
          valueNode.target = '_blank';
          valueNode.rel = 'noopener noreferrer';
        }
      }
    }

    item.append(labelNode, valueNode);
    nodes.push(item);
  });
  grid.replaceChildren(...nodes);
}

/* “What I can do” items added in /control/ → Settings. DOM APIs keep every
   admin-written title, description and link inert instead of injecting HTML. */
function applyServices(rows) {
  const host = $('#services');
  const heading = $('#servicesTitle');
  if (!host || !heading) return;
  host.replaceChildren();
  const items = Array.isArray(rows) ? rows.slice(0, 30).map((row) => ({
    title: String(row?.title ?? '').trim(),
    text: String(row?.text ?? '').trim(),
    url: String(row?.url ?? '').trim() ? safeUrl(String(row.url).trim()) : '',
  })).filter((item) => item.title || item.text) : [];
  items.forEach((item) => {
    const card = document.createElement('div');
    card.className = 'service-item';
    const title = document.createElement('strong');
    title.textContent = item.title || '—';
    card.appendChild(title);
    const text = document.createElement('span');
    text.textContent = item.text;
    card.appendChild(text);
    if (item.url && item.url !== '#') {
      const link = document.createElement('a');
      link.textContent = t('readMore');
      link.href = item.url;
      if (/^https?:\/\//i.test(item.url)) {
        link.target = '_blank';
        link.rel = 'noopener noreferrer';
      }
      card.appendChild(link);
    }
    host.appendChild(card);
  });
  host.style.display = items.length ? '' : 'none';
  heading.style.display = items.length ? '' : 'none';
}

function applyLoaderText(selector, value, fallback, uppercase = false) {
  const node = $(selector);
  if (!node) return;
  const text = String(value ?? '').trim() || fallback;
  node.textContent = uppercase ? text.toUpperCase() : text;
}

async function loadSiteSettings() {
  const imagePromises = [];
  try {
    let data = null;
    let revealFromBundle;
    const remote = await apiCall('site/public');
    if (remote && remote.ok && remote.data.settings && Object.keys(remote.data.settings).length) {
      data = remote.data.settings;
      revealFromBundle = remote.data.timedReveal;
    } else {
      const response = await fetch('assets/site.json', { cache: 'no-cache' });
      if (!response.ok) return;
      data = await response.json();
    }
    // The reveal note arrives with the settings request the page already made.
    // Only an older backend without that field triggers a second fetch.
    if (revealFromBundle !== undefined) setTimedRevealItem(revealFromBundle);
    else loadTimedReveal();

    if (data.email !== undefined && data.email !== null) {
      SITE_CONFIG.contactEmail = String(data.email || '');
      applyDirectValue('#contactEmail', data.email);
      applyDirectValue('#infoEmail', data.email);
    }
    if (data.phone !== undefined && data.phone !== null) {
      applyDirectValue('#contactPhone', data.phone);
      applyDirectValue('#infoPhone', data.phone);
    }
    if (data.music !== undefined && data.music !== null) {
      SITE_CONFIG.musicFile = data.music ? safeUrl(data.music) : '';
    }
    if (data.musicEnabled !== undefined && data.musicEnabled !== null) {
      SITE_CONFIG.musicEnabled = data.musicEnabled === true || data.musicEnabled === 'true';
    }
    if (data.musicVolume !== undefined && data.musicVolume !== null) {
      const volume = Number(data.musicVolume);
      if (Number.isFinite(volume)) SITE_CONFIG.musicVolume = Math.min(100, Math.max(0, volume));
    }

    const direct = {
      name: ['#siteName', '#infoName', '#footerName'],
      tagline: ['#siteTagline'],
      profession: ['#infoProfession', '#heroRole'],
      education: ['#infoEducation'],
      address: ['#infoAddress', '#infoAddress2', '#heroPlace'],
      infoTitle: ['#infoTitle'],
      infoLabelName: ['#infoLabelName'],
      infoLabelProfession: ['#infoLabelProfession'],
      infoLabelEducation: ['#infoLabelEducation'],
      infoLabelAddress: ['#infoLabelAddress'],
      infoLabelEmail: ['#infoLabelEmail'],
      infoLabelPhone: ['#infoLabelPhone'],
      aboutBio: ['#aboutBio'],
      skillsTitle: ['#skillsTitle'],
      servicesTitle: ['#servicesTitle'],
      footerText: ['#footerNote']
    };
    Object.keys(direct).forEach((key) => {
      direct[key].forEach((selector) => applyDirectValue(selector, data[key]));
    });
    // The loading screen has its own editable copy in /control/ → Settings.
    applyLoaderText('#preloaderName', data.loaderName || data.name, 'MD. SHAHAJAMAN TALUKDER', true);
    applyLoaderText('#preloaderWelcomeText', data.loaderWelcome, 'WELCOME TO MY WEBSITE');
    applyLoaderText('#preloaderLoadingText', data.loaderLoading, 'LOADING');
    document.title = data.siteTitle
      ? String(data.siteTitle)
      : (data.name ? String(data.name) + ' | Personal Website' : document.title);
    applyMetaContent('#metaDescription', data.description);
    applyMetaContent('#metaKeywords', data.keywords);
    applyFavicon(data.favicon);
    if (Array.isArray(data.skills)) applySkills(data.skills);
    applyServices(data.services);
    applyInfoItems(data.infoItems, data);

    imagePromises.push(applyBrandLogo(data.brandLogo), applyProfileImage(data.profileImage));

    ['facebook', 'twitter', 'pinterest', 'linkedin', 'instagram', 'whatsapp', 'tiktok'].forEach((network) => {
      if (!Object.prototype.hasOwnProperty.call(data, network)) return;
      const raw = String(data[network] ?? '').trim();
      const url = raw ? safeUrl(raw) : '';
      $$('[data-social="' + network + '"]').forEach((link) => {
        if (!url) {
          link.hidden = true;
          link.style.display = 'none';
          link.setAttribute('aria-hidden', 'true');
          link.tabIndex = -1;
          return;
        }
        link.hidden = false;
        link.style.display = '';
        link.removeAttribute('aria-hidden');
        link.removeAttribute('tabindex');
        link.href = url;
      });
    });

    // The console sets the site default; a visitor's own toggle still wins.
    if ((data.language === 'bn' || data.language === 'en') && safeGet('site-lang-v2', null) === null) {
      currentLang = data.language;
    }
    // Re-run after settings resolve so a visitor who toggled language early
    // still sees the right translation for everything they did not override.
    applyI18n();
  } catch (error) {
    console.warn('[site settings]', error);
    loadTimedReveal();
  } finally {
    // Music starts even if settings could not be fetched, but only after the
    // first paint so a YouTube iframe cannot stall the loader on a phone.
    scheduleIdle(() => {
      try { initBackgroundMusic(); } catch (error) { console.warn('[music]', error); }
    });
    Promise.all(imagePromises.map((promise) => promise.catch(() => null))).then(() => {
      window.dispatchEvent(new Event('site-settings-ready'));
    });
  }
}

/* The control panel announces a save after writing to the store. Other open
   visitor tabs pick it up immediately without waiting for a manual reload. A
   short retry covers eventually-consistent storage; focus/visibility covers a
   visitor on another device who returns to the tab later. */
function refreshSiteSettings() {
  loadSiteSettings();
  loadDiaryList();
  if (diaryPublicOpen) loadDiaryPublicOpen();
  window.setTimeout(() => {
    loadSiteSettings();
    loadDiaryList();
    if (diaryPublicOpen) loadDiaryPublicOpen();
  }, 1400);
}
if ('BroadcastChannel' in window) {
  try {
    const settingsChannel = new BroadcastChannel('site-settings');
    settingsChannel.addEventListener('message', (event) => {
      if (event.data && event.data.type === 'updated') refreshSiteSettings();
    });
  } catch (_) {
    /* Private browsing can block channels; normal loading still works. */
  }
}
window.addEventListener('focus', () => { if (!document.hidden) loadSiteSettings(); });
document.addEventListener('visibilitychange', () => { if (!document.hidden) loadSiteSettings(); });
/* =========================================================
   7. Password-protected encrypted diary
   ---------------------------------------------------------
   Live entries are unlocked by the backend: the password is
   verified server-side against a bcrypt hash and never stored
   in JS or logged. The legacy assets/private.json fallback is
   AES-256-GCM with a PBKDF2-derived key decrypted in-browser.
   ========================================================= */
function base64ToBytes(base64) {
  const binary = atob(String(base64 || '').replace(/\s/g, ''));
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

async function deriveKey(password, saltBase64, iterations) {
  const keyMaterial = await crypto.subtle.importKey(
    'raw', new TextEncoder().encode(password), 'PBKDF2', false, ['deriveKey']
  );
  return crypto.subtle.deriveKey(
    { name: 'PBKDF2', salt: base64ToBytes(saltBase64), iterations, hash: 'SHA-256' },
    keyMaterial,
    { name: 'AES-GCM', length: 256 },
    false,
    ['decrypt']
  );
}

async function decryptDiary(password, payload) {
  // v1 archives used 100k iterations; newer builds use 600k.
  const iterations = Number(payload.v) >= 2 ? 600000 : 100000;
  const key = await deriveKey(password, payload.salt, iterations);
  const iv = base64ToBytes(payload.iv);

  // Node build keeps tag separate; Web Crypto appends it to ciphertext.
  let combined = base64ToBytes(payload.data);
  if (payload.tag) {
    const tag = base64ToBytes(payload.tag);
    const merged = new Uint8Array(combined.length + tag.length);
    merged.set(combined, 0);
    merged.set(tag, combined.length);
    combined = merged;
  }

  const decrypted = await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, key, combined);
  return JSON.parse(new TextDecoder().decode(decrypted));
}

function setPersonalState(state) {
  const locked = $('#personalLocked');
  const loading = $('#personalLoading');
  const errorBox = $('#personalError');
  const list = $('#personalList');
  if (locked) locked.hidden = state !== 'locked';
  if (loading) loading.hidden = state !== 'loading';
  if (errorBox) errorBox.hidden = state !== 'error';
  if (list) list.hidden = state !== 'ready';
}

/* Closing or failing a second unlock must never hide posts that are already
   decrypted in this tab. */
function restoreDiaryState() {
  setPersonalState(unlockedDiaryPosts.length ? 'ready' : 'locked');
}

/* Password-based diary unlocks can have an owner-defined lifetime. When the
   clock runs out the unlocked posts are discarded immediately — there is no
   cached plaintext left for the next visitor of this tab. */
let diaryExpiryTimer = 0;
const MAX_TIMER_DELAY = 2147483647; // setTimeout is coerced to signed 32-bit ms.

function nextDiaryExpiry() {
  const times = unlockedDiaryPosts
    .map((post) => Date.parse(post.__expiresAt || ''))
    .filter((value) => Number.isFinite(value) && value > 0);
  return times.length ? Math.min(...times) : 0;
}

function scheduleDiaryExpiry() {
  if (diaryExpiryTimer) window.clearTimeout(diaryExpiryTimer);
  diaryExpiryTimer = 0;
  const due = nextDiaryExpiry();
  if (!due) return;
  // Long TTLs (e.g. 60 days) would overflow a single setTimeout. Reschedule
  // in safe chunks and re-check the real expiry time on every wake-up.
  const remaining = Math.max(0, due - Date.now() + 100);
  diaryExpiryTimer = window.setTimeout(() => {
    diaryExpiryTimer = 0;
    if (nextDiaryExpiry() && nextDiaryExpiry() <= Date.now()) expireDiaryAccess();
    else scheduleDiaryExpiry();
  }, Math.min(MAX_TIMER_DELAY, remaining));
}

// A suspended tab can miss a timer entirely. Re-check whenever it becomes
// visible or focused so plaintext is never kept past the configured lifetime.
if (!window.__diaryExpiryWatchBound) {
  window.__diaryExpiryWatchBound = true;
  const recheckDiaryExpiry = () => {
    const due = nextDiaryExpiry();
    if (due && due <= Date.now()) expireDiaryAccess();
    else if (due) scheduleDiaryExpiry();
  };
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) recheckDiaryExpiry();
  });
  window.addEventListener('focus', recheckDiaryExpiry);
}

function expireDiaryAccess() {
  if (diaryPublicOpen) return;
  if (diaryExpiryTimer) window.clearTimeout(diaryExpiryTimer);
  diaryExpiryTimer = 0;
  if (!unlockedDiaryPosts.length) return;
  unlockedDiaryPosts = [];
  renderPrivatePosts(unlockedDiaryPosts);
  const detail = $('#personalErrorText');
  if (detail) detail.textContent = t('passwordExpired');
  const modal = $('#passwordModal');
  if (modal && !modal.hidden) {
    closeDialog(modal);
    const box = $('#passwordError');
    if (box) { box.textContent = t('passwordExpired'); box.hidden = false; }
  }
  // Set the error after closeDialog() so its generic state restore cannot
  // replace the expiry message with the locked state.
  setPersonalState('error');
}

function renderPrivatePosts(posts) {
  const list = $('#personalList');
  if (!list) return;

  if (!posts.length) {
    list.innerHTML = '<p class="loading">' + escapeHtml(t('privateEmpty')) + '</p>';
    return;
  }

  list.innerHTML = posts.map((post, index) => `
    <article class="personal-card">
      <p class="post-date">${escapeHtml(formatDate(post.date))}</p>
      <h4>${escapeHtml(post.title || t('untitled'))}</h4>
      <p class="post-excerpt">${escapeHtml(post.excerpt || makeExcerpt(post.body, 120))}</p>
      <button class="read-more" type="button" data-personal-index="${index}" data-read-more>${t('readMore')} <span>→</span></button>
    </article>
  `).join('');

  revealCards(list);

  $$('[data-personal-index]', list).forEach((button) => {
    button.addEventListener('click', () => {
      const post = posts[Number(button.dataset.personalIndex)];
      if (post && typeof window.openPostModal === 'function') window.openPostModal(post);
    });
  });
}

let diaryApiPosts = [];
let unlockedDiaryPosts = [];
let activeDiarySlug = '';
let activeDiaryMode = 'password';
let diaryExpiryAt = '';
let diaryExpiryTick = 0;
let diaryHasPassword = false;
let diaryPublicOpen = false;
let diaryPublicLoading = false;
let diaryPublicRequest = 0;

function stopDiaryExpiryTimer() {
  if (diaryExpiryTick) {
    window.clearInterval(diaryExpiryTick);
    diaryExpiryTick = 0;
  }
}

function renderDiaryExpiryTimer() {
  const node = $('#diaryExpiryTimer');
  if (!node) { stopDiaryExpiryTimer(); return; }
  if (diaryPublicOpen) { node.hidden = true; node.textContent = ''; stopDiaryExpiryTimer(); return; }
  const due = Date.parse(diaryExpiryAt);
  if (!diaryExpiryAt || !Number.isFinite(due)) {
    node.hidden = true;
    node.textContent = '';
    stopDiaryExpiryTimer();
    return;
  }
  if (due - Date.now() <= 0) {
    node.hidden = false;
    node.textContent = t('passwordExpired');
    stopDiaryExpiryTimer();
    return;
  }
  node.hidden = false;
  node.textContent = `${t('diaryExpiryCountdown')} ${timedRevealCountdownText(due)}`;
  if (!diaryExpiryTick) {
    diaryExpiryTick = window.setInterval(renderDiaryExpiryTimer, 1000);
  }
}

function updateDiaryHint() {
  const hint = $('#diaryLockHint');
  if (!hint) return;
  let textNode = $('#diaryHintText');
  if (!textNode) {
    textNode = document.createElement('span');
    textNode.id = 'diaryHintText';
    hint.insertBefore(textNode, hint.firstChild);
  }
  textNode.textContent = diaryPublicOpen
    ? t('diaryPublicHint')
    : t(diaryHasPassword ? 'passwordReadyHint' : 'passwordMissingHint');
  let timerNode = $('#diaryExpiryTimer');
  if (!timerNode) {
    timerNode = document.createElement('span');
    timerNode.id = 'diaryExpiryTimer';
    timerNode.className = 'expiry-timer';
    timerNode.hidden = true;
    hint.appendChild(timerNode);
  }
  hint.hidden = false;
  renderDiaryExpiryTimer();
}

/* When the TIME CAPSULE ends the server releases every published diary post.
   Removing the capsule sends the same visitor straight back to the password
   gate, even in a tab that was already open. */
async function loadDiaryPublicOpen() {
  // Boot calls this from both the settings payload and the diary list. A
  // second call must not bump the request id — otherwise the in-flight
  // response is discarded and the diary never opens.
  if (diaryPublicLoading) return;
  const requestId = ++diaryPublicRequest;
  diaryPublicLoading = true;
  try {
    const remote = await apiCall('diary/public-open');
    if (requestId !== diaryPublicRequest || !remote || !remote.ok) return;
    const isOpen = remote.data.open === true && Array.isArray(remote.data.posts);
    if (isOpen) {
      diaryPublicOpen = true;
      unlockedDiaryPosts = remote.data.posts.map((post) => ({ ...post, __expiresAt: '' }));
      renderPrivatePosts(unlockedDiaryPosts);
      setPersonalState(unlockedDiaryPosts.length ? 'ready' : 'locked');
    } else if (diaryPublicOpen) {
      diaryPublicOpen = false;
      unlockedDiaryPosts = [];
      renderPrivatePosts(unlockedDiaryPosts);
      setPersonalState('locked');
    }
    updateDiaryHint();
  } finally {
    diaryPublicLoading = false;
  }
}

function syncDiaryPublicOpen(open) {
  if (open === diaryPublicOpen) return;
  if (open) { loadDiaryPublicOpen(); return; }
  diaryPublicRequest += 1;
  diaryPublicOpen = false;
  unlockedDiaryPosts = [];
  renderPrivatePosts(unlockedDiaryPosts);
  setPersonalState('locked');
  updateDiaryHint();
}

/* Prefer the backend diary list. Static private.json remains the fallback. */
async function loadDiaryList() {
  const remote = await apiCall('diary/public-list');
  if (!remote || !remote.ok || !Array.isArray(remote.data.posts)) return false;
  const box = $('#diaryLockList');
  const hint = $('#diaryLockHint');

  // The password entry must always be visible, even before the owner publishes
  // the first entry. The button now talks to the server instead of the old
  // static private.json placeholder, so it is never a dead control.
  diaryHasPassword = !!remote.data.hasPassword;
  diaryExpiryAt = String(remote.data.passwordExpiresAt || '');
  if (typeof remote.data.publicOpen === 'boolean') syncDiaryPublicOpen(remote.data.publicOpen);
  updateDiaryHint();
  const singleUnlock = $('#unlockBtn');
  if (singleUnlock) singleUnlock.hidden = false;

  if (!remote.data.posts.length) {
    if (box) { box.hidden = true; box.innerHTML = ''; }
    return true;
  }
  diaryApiPosts = remote.data.posts;
  if (box) {
    box.innerHTML = diaryApiPosts.map((post) => `
      <div class="diary-lock-item">
        <span><strong>${escapeHtml(post.title || t('untitled'))}</strong><small>${escapeHtml(formatDate(post.date))} · ${escapeHtml(post.accessMode || 'password')}</small></span>
        <button type="button" data-diary-unlock="${escapeHtml(post.slug)}" data-diary-mode="${escapeHtml(post.accessMode || 'password')}">${escapeHtml(t('unlockEntry'))}</button>
      </div>
    `).join('');
    box.hidden = false;
    $$('[data-diary-unlock]', box).forEach((button) => {
      button.addEventListener('click', () => {
        openPasswordModal(button.dataset.diaryUnlock, button.dataset.diaryMode);
      });
    });
  }
  return true;
}

window.addEventListener('site-language-change', updateDiaryHint);

(function initPasswordGate() {
  const unlockBtn = $('#unlockBtn');
  const retryBtn = $('#personalRetryBtn');
  const modal = $('#passwordModal');
  const closeBtn = $('#passwordClose');
  const form = $('#passwordForm');
  const input = $('#passwordInput');
  const emailGroup = $('#approvalEmailGroup');
  const emailInput = $('#approvalEmail');
  const codeInput = $('#approvalCode');
  const requestBox = $('#accessRequestBox');
  const requestBtn = $('#requestAccessBtn');
  const requestNote = $('#requestAccessNote');
  const errorBox = $('#passwordError');
  const loadErrorText = $('#personalErrorText');

  function showModalError(message) {
    if (!errorBox) return;
    errorBox.textContent = message || t('privateLoadError');
    errorBox.hidden = false;
  }

  function showLoadError(message) {
    const detail = message || t('privateLoadError');
    if (loadErrorText) loadErrorText.textContent = detail;
    if (unlockedDiaryPosts.length) restoreDiaryState();
    else setPersonalState('error');
  }

  function openPasswordModal(slug = '', mode = 'password') {
    activeDiarySlug = String(slug || '');
    activeDiaryMode = String(mode || 'password');
    if (!modal) return;
    restoreDiaryState();
    if (errorBox) { errorBox.hidden = true; errorBox.textContent = ''; }
    if (input) { input.value = ''; input.required = activeDiaryMode === 'password'; }
    if (emailInput) emailInput.value = '';
    if (codeInput) codeInput.value = '';
    if (emailGroup) emailGroup.hidden = !['approval', 'both'].includes(activeDiaryMode);
    if (requestBox) requestBox.hidden = !['approval', 'both'].includes(activeDiaryMode);
    if (requestNote) requestNote.hidden = true;
    const focusTarget = activeDiaryMode === 'approval'
      ? (emailInput || closeBtn)
      : (input && !input.hidden ? input : closeBtn);
    openDialog(modal, focusTarget);
  }
  window.openPasswordModal = openPasswordModal;

  function close() { closeDialog(modal); }

  if (unlockBtn) unlockBtn.addEventListener('click', () => openPasswordModal());
  if (retryBtn) retryBtn.addEventListener('click', () => openPasswordModal());
  if (closeBtn) closeBtn.addEventListener('click', close);
  if (modal) modal.addEventListener('click', (event) => { if (event.target === modal) close(); });

  async function attempt(password, email = '', code = '') {
    if (!password && !activeDiarySlug) return;
    if (errorBox) { errorBox.hidden = true; errorBox.textContent = ''; }
    setPersonalState('loading');

    if (activeDiarySlug) {
      const body = { slug: activeDiarySlug };
      if (password) body.password = password;
      if (['approval', 'both'].includes(activeDiaryMode)) {
        if (email) body.email = email;
        if (code) body.accessCode = code;
      }

      const remote = await apiCall('diary/unlock', { method: 'POST', body });
      if (!remote || !remote.ok || !Array.isArray(remote.data.posts) || !remote.data.posts.length) {
        if (!remote) showModalError(t('diaryUnavailable'));
        else {
          const reason = String(remote.data.error || '');
          showModalError(
            /expired/i.test(reason) ? t('passwordExpired')
              : /no password|not configured|not set/i.test(reason) ? t('passwordNeed')
                : t('passwordWrong')
          );
        }
        restoreDiaryState();
        return;
      }
      const expiresAt = String(remote.data.expiresAt || '');
      remote.data.posts.forEach((post) => {
        post.__expiresAt = expiresAt;
        const index = unlockedDiaryPosts.findIndex((item) => item.slug === post.slug || item.id === post.id);
        if (index >= 0) unlockedDiaryPosts[index] = post; else unlockedDiaryPosts.push(post);
      });
      scheduleDiaryExpiry();
      renderPrivatePosts(unlockedDiaryPosts);
      setPersonalState('ready');
      close();
      return;
    }

    // The permanent password box signs in through the server: the password,
    // its lifetime and the diary text all live in the secure backend.
    const remote = await apiCall('diary/unlock-all', { method: 'POST', body: { password } });
    if (remote) {
      if (!remote.ok) {
        const reason = String(remote.data?.error || '');
        const message = /expired/i.test(reason) ? t('passwordExpired')
          : /no diary password|not configured|not set/i.test(reason) ? t('passwordNeed')
            : /too many/i.test(reason) ? reason
              : t('passwordWrong');
        showModalError(message);
        restoreDiaryState();
        return;
      }
      if (!Array.isArray(remote.data.posts) || !remote.data.posts.length) {
        showModalError(t('privateEmpty'));
        restoreDiaryState();
        return;
      }
      const expiresAt = String(remote.data.expiresAt || '');
      remote.data.posts.forEach((post) => { post.__expiresAt = expiresAt; });
      unlockedDiaryPosts = remote.data.posts;
      scheduleDiaryExpiry();
      renderPrivatePosts(unlockedDiaryPosts);
      setPersonalState('ready');
      close();
      return;
    }

    // Static self-hosted build without the API: keep the old encrypted file.
    try {
      const response = await fetch('assets/private.json', { cache: 'no-store' });
      if (!response.ok) throw new Error('private.json missing (HTTP ' + response.status + ')');
      const payload = await response.json();

      if (payload.locked || !payload.salt || !payload.iv) {
        throw new Error(t('passwordNeed'));
      }
      if (!window.crypto || !window.crypto.subtle) {
        throw new Error('Web Crypto unavailable — open the site over HTTPS or localhost.');
      }

      const posts = await decryptDiary(password, payload);
      unlockedDiaryPosts = posts;
      renderPrivatePosts(unlockedDiaryPosts);
      setPersonalState('ready');
      close();
    } catch (error) {
      console.warn('[diary unlock]', error);
      const detail = String(error && error.message ? error.message : error);
      const wrongPassword = error && error.name === 'OperationError' ||
        /OperationError|decrypt|MAC check|AES-GCM/i.test(detail);

      if (wrongPassword) {
        showModalError(t('passwordWrong'));
        restoreDiaryState();
        return;
      }
      showModalError(detail);
      showLoadError(detail);
    }
  }

  if (form) {
    form.addEventListener('submit', (event) => {
      event.preventDefault();
      const password = input ? String(input.value || '').trim() : '';
      const email = emailInput ? String(emailInput.value || '').trim() : '';
      const code = codeInput ? String(codeInput.value || '').trim() : '';
      const approvalOk = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) && !!code;
      if ((activeDiaryMode === 'password' && !password) ||
          (activeDiaryMode === 'approval' && !approvalOk) ||
          (activeDiaryMode === 'both' && !password && !approvalOk)) {
        showModalError(t('unlockFieldsNeeded'));
        return;
      }
      attempt(password, email, code);
    });
  }

  if (requestBtn) {
    requestBtn.addEventListener('click', async () => {
      const name = String($('#requestName')?.value || '').trim();
      const email = String($('#requestEmail')?.value || '').trim();
      const message = String($('#requestMessage')?.value || '').trim();
      if (!name || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
        showModalError(t('requestFail'));
        return;
      }
      requestBtn.disabled = true;
      const result = await apiCall('diary/request-access', {
        method: 'POST',
        body: { slug: activeDiarySlug, name, email, message }
      });
      requestBtn.disabled = false;
      if (requestNote) {
        requestNote.textContent = result && result.ok ? t('requestSent') : t('requestFail');
        requestNote.hidden = false;
      }
    });
  }
})();

/* =========================================================
   7b. Owner-written note with a server-enforced reveal timer.
   The browser only counts down; the API decides when the text
   becomes public, so changing the device clock cannot open it early.
   ========================================================= */
let timedRevealItem = null;
let timedRevealTick = 0;
let timedRevealPoll = 0;
let timedRevealLoading = false;
let timedRevealShown = false;

function setTimedRevealItem(item) {
  const next = item && item.revealAt ? item : null;
  const previousKey = timedRevealItem
    ? `${timedRevealItem.revealAt}|${timedRevealItem.updatedAt || ''}`
    : '';
  const nextKey = next ? `${next.revealAt}|${next.updatedAt || ''}` : '';
  // A newly saved capsule must replay the float-up animation, even when the
  // note and reveal time happen to be identical to the one just removed.
  if (nextKey !== previousKey) timedRevealShown = false;
  timedRevealItem = next;
  syncDiaryPublicOpen(!!timedRevealItem && timedRevealItem.unlocked === true);
  renderTimedReveal();

  // Only a still-locked note needs any background work. No note (or an
  // already-unlocked one) costs nothing after the first paint.
  if (timedRevealItem && !timedRevealItem.unlocked && !timedRevealPoll) {
    timedRevealPoll = window.setInterval(loadTimedReveal, 30000);
  } else if ((!timedRevealItem || timedRevealItem.unlocked) && timedRevealPoll) {
    window.clearInterval(timedRevealPoll);
    timedRevealPoll = 0;
  }
}

function timedRevealCountdownText(targetMs) {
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
  if (years) chunks.push(`${years} ${t('timedRevealYear')}`);
  if (months) chunks.push(`${months} ${t('timedRevealMonth')}`);
  chunks.push(`${days} ${t('timedRevealDay')}`);
  chunks.push(`${String(hours).padStart(2, '0')} ${t('timedRevealHour')}`);
  chunks.push(`${String(minutes).padStart(2, '0')} ${t('timedRevealMinute')}`);
  chunks.push(`${String(seconds).padStart(2, '0')} ${t('timedRevealSecond')}`);
  return chunks.join(' ');
}

function renderTimedReveal() {
  const card = $('#timedRevealCard');
  if (!card) return;
  if (!timedRevealItem || !timedRevealItem.revealAt) {
    if (timedRevealTick) { window.clearInterval(timedRevealTick); timedRevealTick = 0; }
    timedRevealShown = false;
    card.hidden = true;
    return;
  }
  card.hidden = false;
  const titleNode = $('#timedRevealTitle');
  if (titleNode) titleNode.textContent = String(timedRevealItem.title || t('untitled'));
  const countdown = $('#timedRevealCountdown');
  const body = $('#timedRevealBody');
  const due = Date.parse(timedRevealItem.revealAt);

  // The text is visible from the start now. The capsule only decides when the
  // private diary opens, not when these words can be read.
  if (body) {
    body.textContent = String(timedRevealItem.body || '');
    body.hidden = false;
    if (!timedRevealShown) {
      body.classList.remove('revealed');
      void body.offsetWidth; // restart the float-up animation once
      body.classList.add('revealed');
      timedRevealShown = true;
    }
  }

  if (timedRevealItem.unlocked) {
    if (timedRevealTick) { window.clearInterval(timedRevealTick); timedRevealTick = 0; }
    if (countdown) countdown.hidden = true;
    return;
  }

  if (countdown) {
    countdown.hidden = false;
    countdown.textContent = `${t('timedRevealLocked')} ${timedRevealCountdownText(due)}`;
  }
  if (!timedRevealTick) {
    timedRevealTick = window.setInterval(() => {
      if (!timedRevealItem || timedRevealItem.unlocked) return;
      if (Date.now() >= Date.parse(timedRevealItem.revealAt)) loadTimedReveal();
      else renderTimedReveal();
    }, 1000);
  }
}

async function loadTimedReveal() {
  if (timedRevealLoading) return;
  timedRevealLoading = true;
  try {
    const remote = await apiCall('timed-reveal/public');
    if (!remote || !remote.ok) return;
    setTimedRevealItem(remote.data.item);
  } catch (error) {
    console.warn('[timed reveal]', error);
  } finally {
    timedRevealLoading = false;
  }
}

window.addEventListener('site-language-change', renderTimedReveal);
const refreshTimedReveal = () => { if (timedRevealItem && !timedRevealItem.unlocked) loadTimedReveal(); };
document.addEventListener('visibilitychange', () => { if (!document.hidden) refreshTimedReveal(); });
window.addEventListener('focus', refreshTimedReveal);

/* =========================================================
   8. Hidden admin gate: type "admin" anywhere (not in a field).
   ========================================================= */
(function initAdminShortcut() {
  let buffer = '';
  let lastAt = 0;

  document.addEventListener('keydown', (event) => {
    if (event.metaKey || event.ctrlKey || event.altKey) return;
    const target = event.target;
    if (target && /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName)) return;

    const now = Date.now();
    if (now - lastAt > 1800) buffer = '';
    lastAt = now;

    if (/^[a-zA-Z]$/.test(event.key)) {
      buffer = (buffer + event.key.toLowerCase()).slice(-5);
      if (buffer === 'admin') {
        buffer = '';
        window.location.href = '/control/';
      }
    }
  });
})();

/* =========================================================
   9. Background music — link/upload, on/off and volume come from /control/.
   No player, no prompt, no option shown on the website.
   Direct audio links use <audio>; YouTube watch/share links use a hidden
   YouTube player. Autoplay starts muted when the browser requires it and
   switches sound on at the visitor's first interaction.
   ========================================================= */
let bgMusic = null;
let ytApiPromise = null;
let userHasInteracted = false;

if (!window.__musicInteractionBound) {
  window.__musicInteractionBound = true;
  ['pointerdown', 'keydown', 'touchstart', 'click', 'wheel'].forEach((name) => {
    window.addEventListener(name, () => { userHasInteracted = true; }, { passive: true, capture: true });
  });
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

function loadYouTubeApi() {
  if (window.YT && window.YT.Player) return Promise.resolve(window.YT);
  if (ytApiPromise) return ytApiPromise;
  ytApiPromise = new Promise((resolve, reject) => {
    const previous = window.onYouTubeIframeAPIReady;
    let settled = false;
    const settle = (callback, value) => {
      if (settled) return;
      settled = true;
      callback(value);
    };
    window.onYouTubeIframeAPIReady = () => {
      if (typeof previous === 'function') previous();
      settle(resolve, window.YT);
    };
    const script = document.createElement('script');
    script.src = 'https://www.youtube.com/iframe_api';
    script.async = true;
    const fail = (error) => {
      script.remove();
      ytApiPromise = null; // allow a later retry after a transient failure
      settle(reject, error);
    };
    script.onerror = () => fail(new Error('YouTube player could not load'));
    document.head.appendChild(script);
    window.setTimeout(() => fail(new Error('YouTube player timed out')), 12000);
  });
  return ytApiPromise;
}

function initYouTubeMusic(videoId) {
  bgMusic = { kind: 'youtube', player: null };
  const host = document.createElement('div');
  host.setAttribute('aria-hidden', 'true');
  host.style.cssText = 'position:fixed;left:-9999px;top:0;width:2px;height:2px;opacity:0;pointer-events:none;';
  document.body.appendChild(host);

  let warned = false;
  const warn = (error) => {
    if (!warned) { console.warn('[music]', error); warned = true; }
  };
  const volume = () => Math.min(100, Math.max(0, Math.round(SITE_CONFIG.musicVolume)));
  const interactionEvents = ['pointerdown', 'keydown', 'touchstart', 'click', 'wheel'];
  let player = null;

  // Register before the API loads: an interaction that happens while the
  // player is still loading must not be lost.
  const unmute = () => {
    if (!player) return; // the listener stays until the player is ready
    try {
      player.unMute();
      player.setVolume(volume());
      player.playVideo();
    } catch (error) { warn(error); }
    interactionEvents.forEach((name) => window.removeEventListener(name, unmute, true));
  };
  interactionEvents.forEach((name) => {
    window.addEventListener(name, unmute, { passive: true, capture: true });
  });

  loadYouTubeApi().then((YT) => {
    if (!YT || !YT.Player) throw new Error('YouTube API unavailable');
    const playerVars = {
      autoplay: 1, controls: 0, disablekb: 1, fs: 0,
      modestbranding: 1, playsinline: 1, loop: 1, playlist: videoId
    };
    if (location.protocol === 'http:' || location.protocol === 'https:') playerVars.origin = location.origin;

    player = new YT.Player(host, {
      width: '2',
      height: '2',
      videoId,
      playerVars,
      events: {
        onReady: () => {
          bgMusic.player = player;
          player.setVolume(volume());
          player.mute();
          player.playVideo();
          if (userHasInteracted) unmute();
        },
        onError: (event) => warn('YouTube player error ' + event.data)
      }
    });
  }).catch(warn);
}

function initBackgroundMusic() {
  if (bgMusic || !SITE_CONFIG.musicEnabled || !SITE_CONFIG.musicFile) return;
  const videoId = youtubeVideoId(SITE_CONFIG.musicFile);
  if (videoId) {
    // A YouTube iframe can stall the loader on a phone, so keep it off the
    // critical path. Direct uploaded/linked audio starts right below.
    const startYouTube = () => initYouTubeMusic(videoId);
    if (document.readyState === 'complete') startYouTube();
    else window.addEventListener('load', startYouTube, { once: true });
    return;
  }

  // A real element in the document is more reliable than a detached Audio(),
  // especially on mobile browsers and for linked (cross-origin) media.
  const audio = document.createElement('audio');
  audio.src = SITE_CONFIG.musicFile;
  audio.loop = true;
  audio.preload = 'auto';
  audio.volume = Math.min(1, Math.max(0, SITE_CONFIG.musicVolume / 100));
  audio.muted = false;
  audio.setAttribute('playsinline', '');
  audio.hidden = true;
  document.body.appendChild(audio);
  bgMusic = audio;

  // loop is handled by the browser; this is a fallback for browsers that fire
  // ended before the loop point (or when a stream/URL does not loop itself).
  audio.addEventListener('ended', () => {
    audio.currentTime = 0;
    audio.play().catch(() => {});
  });

  let warned = false;
  const tryPlay = () => audio.play().catch((error) => {
    if (!warned) { console.warn('[music]', error); warned = true; }
    return false;
  });
  const start = () => {
    tryPlay().then((played) => {
      if (played !== false) return;
      // Browsers that block audible autoplay still allow muted playback.
      // Turn the sound back on at the visitor's first interaction.
      audio.muted = true;
      tryPlay();
      const events = ['pointerdown', 'keydown', 'touchstart', 'click', 'wheel'];
      const unmute = () => {
        audio.muted = false;
        tryPlay();
        events.forEach((name) => window.removeEventListener(name, unmute, true));
      };
      events.forEach((name) => {
        window.addEventListener(name, unmute, { passive: true, capture: true });
      });
    });
  };

  // Settings are ready before the loader fades. Direct audio is cheap, so
  // begin during the loader instead of waiting for window.load.
  start();
}

/* =========================================================
   11. Side reveals + avatar fallback + contact form
   ========================================================= */
(function initReveal() {
  const targets = $$('.hero-inner > *, .section-title, .card, .locked, .post-card, .personal-card');
  targets.forEach((element, index) => {
    // Alternate direction for a refined side-sweep effect.
    element.classList.add('reveal', index % 2 === 0 ? 'from-left' : 'from-right');
  });

  if (!('IntersectionObserver' in window)) {
    targets.concat(pendingRevealTargets).forEach((element) => element.classList.add('visible'));
    return;
  }

  const observer = new IntersectionObserver((entries) => {
    entries.forEach((entry) => {
      // Remove on exit, add on entry: the sweep replays on every scroll.
      entry.target.classList.toggle('visible', entry.isIntersecting);
    });
  }, { threshold: 0.12, rootMargin: '0px 0px -40px 0px' });

  siteRevealObserver = observer;
  targets.concat(pendingRevealTargets.splice(0)).forEach((element) => observer.observe(element));
})();

(function initAvatarFallback() {
  const ring = $('#profileRing');
  const img = $('#profileImg');
  if (!ring || !img) return;
  const missing = () => ring.classList.add('no-photo');
  const present = () => ring.classList.remove('no-photo');
  if (img.complete && img.naturalWidth === 0) missing();
  img.addEventListener('error', missing);
  img.addEventListener('load', present);
})();

(function initContact() {
  const form = $('#contactForm');
  if (!form) return;

  const note = document.createElement('p');
  note.className = 'form-note';
  note.hidden = true;
  form.appendChild(note);

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    const button = form.querySelector('button[type="submit"]');
    if (button && button.disabled) return;
    if (button) button.disabled = true;
    const name = String($('#cfName') ? $('#cfName').value : '').trim();
    const email = String($('#cfEmail') ? $('#cfEmail').value : '').trim();
    const message = String($('#cfMessage') ? $('#cfMessage').value : '').trim();

    try {
      const result = await apiCall('contact/submit', { method: 'POST', body: { name, email, message } });
      if (result && result.ok) {
        note.textContent = t('messageSent');
        note.hidden = false;
        form.reset();
        return;
      }

      // No backend (pure static hosting): keep the original email-app fallback.
      note.textContent = t('messageFail') + ' — ' + t('openEmail');
      note.hidden = false;
      const subject = encodeURIComponent('Website message from ' + name);
      const mailBody = encodeURIComponent('Name: ' + name + '\nEmail: ' + email + '\n\n' + message);
      window.location.href = 'mailto:' + SITE_CONFIG.contactEmail + '?subject=' + subject + '&body=' + mailBody;
    } finally {
      if (button) button.disabled = false;
    }
  });
})();

/* =========================================================
   Boot
   ========================================================= */
loadSiteSettings();
loadPublicPosts();
loadPublicVideos();
loadDiaryList();
scheduleIdle(() => {
  apiCall('analytics/track', {
    method: 'POST',
    body: { path: location.pathname + location.hash, referrer: document.referrer }
  });
});

/* =========================================================
   12. Star particles — exact snippet, added behind content.
   One guarded generator inside a non-interactive fixed layer.
   ========================================================= */
(function registerStarParticles() {
  function start() {
    if (window.__starParticleGenerator) return;
    window.__starParticleGenerator = true;

    function makeLayer(id, parent) {
      let layer = document.getElementById(id);
      if (!layer) {
        layer = document.createElement('div');
        layer.id = id;
        layer.setAttribute('aria-hidden', 'true');
        parent.appendChild(layer);
      }
      return layer;
    }

    const layers = [];
    const preloader = document.getElementById('preloader');
    if (preloader) layers.push(makeLayer('preloaderStars', preloader));
    layers.push(makeLayer('starParticles', document.body));

    layers.forEach((container) => {
      for (let i = 0; i < 150; i += 1) {
        const s = document.createElement('div');
        s.className = 'star';
        s.style.left = Math.random() * 100 + 'vw';
        s.style.top = Math.random() * 100 + 'vh';
        s.style.animationDelay = Math.random() * 2 + 's';
        container.appendChild(s);
      }
    });
  }

  if (document.body) start();
  else document.addEventListener('DOMContentLoaded', start, { once: true });
})();
