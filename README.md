# Flux (`v0.15.1`)

**Flux** is an installable Progressive Web App (PWA) for private 1:1 messaging disguised behind a fully functional **Pomodoro focus timer** ("stealth mode"), featuring a **Cobalt Blue Liquid Glass** default interface with 6 selectable themes and 7 curated high-resolution JPEG wallpapers (plus **Aurora Pura**) with optional 10%-step color-graded theme tint overlay in Settings.

The entire project runs with **zero external npm dependencies** and **zero frontend build step**:
- **Frontend (`public/`):** Pure Vanilla HTML5, CSS3, and ES6 Modules (`type="module"`), Web Crypto API, IndexedDB, Service Worker (Network-First), Screen Wake Lock, and mobile/iOS standalone support.
- **Backend (`server/`):** Native Node.js v24 HTTP server with built-in `node:sqlite` (`DatabaseSync`), `node:crypto`, streaming file storage, and a clean RFC 6455 WebSocket hub (`server/ws-server.js`).

---

## Features

- **Stealth Pomodoro Cover (`COVER_POMODORO`):**
  - Opens directly into a working Pomodoro timer (`Focus 25m`, `Short Break 5m`, `Long Break 15m`) with drift-compensated countdown, animated SVG ring, Web Audio completion chime, daily session counter, and optional Screen Wake Lock.
  - Zero chat strings, icons, or notifications appear while locked.
- **Secret Unlock (`RESET × 7`) with Anti-False-Positive Logic:**
  - Press the **RESET** button **7 times** consecutively within a controlled timing window (`60 ms <= gap <= 1200 ms`, total window `<= 5000 ms`).
  - Counter automatically resets on slow gaps, ultra-fast double-bounce clicks, mode changes, Start/Pause, Skip, `visibilitychange`, or window `blur`.
  - Optionally protected by a 4–6 digit client-side PIN (PBKDF2/SHA-256 + random salt) configurable in Settings.
  - Instant lock back to the Pomodoro screen via the Quick Lock button, `Ctrl+Shift+L`, background `visibilitychange`, or configurable inactivity timeout.
- **1:1 Private Messaging:**
  - Multi-conversation sidebar with search, last message preview, timestamps, unread badges, and quick switching.
  - User profile management (display name, status text, avatar color, and custom **profile photo** with interactive swipe/pinch-to-zoom/rotate cropper and realtime sync to contacts).
- **Realtime Presence & Activity:**
  - Live `online`, `offline`, and `last seen` via WebSocket heartbeat (20s ping/45s sweep) and clean disconnect.
  - Realtime `typing...` indicator in both header and message stream.
- **Client-Side Encrypted Text & Multi-Device Key Vault (Text Only):**
  - Every text message is encrypted on the client with **ECDH P-256** key agreement, **HKDF-SHA-256**, and **AES-GCM-256** (random 12-byte IV + conversation ID as AAD).
  - The server stores **only ciphertext**, IV, algorithm label, and minimal routing metadata.
  - Private keys are isolated per `userId` in IndexedDB (`flux_e2ee_v1`) and synced across devices via a client-side encrypted **Key Vault** (`PBKDF2-SHA-256`, 210,000 iterations + `AES-GCM-256` with AAD). Users can keep seamless account-password unlocking or switch to a dedicated Zero-Knowledge Vault passphrase in Settings.
  - Server-side `409 Conflict` guard prevents a new device from accidentally overwriting an existing account public key.
