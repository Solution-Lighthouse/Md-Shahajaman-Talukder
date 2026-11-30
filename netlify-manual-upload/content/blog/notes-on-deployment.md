---
title: "Notes on Deployment"
date: "2026-02-04"
excerpt: "What happens between git push and a live Netlify site."
---

## The short version

1. I push Markdown to GitHub.
2. Netlify sees the push and runs `node scripts/build-posts.js`.
3. The script turns public Markdown into `assets/posts.json`, settings into `assets/site.json`, and the diary into encrypted `assets/private.json`.
4. Netlify publishes the folder and the CDN updates.

## The interesting part

Private Markdown is encrypted with AES-256-GCM before it ever reaches the CDN. The key comes from a password that lives in a Netlify environment variable, never in `script.js`. The Personal section asks for that password and decrypts locally in the browser.

Editing still happens in Decap CMS behind Netlify Identity + Git Gateway. No secret is hardcoded in the frontend.
