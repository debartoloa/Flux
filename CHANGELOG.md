# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.17.0] - 2027-01-01

### Added
- **Local-First Offline Chat & E2EE Text Cache (`public/js/chat-cache.js`):** Conversations and encrypted E2EE message ciphertexts are now persisted per-`userId` in IndexedDB (`flux_chat_cache_v1`, never storing plaintext on disk). Flux now hydrates the chat list and conversation history instantaneously from local storage (0 ms) and remains fully readable offline alongside cached images and voice notes, syncing automatically with the server whenever online and purging cleanly on clear/delete/logout.

## [0.16.0] - 2027-01-01

### Added
- **Hybrid Local Media Cache (`public/js/media-cache.js`):** Images, voice messages, and attachments are now cached locally in IndexedDB (`flux_media_v1`) immediately on upload (sender) and on first open/play (recipient), enabling instant offline playback/viewing and zero redundant server downloads. Automatically cleans conversation media on clear/delete, with live local cache size & **Svuota cache locale** control in Settings → *Opzioni avanzate*.
- **Automatic 30-Day Server Media Expiration (`worker/migration_v0.16.0.sql`, `worker/index.js`, `server/server.js`):** Heavy binary payloads (`attachment_chunks` in D1 / R2 objects / disk files) older than 30 days (configurable via `MEDIA_TTL_DAYS`) are automatically purged while keeping lightweight metadata (`attachments.purged_at`) and returning `410 Gone` gracefully for uncached devices — keeping Cloudflare D1 lean while E2EE text history remains permanently synced across devices.
- **Super Technical Storage Cleanup (`POST /api/admin/storage/purge-expired`):** Added a **Pulisci media >30gg** button in the Super Technical workspace header for on-demand server storage cleanup.

## [0.15.1] - 2026-12-31

### Changed
- **E2EE Security Modal Copy:** Updated the unencrypted attachments notice in `#modal-e2ee` to explicitly mention voice messages alongside images, PDFs, and generic files.

## [0.15.0] - 2026-12-31

### Added
- **Voice Messages (WhatsApp / Telegram Style — `public/js/voice-recorder.js`):**
  - Smart Mic ↔ Send composer toggle: tap the microphone when the text box is empty to open the live Liquid Glass recording bar with pulsing indicator, `MM:SS` timer (5-minute cap), real-time Web Audio amplitude waveform, Trash/Cancel, and Send button (auto-cleans mic stream on switch/lock/logout/background).
  - Cross-platform codec priority (`audio/mp4` AAC/M4A first for universal iOS Safari + Android + Desktop playback, with Opus/WebM and OGG fallbacks).
  - Custom Liquid Glass inline voice player in chat bubbles (`public/js/ui-chat.js`) with Play/Pause (auto-pauses other players), clickable 28-bar waveform scrubbing, elapsed/total duration, `1× / 1.5× / 2×` playback speed toggle, and `🎤 Messaggio vocale` sidebar preview.
- **HTTP `206 Partial Content` Range Streaming (`worker/index.js`, `server/uploads.js`):** Added full byte-range streaming (`Accept-Ranges: bytes`, `Content-Range`) across Cloudflare R2, D1 chunked storage, and Node.js disk storage, plus inline `audio/*` preview headers so iOS Safari `<audio>` plays and scrubs voice notes smoothly.

## [0.14.0] - 2026-12-31

### Changed
- **User-Friendly Chat Backup & Multi-Device Sync UX (`public/index.html`, `public/css/style.css`, `public/js/app.js`):** Replaced cryptographic jargon ("Key Vault", "PBKDF2 210k", exposed local fingerprint) with plain-language **Backup & Sincronizzazione Chat** controls: clear status card, single primary button (**Imposta / Cambia password di recupero chat** or **Sblocca chat su questo dispositivo**), password visibility eye toggle in unlock/setup modals, built-in "Non la ricordi?" recovery guidance, and collapsible **Opzioni avanzate** for JSON backup export/import and public key ID.

## [0.13.6] - 2026-12-31

### Added
- **Copy Fingerprint Button in Settings (`#copy-my-fp-btn`):** Added a **Copia** button with SVG icon right beside the local key fingerprint (`#settings-my-fp`) in Settings for one-tap clipboard copy with toast feedback.