- **Invite-Only Privacy (Zero Public User Directory + QR Code Invites):**
  - No global user listing or user search endpoint exists (`GET /api/users` removed).
  - Connections are established exclusively through cryptographic single-use, expiring, revocable invite codes (`FLUX-XXXX-XXXX-XXXX`, stored hashed via SHA-256) accompanied by a **100% client-side ISO/IEC 18004 QR Code** (`public/js/qr-encoder.js`), with Save PNG and Web Share support.
  - Other Flux users can scan the QR via the built-in live camera scanner (`BarcodeDetector` + offline Apache-2.0 `jsQR` fallback for iOS Safari/Firefox), upload a QR screenshot, or scan with their phone's native camera (`#c=FLUX-...`, stripped immediately to keep the Pomodoro cover stealth and auto-redeemed right after unlock) to start the 1:1 chat automatically.
  - Profiles, public keys, and realtime online/offline presence (`presence:snapshot`, `presence:update`) are strictly scoped to connected contacts only.
- **Delivery & Read Receipts:**
  - 1 gray tick: `sent` (persisted on server)
  - 2 gray ticks: `delivered` (pushed to recipient device)
  - 2 cyan ticks: `read` (opened in active chat, with timestamp details on click)
- **Unencrypted Attachments & Voice Messages (WhatsApp / Telegram Style):**
  - Any file format supported via file picker or drag & drop, plus native **Voice Messages** (`public/js/voice-recorder.js`) with live microphone amplitude waveform, automatic `audio/mp4` (AAC/M4A) cross-platform codec priority (fallback WebM/OGG), custom Liquid Glass inline waveform player with click-to-seek and `1× / 1.5× / 2×` speed toggle, and full **HTTP `206 Partial Content` Range streaming** for reliable iOS Safari playback.
  - Uploaded and downloaded directly in plaintext for fast streaming, inline image lightbox preview, inline PDF preview, upload progress bar, and original filename/size preservation.
- **PWA & Background Stealth Web Push (VAPID RFC 8292):**
  - Installable on desktop and mobile (`manifest.json` with neutral timer icon, inline base64 `apple-touch-icon`, Network-First Service Worker, and in-app update banner).
  - Standard **Web Push with VAPID ES256** (`worker/push.js` / `server/push.js`, zero external libraries) delivers alerts even when the app is closed or the phone screen is locked.
  - Uses **zero-payload ("tickle") pushes** (`Content-Length: 0`, `Topic: flux-session`) so zero sender names, conversation IDs, or text ever reach Apple/Google/Mozilla push servers.
  - The Service Worker (`public/sw.js`) always displays a neutral grouped Pomodoro reminder (`tag: 'flux-session-reminder'`, `renotify: true`) and clicking it **always returns to the Pomodoro cover screen** (`FORCE_STEALTH_COVER`), never opening a chat directly.
  - Subscriptions are bound per account/device, automatically updated on login, pruned on `404`/`410 Gone`, and revoked on logout or via Settings.

---

## Project Structure

```text
AGY-FLUX/
├── public/
│   ├── index.html                  # App shell (Pomodoro, PIN, Auth, Chat, Modals)
│   ├── manifest.json               # PWA manifest (neutral "Flux" timer metadata)
│   ├── sw.js                       # Network-First Service Worker + update handler
│   ├── .well-known/assetlinks.json # Android TWA placeholder
│   ├── css/style.css               # Obsidian dark theme, responsive layout, scrollbars
│   ├── js/
│   │   ├── config.js               # APP_VERSION, FSM enum, Pomodoro & stealth thresholds
│   │   ├── state.js                # FSM transitions & centralized store
│   │   ├── pomodoro.js             # Timer loop, chime, Wake Lock, RESET x 7 detector
│   │   ├── crypto.js               # ECDH P-256 + HKDF + AES-GCM-256 + PBKDF2 PIN
│   │   ├── api.js                  # REST fetch wrapper + XHR attachment upload
│   │   ├── realtime.js             # WebSocket client with reconnect & heartbeat
│   │   ├── pwa.js                  # SW update checker, install flow, discreet notify
│   │   ├── ui-chat.js              # Chat list, bubbles, ticks, attachment cards
│   │   └── app.js                  # Bootstrap, lock/unlock flows, event wiring
│   └── assets/
│       ├── icons/                  # SVG + PNG (180, 192, 512)
│       └── screenshots/            # narrow.png (540x720), wide.png (1280x720)
├── server/
│   ├── server.js                   # HTTP static + REST API + WS upgrade entrypoint
│   ├── db.js                       # SQLite schema & helpers (node:sqlite)
│   ├── auth.js                     # scrypt password hashing, sessions, rate limiting
│   ├── uploads.js                  # Streaming plaintext upload & authorized download
│   └── ws-server.js                # RFC 6455 WebSocket hub (presence, receipts, relay)
├── scripts/
│   └── generate-assets.js          # Pure Node PNG icon & screenshot generator
├── tests/
│   ├── test_pwa_integrity.js       # Manifest, icons, PRECACHE_ASSETS & JS syntax check
│   ├── test_e2e_server.js          # Full E2E test (auth, E2EE, DB check, WS, files)
│   ├── run_all.sh                  # Unified CLI runner
│   └── README.md
├── start.bat                       # Windows launcher
├── start.sh                        # Linux/macOS launcher
├── package.json
├── CHANGELOG.md
└── README.md
```

