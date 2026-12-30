# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.2.0] - 2026-12-30

### Added
- Liquid Glass mirrored UI redesign with Cobalt Blue (`cobalt`) as default theme, floating ambient aurora orbs, interactive cursor glass spotlight, specular light-sweep hover effects on CTAs, generously rounded cards/buttons, multi-layer shadows, and pill-style toggle switches.
- Multi-theme selector with 6 curated themes (**Blu Zaffiro**, **Oceano Ciano**, **Viola Ametista**, **Smeraldo**, **Ambra Tramonto**, **Cristallo Chiaro**) persisted in `localStorage` and accessible from both Chat Settings and the Pomodoro appearance modal.

### Changed
- Regenerated PWA icons (`180`, `192`, `512`, SVG, base64 `apple-touch-icon`), screenshots (`narrow`, `wide`), and `manifest.json` palette to match the new Cobalt Blue default theme.
- Bumped Service Worker cache version to `flux-v0.2.0`.

## [0.1.0] - 2026-12-30

### Added
- Cloudflare Workers backend port (`worker/`) with `wrangler.jsonc`: D1 SQLite database (`flux-db`), Durable Object (`FluxRealtimeDO`) using the WebSocket Hibernation API, static asset hosting from `public/` (with dynamic `/manifest.json` root path override), observability logs/traces, and optional R2 attachment binding.
- Stealth Pomodoro focus timer cover screen with Focus / Short Break / Long Break modes, drift-compensated ring countdown, Web Audio chime, daily session counter, and Screen Wake Lock toggle.
- Anti-false-positive `RESET × 7` unlock trigger with optional client-side 4–6 digit PIN (PBKDF2/SHA-256), quick lock button, `Ctrl+Shift+L` shortcut, `visibilitychange` background lock, and configurable inactivity timeout.
- Zero-dependency Node.js backend using `node:http`, `node:sqlite`, `node:crypto`, and custom RFC 6455 WebSocket hub (`server/ws-server.js`).
- 1:1 private messaging with conversation search, unread badges, user profiles, realtime presence (`online` / `offline` / `last seen`), and `typing...` indicators.
- Client-side end-to-end encryption for text messages only (`ECDH P-256` + `HKDF-SHA-256` + `AES-GCM-256`), IndexedDB private key vault, safety code verification, and passphrase-encrypted key backup export/import.
- Realtime single/double/colored delivery and read receipts with per-message timestamps.
- Unencrypted binary attachment upload (file picker & drag-and-drop) with progress bar, inline image lightbox, PDF preview, and authorized download preserving original filename and size.
- Installable PWA configuration (`manifest.json`, inline base64 `apple-touch-icon`, generated PNG icons & screenshots, Network-First `sw.js` with multi-trigger update notifications, discreet web notifications).
- Pure Node asset generator (`scripts/generate-assets.js`), cross-platform launchers (`start.bat`, `start.sh`), and automated CLI integrity + E2E test suite (`tests/`).
