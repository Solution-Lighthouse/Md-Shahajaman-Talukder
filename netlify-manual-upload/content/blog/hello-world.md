---
title: "Hello, World"
date: "2026-01-15"
excerpt: "A first note about why this site exists and how it is put together."
---

# Hello, World

This is the first public post on this site. It lives in `content/blog/hello-world.md` and is published from `/admin`.

## Why build this?

I wanted one place for notes that are okay to share, and a separate place for things that are not. Frontend code never sees a password — the diary is encrypted at build time, and editing goes through Netlify Identity + Git Gateway.

- Public posts are generated into `assets/posts.json` at build time.
- Private posts are encrypted into `assets/private.json` and unlock with a password.
- Language preference stays in the browser's localStorage; music and profile settings come from `/admin`.

> Write things down. Future you will be glad you did.

Edit this post in **Decap CMS** at `/admin`.