## [0.13.5] - 2026-12-31

### Fixed
- **Service Worker `new Request(req, ...)` Crash Fix (`public/sw.js`):** Reverted `new Request(req, { cache: 'no-cache' })` back to spec-safe `fetch(req)`. Constructing a `Request` from a `mode: 'navigate'` request throws a synchronous `TypeError` in Chromium/Edge, which could break CSS/page loading after Service Worker activation. Cloudflare Workers already sends `Cache-Control: public, max-age=0, must-revalidate` on all static assets.

## [0.13.4] - 2026-12-31

### Fixed
- **Edge HTTP/2 Retry & Single-Screen Pomodoro Fit (`public/js/pwa.js`, `public/css/style.css`):** Added automatic retry in `fetchServerVersion()` to recover from Edge `ERR_HTTP2_PROTOCOL_ERROR` on idle pooled connections, refined `.cover-main` / `.cover-card` spacing so the entire Pomodoro view fits cleanly on 1080p viewports even with browser bookmarks bars visible, and themed the root page scrollbar.

## [0.13.3] - 2026-12-31

### Fixed
- **Root-Cause Fix for Edge Auto-Update (`public/js/pwa.js`, `public/sw.js`):**
  - Removed the early `return` on `activeVer < APP_VERSION` that previously skipped the `/api/health` version check whenever Edge's SW controller trailed a Network-First page load.
  - Moved the authoritative `GET /api/health` (`cache: 'no-store'`) SemVer check to **step 1** of `inspectRegistration`.
  - Used `new Request(req, { cache: 'no-cache' })` for HTML/JS/CSS app-shell fetches in `sw.js`, cleared stale caches and used a one-shot cache-busted navigation (`?u=<ts>`, stripped cleanly on load) on **Aggiorna ora**, and made the chat version pills clickable to trigger manual update checks from inside Chat.

## [0.13.2] - 2026-12-31

### Fixed
- **Account Switch / Logout Workspace Reset (`public/js/app.js`):** Logging out of `SUPERADMIN` and logging back into a regular account now cleanly resets `has-active-chat`, restores `#chat-empty-state`, clears stale in-memory conversations/caches/search filter, and ensures the sidebar and conversations render immediately without leaving a blank pane.

## [0.13.1] - 2026-12-31

### Fixed
- **Reliable Auto-Update on Edge & Throttled SWs (`public/js/pwa.js`):** Attached `statechange` listeners to already-`installing` Service Workers and added an authoritative `GET /api/health` (`cache: 'no-store'`) SemVer comparison fallback alongside `reg.waiting` / `controller`. Clicking **Aggiorna ora** now also clears stale caches if the server is ahead of a delayed Service Worker before reloading.

## [0.13.0] - 2026-12-31

### Changed
- **Full-Size Central Super Technical Workspace (`#admin-dashboard-view`):** Moved the Super Technical Panel out of the Settings modal directly into the main central chat pane (`#chat-pane`). Whenever a `SUPERADMIN` logs in—or when a user temporarily elevates via the reusable technical code + Super Password—the central area immediately displays the full 2-column Technical Dashboard (live DB stats, User Management, Database Conversations cleanup, Custom Multi-Use Code, and Super Password Rotation), with a dedicated amber **Pannello Super Tecnico** button in the sidebar to switch back anytime.

## [0.12.0] - 2026-12-31

### Added
- **Temporary Super Password Elevation (`POST /api/admin/elevate`):** Entering the reusable Super Technical invite code (e.g. `FLUX-0000-0000-0000`) from any logged-in account now opens a dedicated **Super Password Tecnica** challenge modal instead of creating an empty chat. Upon verification (protected by persistent 5-attempt / 5-minute D1 brute-force lockout in `admin_lockouts`), it issues a short-lived 30-minute in-memory `SUPERADMIN` session that opens the Technical Panel directly over the live database **without logging out of the current user account**, and auto-revokes on panel close or quick lock.
- **Full Live Database Control in Technical Panel:** Added live attachments/push counters and a full database conversations list with **Svuota** (`POST /api/admin/conversations/:id/clear`) and **Elimina chat** (`DELETE /api/admin/conversations/:id`) actions.