---

## REST API & WebSocket Reference

### REST Endpoints
- `GET /api/health` — Server status & version.
- `POST /api/auth/register` — Register user (`username`, `displayName`, `password`, optional `publicKeyJwk`, `keyFingerprint`).
- `POST /api/auth/login` — Authenticate and issue opaque Bearer token.
- `POST /api/auth/logout` — Revoke current session token.
- `GET /api/me` / `PATCH /api/me` — Read or update profile (`displayName`, `statusText`, `avatarColor`).
- `PUT /api/me/public-key` — Publish device `publicKeyJwk` and `keyFingerprint` (`409` guard against accidental overwrite).
- `PUT /api/me/key-vault` — Save or re-encrypt the client-side Key Vault for multi-device decryption continuity.
- `GET /api/push/vapid-public-key` / `GET /api/push/status` — Retrieve VAPID public key and linked device count.
- `POST /api/push/subscribe` / `POST /api/push/unsubscribe` / `POST /api/push/test` — Register, revoke, or test stealth Web Push subscriptions.
- `GET /api/contacts` — List only connected contacts (no public user directory).
- `GET /api/invites` / `POST /api/invites` / `DELETE /api/invites/:id` — Manage single-use expiring invite codes.
- `POST /api/invites/redeem` — Redeem an invite code to connect and open a 1:1 conversation.
- `GET /api/conversations` / `POST /api/conversations` — List or open 1:1 conversations (restricted to existing contacts).
- `POST /api/conversations/:id/clear` — Delete all messages and attachments in a conversation while keeping the chat open.
- `DELETE /api/conversations/:id?removeContact=true|false` — Delete the entire conversation and optionally remove the contact link.
- `GET /api/conversations/:id/messages?limit=60&before=<ts>` — Paginated encrypted messages + attachment metadata.
- `POST /api/attachments` — Raw binary plaintext upload (`X-Conversation-Id`, `X-File-Name`, `Content-Type`).
- `GET /api/attachments/:id?mode=preview|download` — Authorized file streaming.

### WebSocket (`/ws`)
- Client sends first frame: `{ "type": "auth", "token": "<bearer>" }`
- Heartbeat: `{ "type": "ping" }` → `{ "type": "pong", "ts": ... }`
- Presence: `presence:snapshot`, `presence:update`
- Messaging: `message:send` → `message:ack` (`sent`) → `message:new` + `message:status` (`delivered`) → `message:read` → `message:status` (`read`)
- Typing: `typing:start` / `typing:stop` → `typing:update`

---

## Cloudflare Workers Deployment (D1 + Durable Objects + Optional R2)