## [0.11.1] - 2026-12-31

### Fixed
- **False-Positive PWA Update Banner (`public/js/pwa.js`):** Replaced naive `!==` string comparison with strict SemVer ordering (`compareSemver(candidateVer, APP_VERSION) > 0`). When a Network-First reload already serves the newer page (`APP_VERSION`) while the previous older Service Worker controller is still active, Flux now silently triggers background SW catch-up (`SKIP_WAITING` without reload) instead of wrongly displaying *"Nuova versione disponibile!"*. The update banner now also displays the exact newer target version (`vX.Y.Z`) and auto-hides once synced.

## [0.11.0] - 2026-12-31

### Added
- **Super Technical (`SUPERADMIN`) Role & Technical Panel:** Added role-based access (`users.role`) and a dedicated Technical Panel inside Settings (visible exclusively to `SUPERADMIN` accounts, zero secrets in source code) with live system stats, full user management (password reset, session revocation, account deletion with last-admin guard), own Super Password rotation (`POST /api/admin/rotate-password`), and custom multi-use invite code creation (`POST /api/admin/invites/custom`).
- **Reusable Multi-Use Invites (`worker/migration_v0.11.0.sql`):** Added `invites.reusable` and `invites.use_count` on both Cloudflare Workers D1 and local Node.js SQLite so authorized reusable invite codes remain active across multiple redemptions until revoked or expired.

## [0.10.1] - 2026-12-31

### Fixed
- **Always-Fixed Top Header Bar:** Switched `.app-header` from `position: sticky` (which was broken by `overflow-x: hidden` on `html, body`) to `position: fixed; top: 0; left: 0; right: 0;` with matching safe-area top offset on `.cover-main`, replaced `overflow-x: hidden` on `html, body` with `overflow-x: clip`, and added `flex-shrink: 0` on `.sidebar-header` and `.chat-header`.

## [0.10.0] - 2026-12-31

### Added
- **Client-Side QR Code Invites (`public/js/qr-encoder.js`):** Generating an invite code now displays a crisp, high-contrast ISO/IEC 18004 QR Code (ECC Level M, 4-module white quiet zone) rendered 100% offline in the browser alongside the classic `FLUX-XXXX-XXXX-XXXX` code, with **Copia codice**, **Salva QR** (PNG download), and **Condividi QR** (Web Share API on mobile).
- **Built-In QR Scanner & Gallery Fallback (`public/js/qr-scanner.js`):** Added **Scansiona QR** (inline rear-camera viewfinder with automatic stream cleanup on close/tab switch/lock) and **Da immagine** (decode QR from screenshot/gallery) in the *Inserisci codice* tab. Uses native `BarcodeDetector` when available with a lazy-loaded local Apache-2.0 `jsQR` fallback (`public/js/vendor/jsqr.js`, attributed in `THIRD_PARTY_LICENSES.md`) for iOS Safari and Firefox. Scanning immediately redeems the invite and opens the 1:1 chat.
- **Stealth Native-Camera QR Link Support (`#c=FLUX-...`):** Scanning a Flux invite QR with a phone's native camera opens Flux safely behind the Pomodoro cover, strips the URL fragment immediately, stores the pending invite in `sessionStorage`, and automatically starts the 1:1 chat right after unlock.
- **QR Round-Trip Test Suite (`tests/test_qr_roundtrip.js`):** Added automated ISO/IEC 18004 round-trip verification across QR Versions 1–10 and Flux invite URL payloads.

## [0.9.1] - 2026-12-30

### Changed
- **Logo Hover Sound:** Hovering over the Flux brand mark or wordmark with a mouse plays the synthesized liquid "fluxante" sound (`playFluxSendSound`, 250 ms cooldown, respects audio toggles).
- **Clearer Invite / Add Contact Action:** Moved the invite/add-contact trigger (`#new-chat-btn`) out of the sidebar header into a full-width Liquid Glass action button directly below the search bar with a `user-plus` icon and explicit label (*Aggiungi contatto — Inserisci o crea codice invito*). Updated the empty-state button to match.
- **Unified Quick Lock Icon:** Replaced the power-button icon on `#chat-quick-lock-btn` (right chat header) with the same amber padlock icon used on `#quick-lock-btn` (left sidebar header).