Flux also includes a serverless Cloudflare Workers backend in `worker/` configured via `wrangler.jsonc`:
- **Static PWA frontend:** served directly from `./public` via Workers Static Assets (`manifest.json` paths are dynamically rewritten to `/` at the edge).
- **Database:** Cloudflare **D1** (`flux-db`, schema in `worker/schema.sql`).
- **Realtime WebSocket:** **Durable Object** (`FluxRealtimeDO`) using the WebSocket Hibernation API.
- **Attachments (unencrypted):** Works out of the box via chunked **D1** storage (`attachment_chunks`, 256 KB chunks, up to **15 MB** per file) even when Cloudflare R2 is not enabled; automatically switches to **Cloudflare R2** (up to **50 MB**) if the optional `ATTACHMENTS` binding is enabled in `wrangler.jsonc`.

```bash
# Manual deploy to Cloudflare Workers
npx wrangler deploy
```

**Automatic Deploy on `git push` to `main`:**
Connected natively via **Cloudflare Workers Builds** (`debartoloa/Flux` → branch `main` → `npx wrangler deploy`). Every push to `main` automatically deploys to `https://flux.debartoloa.workers.dev`.

## Quick Start (Local Node.js)

**Live Frontend Demo (GitHub Pages — static timer only):** https://debartoloa.github.io/Flux/

> **Note:** GitHub Pages serves only the static PWA frontend (`public/`) via `.github/workflows/pages.yml` (the working Pomodoro stealth timer and installable shell). For full authentication, realtime messaging, and storage, use the **Cloudflare Workers** deployment above or run `server/server.js` locally.

**Requirement:** Node.js `v22.5+` (verified on `v24.15.0`). No `npm install` needed.

```bash
# 1. Start the server (or double-click start.bat / run ./start.sh)
npm start

# 2. Open http://localhost:3000 in two browsers/tabs
# 3. On the Pomodoro timer, press RESET 7 times quickly to unlock
# 4. Register two accounts (e.g. alice and bob) and start a 1:1 chat
```

To regenerate icons and screenshots:
```bash
npm run assets
```

To run the automated test suite:
```bash
npm test
```

---

## Security Notes & Limitations

1. **Text-Only E2EE:** Only message text is encrypted client-side (`ECDH P-256` + `HKDF-SHA-256` + `AES-GCM-256`). Attachments (images, PDFs, documents, generic files) are intentionally **not encrypted** so previews and downloads remain fast and compatible.
2. **Metadata Visibility:** The server sees sender/recipient IDs, conversation IDs, timestamps, delivery/read states, online presence, and attachment names/sizes/MIME types.
3. **Client-Side Disguise Limitations:** The Pomodoro cover provides casual visual privacy ("shoulder-surfing" protection) and rapid locking. It does not conceal network traffic, installed PWA files, or browser storage from someone with forensic access to the device.
4. **Device Key Lifecycle:** Private keys are stored locally in IndexedDB. If browser data is cleared without exporting a key backup JSON, previously encrypted text messages cannot be decrypted.
5. **HTTPS Requirement:** In production, deploy behind HTTPS (TLS) so `window.crypto.subtle`, Service Workers, `PushManager`, and `navigator.wakeLock` operate in a Secure Context (`http://localhost` works locally).
6. **OS/Browser Web Push & Audio Trade-offs:**
   - **iOS / iPadOS (Safari 16.4+):** Background Web Push requires adding Flux to the Home Screen first (*Share → Add to Home Screen*) and granting permission via a user tap inside the installed PWA.
   - **Background Notification Sound:** Standard Web Push does not allow custom audio files (such as the in-app Web Audio Pomodoro chime) while the app is closed or the screen is locked — iOS, Android, and desktop OSes enforce the default system notification tone. The custom Pomodoro chime is preserved whenever Flux is open in the foreground.
   - **Visible Notification Requirement:** Safari/iOS requires every `push` event to call `showNotification(...)`; silent background wake-ups are disallowed and cause subscription revocation. Flux therefore always displays a neutral Pomodoro reminder grouped under a single tag (`flux-session-reminder`).