## [0.9.0] - 2026-12-30

### Added
- **Long-Press Chat Context Action Menu:** Holding down (~480 ms) or right-clicking any contact in the chat list (or peer name in the active header) opens a Liquid Glass action menu with **Apri conversazione**, **Segna come letta**, **Sicurezza & codice E2EE**, **Svuota chat**, **Elimina chat**, and **Elimina chat e contatto**.
- **Server Endpoints & Realtime Sync:** Added `POST /api/conversations/:id/clear` and `DELETE /api/conversations/:id?removeContact=true|false` on both Cloudflare Workers (`worker/index.js`, `worker/realtime-do.js`) and Node.js (`server/server.js`, `server/ws-server.js`), cleaning up messages, attachments (D1/R2/disk), and broadcasting `conversation:cleared` / `conversation:deleted` to both participants.

## [0.8.0] - 2026-12-30

### Changed
- **Real High-Resolution Wallpapers (`public/assets/wallpapers/`):** Replaced all inline SVG tiling patterns with 7 curated monochrome high-resolution JPEG wallpapers generated in Google Flow (**Seta Fluida**, **Vetro Liquido**, **Notte Doodle**, **Monolite**, **Ombre Zen**, **Cosmo Sottile**, **Luce Radente**) alongside **Aurora Pura** in a symmetrical 2×4 grid.
- Upgraded the 10%-step color overlay to use `mix-blend-mode: color` inside isolated stacking layers (`.ambient-bg` and `.chat-wallpaper-layer`) so highlights, shadows, and photographic textures stay razor-sharp when tinted by the active theme.
- Wallpapers are intentionally cached at runtime on first use (kept out of `PRECACHE_ASSETS`) to keep Service Worker updates lightweight and instant.

## [0.7.0] - 2026-12-30

### Added
- **"Fluxante" Chat Send Sound:** Synthesized a brief (~160 ms) liquid-glass upward sweep sound via Web Audio API (`playFluxSendSound` in `public/js/pomodoro.js`) played on message send, with a dedicated toggle switch and "Prova suono" preview button in Settings (`chatSoundsEnabled`).
- **Always-Visible Version in Chat:** Added synced version pills (`v0.7.0`) in both the Chat sidebar footer and the active 1:1 conversation header so the running version is always visible on desktop and mobile.

## [0.6.2] - 2026-12-30

### Fixed
- Rendered the selected wallpaper pattern and optional 10%-step theme color tint overlay crisply inside the 1:1 chat pane (`.chat-wallpaper-layer`), preventing the glass backdrop blur from washing out the wallpaper.

## [0.6.1] - 2026-12-30

### Fixed
- **Reliable Web Push Delivery in Background / Locked Screen / Multi-Device:** Tracked live client viewport visibility (`client:state`) in `FluxRealtimeDO` and `server/ws-server.js` so stealth Web Push now dispatches whenever the recipient is not actively focused on that exact conversation (fixing missed pushes when a WebSocket stays open in background, minimized, on another chat, or as a mobile zombie socket).
- **FCM / APNs / WNS Header Compatibility:** Removed `Topic` and explicit `Content-Length: 0` headers that could cause legacy FCM (`/fcm/send/`) rejections, while keeping Service Worker tag grouping (`tag: 'flux-session-reminder'`), and surfaced per-device HTTP status details on `/api/push/test`.
- Guarded `message:read` receipts on `document.visibilityState === 'visible' && document.hasFocus()` so messages received while the tab/screen is hidden are not prematurely marked read.

## [0.6.0] - 2026-12-30

### Added
- **Selectable Wallpapers & Optional 10%-Step Color Overlay:** Added 6 crisp vector/glass wallpapers (**Aurora Pura**, **Topografia**, **Cristallo Hex**, **Costellazioni**, **Onde Liquide**, **Prisma Vetro**) with an optional **"Sovrapponi colore allo sfondo"** toggle flag and a 10%-step intensity control (`10%` to `100%` via slider and `−10%`/`+10%` buttons), persisted in `localStorage` and accessible from both Chat Settings and the Pomodoro appearance modal.

## [0.5.0] - 2026-12-30

### Added
- **Interactive Profile Photo & Swipe Cropper (`public/js/avatar-editor.js`):** Users can upload, crop, reposition with 1-finger swipe / mouse drag, zoom with 2-finger pinch / mouse wheel / slider, rotate 90°, preview contacts' profile photos in Lightbox, or remove their photo at any time.
- **Database & Realtime Profile Sync (`worker/migration_v0.5.0.sql`):** Added `users.avatar_url` storing optimized `256×256` JPEG data URLs (validated server-side, SVG rejected), with realtime `profile:updated` notifications scoped strictly to connected contacts.

## [0.4.3] - 2026-12-30

### Added
- **Built-in D1 Chunked Attachment Storage (`attachment_chunks`):** Unencrypted file uploads/downloads on Cloudflare Workers now work immediately out of the box (up to 15 MB per file via 256 KB base64 chunks + streaming `ReadableStream` download) even when Cloudflare R2 is not enabled on the account, while still seamlessly supporting R2 (up to 50 MB) if configured.

## [0.4.2] - 2026-12-30

### Fixed
- Added explicit loading state, automatic `InvalidStateError` stale-subscription recovery, Service Worker registration timeout, and persistent diagnostic error box with Retry button for Web Push setup in Settings (instead of transient toast + silent toggle revert).

## [0.4.1] - 2026-12-30

### Fixed
- Fixed oversized vertical message bubbles caused by `white-space: pre-wrap` being applied to `.msg-bubble` instead of `.msg-text` (which rendered HTML template indentation whitespace as empty lines).

## [0.4.0] - 2026-12-30

### Added
- **Stealth Background Web Push (VAPID RFC 8292 / RFC 8030):** Zero-dependency `ECDSA P-256` VAPID push sender (`worker/push.js`, `server/push.js`) using payload-less "tickle" pushes so zero chat metadata ever reaches external push servers.
- **Per-Device Subscription Lifecycle:** New `push_subscriptions` table (`worker/migration_v0.4.0.sql`), REST endpoints (`/api/push/vapid-public-key`, `/api/push/status`, `/api/push/subscribe`, `/api/push/unsubscribe`, `/api/push/test`), automatic `404`/`410 Gone` pruning, automatic revoke on logout, and Settings UI with device count, iOS Home Screen guidance, test button, and revoke-all action.
- **Service Worker Stealth Push & Click Guard (`flux-v0.4.0`):** Displays a grouped neutral Pomodoro reminder (`tag: 'flux-session-reminder'`, `renotify: true`) on every push and forces returning to `COVER_POMODORO` (`FORCE_STEALTH_COVER`) when tapped.
- Preserved the in-app Web Audio Pomodoro bell chime for foreground discreet notifications.

## [0.3.0] - 2026-12-30

### Added
- **Multi-Device Encrypted Key Vault:** Client-side `PBKDF2-SHA-256` (210k iterations) + `AES-GCM-256` encrypted Key Vault (`users.encrypted_key_vault`, `PUT /api/me/key-vault`) with per-`userId` IndexedDB isolation, automatic unlock on new devices, optional dedicated Zero-Knowledge passphrase mode, legacy device migration banner, and `409 Conflict` server-side anti-overwrite guard.
- **Invite-Only Privacy Model:** Explicit `contacts` graph and single-use, expiring, revocable invite codes (`FLUX-XXXX-XXXX-XXXX`, stored hashed via SHA-256 in `invites`) with `POST/GET/DELETE /api/invites`, `POST /api/invites/redeem`, and `GET /api/contacts`.
- **Database Migration (`worker/migration_v0.3.0.sql`):** Non-destructive migration adding `encrypted_key_vault`, `contacts`, `invites`, and backfilling existing conversations into `contacts`.

### Changed
- **Scoped Realtime Presence:** Both `FluxRealtimeDO` (Cloudflare Workers) and `server/ws-server.js` now restrict `presence:snapshot` and `presence:update` exclusively to connected contacts, plus emit `contact:added` when an invite is redeemed.
- Replaced the "New Chat" user search modal with the invite-code redeem/generate interface.
- Bumped version and Service Worker cache to `v0.3.0` (`flux-v0.3.0`).

### Removed
- Removed global public user listing endpoint `GET /api/users` to eliminate user enumeration and unauthorized presence/key exposure.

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
