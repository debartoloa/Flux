<div align="center">

<img src="./public/assets/icons/icon-192.png" alt="Flux Icon" width="96" height="96" />

# Flux

**Stealth 1:1 End-to-End Encrypted Messaging PWA disguised behind a working Pomodoro Focus Timer**

Zero external runtime dependencies · Zero frontend build step · Liquid Glass UI · Cloudflare Workers + D1 + Durable Objects

<p>
  <img src="https://img.shields.io/badge/version-v0.17.0-3b82f6?style=for-the-badge" alt="Version v0.17.0" />
  <img src="https://img.shields.io/badge/PWA-Store--Ready-0ea5e9?style=for-the-badge" alt="PWA Store Ready" />
  <img src="https://img.shields.io/badge/E2EE-ECDH%20P--256%20%2B%20AES--GCM--256-10b981?style=for-the-badge" alt="E2EE" />
  <img src="https://img.shields.io/badge/Cloudflare-Workers%20%2B%20D1%20%2B%20DO-f59e0b?style=for-the-badge&logo=cloudflare&logoColor=white" alt="Cloudflare Workers" />
  <img src="https://img.shields.io/badge/Frontend-Zero--Build%20Vanilla%20JS-6366f1?style=for-the-badge" alt="Zero-Build Vanilla JS" />
</p>

[Live App (Cloudflare Workers)](https://flux.debartoloa.workers.dev/) · [Static Cover Demo (GitHub Pages)](https://debartoloa.github.io/Flux/) · [Changelog](./CHANGELOG.md) · [Test Suite](./tests/README.md) · [Third-Party Licenses](./THIRD_PARTY_LICENSES.md)

</div>

---

## Visual Showcase

| Desktop View | Mobile Standalone PWA |
| :---: | :---: |
| <img src="./public/assets/screenshots/wide.png" alt="Flux Desktop View" width="540" /> | <img src="./public/assets/screenshots/narrow.png" alt="Flux Mobile View" width="210" /> |

> **Default aesthetic:** Cobalt Blue **Liquid Glass** with floating aurora orbs, cursor-tracking radial spotlight sheen, specular light-sweep CTAs, **6 curated themes** (including *Cristallo Chiaro* light mode), and **7 high-resolution monochrome wallpapers** with isolated `mix-blend-mode: color` 10%-step theme tinting.

---

## Highlights & Features

| Area | Capabilities |
| :--- | :--- |
| **Stealth Pomodoro Cover** | Full working focus timer (`Focus 25m`, `Short Break 5m`, `Long Break 15m`), drift-compensated countdown, animated SVG ring, Web Audio completion chime, daily session counter, and optional Screen Wake Lock. Zero chat UI or notifications ever appear while locked. |
| **Anti-False-Positive Unlock** | Secret **`RESET × 7`** sequence (`60 ms <= gap <= 1200 ms`, total window `<= 5000 ms`) with auto-reset on mode switch, blur, or visibility change. Optional 4–6 digit PBKDF2 PIN, quick-lock padlock (`Ctrl+Shift+L`), background lock, and inactivity timeout. |
| **1:1 E2EE Messaging & Recovery** | Client-side **ECDH P-256 + HKDF-SHA-256 + AES-GCM-256** encryption for all message text (12-byte random IV + `conversationId` AAD). Per-`userId` IndexedDB key isolation, user-friendly **Backup & Sincronizzazione Chat** multi-device recovery vault (`PBKDF2` 210k), `409 Conflict` anti-overwrite guard, and shared safety codes. |
| **Invite-Only Privacy & QR Codes** | Zero public user directory (`GET /api/users` removed). Connect exclusively via single-use, expiring, revocable SHA-256-hashed codes (`FLUX-XXXX-XXXX-XXXX`) and **100% client-side ISO/IEC 18004 QR Codes** (`qr-encoder.js`), with built-in live camera scanner (`BarcodeDetector` + offline Apache-2.0 `jsQR` fallback), gallery image decode, and stealth native-camera link support (`#c=FLUX-...`). |
| **Voice Messages & Attachments** | WhatsApp/Telegram-style **Voice Messages** with live microphone amplitude waveform, cross-platform `audio/mp4` (AAC/M4A) priority, custom 28-bar scrubbable Liquid Glass player (`1× / 1.5× / 2×` speed), and **HTTP `206 Partial Content` Range streaming** for iOS Safari. **Hybrid Local Media Cache (`flux_media_v1` IndexedDB):** images, voice notes, and attachments are cached locally on the device on upload/first open and automatically purged from Cloudflare D1/R2 after 30 days (`purged_at`, `410 Gone` graceful fallback) while E2EE text history remains synced across devices. |
| **Realtime & Stealth Web Push** | Live `online`/`offline`/`last seen`, typing indicators, and `sent` → `delivered` → `read` receipts (focus-guarded). Zero-dependency **VAPID ES256 Web Push** sends payload-less "tickle" pushes based on live viewport visibility (`client:state`); tapping a notification always returns to the Pomodoro cover (`FORCE_STEALTH_COVER`). |
| **Chat Management & Avatars** | Long-press / right-click Liquid Glass action menu (*Open*, *Mark read*, *E2EE Security*, *Clear chat*, *Delete chat*, *Delete chat & contact*) with realtime peer sync. Interactive profile photo cropper (swipe pan, pinch-to-zoom, 90° rotate, `256×256` JPEG, SVG rejected). |
| **Super Technical Workspace** | Optional `SUPERADMIN` role (zero secrets in source code) with full-size central Technical Dashboard: live DB stats, user management (password reset, session revocation, deletion), conversation cleanup, custom multi-use technical codes, Super Password rotation, and temporary 30-min elevation (`POST /api/admin/elevate`) protected by persistent D1 brute-force lockout. |

---

## System Architecture

```mermaid
flowchart LR
  subgraph Client["Browser / Installable PWA (Vanilla ES6, Zero Build)"]
    UI["Liquid Glass UI & FSM"]
    Crypto["Web Crypto E2EE + Key Vault"]
    QR["Client QR Encoder & Scanner"]
    Voice["MediaRecorder + Waveform Player"]
    SW["Network-First Service Worker"]
  end

  subgraph Edge["Cloudflare Workers Edge (worker/)"]
    API["REST API + Static Assets"]
    DO["FluxRealtimeDO (WS Hibernation)"]
    D1["Cloudflare D1 (SQLite)"]
    R2["Optional R2 / D1 Chunks (HTTP 206)"]
    Push["VAPID ES256 Push Sender"]
  end

  Relays["APNs / FCM / WNS / Autopush"]

  UI <--> Crypto
  UI <--> QR
  UI <--> Voice
  Client <-->|"HTTPS REST + Range 206"| API
  Client <-->|"WSS Realtime + client:state"| DO
  API <--> D1
  API <--> R2
  DO <--> D1
  DO --> Push --> Relays --> SW
```

### Application Finite State Machine (FSM)

```mermaid
stateDiagram-v2
  [*] --> COVER_POMODORO
  COVER_POMODORO --> PIN_CHALLENGE : RESET x 7 (PIN enabled)
  COVER_POMODORO --> AUTH_GATE : RESET x 7 (no session)
  COVER_POMODORO --> CHAT_ACTIVE : RESET x 7 (active session)
  PIN_CHALLENGE --> AUTH_GATE : PIN valid (no session)
  PIN_CHALLENGE --> CHAT_ACTIVE : PIN valid (active session)
  PIN_CHALLENGE --> COVER_POMODORO : Cancel / Lock
  AUTH_GATE --> CHAT_ACTIVE : Login or Register
  AUTH_GATE --> COVER_POMODORO : Back / Lock
  CHAT_ACTIVE --> COVER_POMODORO : Quick Lock / Ctrl+Shift+L / Inactivity / Background / Push Click
```

---

## Project Structure

```text
Flux/
├── public/                        # Zero-build PWA frontend (served by Workers Assets or Node.js)
│   ├── index.html                 # App shell (Pomodoro, PIN, Auth, Chat, Super Technical Workspace, Modals)
│   ├── manifest.json              # Neutral Pomodoro PWA manifest (PNG-only icons & screenshots)
│   ├── sw.js                      # Network-First Service Worker + Stealth Push + Update protocol
│   ├── css/style.css              # Cobalt Blue Liquid Glass + 6 themes + wallpapers + responsive layout
│   ├── js/
│   │   ├── config.js              # APP_VERSION, FSM states, themes, wallpapers, stealth thresholds
│   │   ├── state.js               # Centralized FSM transitions & reactive store
│   │   ├── pomodoro.js            # Drift-compensated timer, Wake Lock, Web Audio chimes, RESET x 7
│   │   ├── crypto.js              # ECDH P-256 + HKDF + AES-GCM-256 + PBKDF2 Key Vault & PIN
│   │   ├── qr-encoder.js          # Pure ISO/IEC 18004 QR Code encoder (V1-V10, ECC M)
│   │   ├── qr-scanner.js          # BarcodeDetector + lazy local Apache-2.0 jsQR camera/image scanner
│   │   ├── voice-recorder.js      # MediaRecorder (audio/mp4 AAC priority) + live AnalyserNode waveform
│   │   ├── avatar-editor.js       # Touch/mouse interactive profile photo cropper (256x256 JPEG)
│   │   ├── api.js                 # REST fetch wrapper + XHR upload progress
│   │   ├── realtime.js            # WebSocket client with heartbeat & exponential backoff
│   │   ├── pwa.js                 # SemVer auto-update (/api/health + SW), install flow, push lifecycle
│   │   ├── ui-chat.js             # Chat list, bubbles, receipts, custom voice player, long-press
│   │   ├── app.js                 # App bootstrap, auth, lock/unlock, admin workspace wiring
│   │   └── vendor/jsqr.js         # Local offline Apache-2.0 jsQR v1.4.0 decoder fallback
│   └── assets/
│       ├── icons/                 # Generated PNG icons (180, 192, 512) & SVG
│       ├── screenshots/           # narrow.png (540x720) & wide.png (1280x720)
│       └── wallpapers/            # 7 curated high-res monochrome Flow JPEG wallpapers
├── worker/                        # Cloudflare Workers serverless backend (D1 + Durable Object + R2)
│   ├── index.js                   # Edge router, REST API, HTTP 206 Range streaming, SUPERADMIN APIs
│   ├── realtime-do.js             # Durable Object WebSocket hub (Hibernation API, scoped presence)
│   ├── auth.js                    # PBKDF2-SHA-256 hashing, sessions, constant-time compare
│   ├── push.js                    # Zero-dependency VAPID ES256 Web Push sender
│   ├── format.js                  # Serializers, invite code generator/normalizer, avatar validation
│   ├── schema.sql                 # Full D1 SQLite schema
│   └── migration_v*.sql           # Incremental non-destructive D1 migrations
├── server/                        # Zero-dependency local Node.js v24 backend (node:http + node:sqlite)
│   ├── server.js                  # Static + REST API + WS upgrade entrypoint
│   ├── db.js                      # Built-in node:sqlite schema & auto-migrations
│   ├── auth.js                    # scrypt password hashing, sessions, rate limiting
│   ├── uploads.js                 # Streaming upload & HTTP 206 Range download
│   ├── push.js                    # Local VAPID ES256 Web Push service
│   └── ws-server.js               # Native RFC 6455 WebSocket hub
├── scripts/generate-assets.js     # Pure-Node PNG icon & screenshot generator
├── tests/                         # Automated CLI integrity, QR round-trip & E2E suites
├── wrangler.jsonc                 # Cloudflare Workers, D1, Durable Object & Assets config
├── THIRD_PARTY_LICENSES.md        # Apache-2.0 attribution for vendored jsQR
├── CHANGELOG.md                   # Keep a Changelog history
└── start.bat / start.sh           # Cross-platform local launchers
```

---

## Quick Start

### 1. Production Deployment (Cloudflare Workers)
Flux deploys automatically on every push to `main` via **Cloudflare Workers Builds** (`npx wrangler deploy`) to `https://flux.debartoloa.workers.dev/`.

```bash
# Apply D1 schema to a fresh Cloudflare D1 database
npx wrangler d1 execute flux-db --remote --file=worker/schema.sql

# Configure Web Push VAPID secrets (generated once, never committed)
npx wrangler secret put VAPID_PUBLIC_KEY
npx wrangler secret put VAPID_PRIVATE_JWK
npx wrangler secret put VAPID_SUBJECT

# Deploy manually
npm run deploy
```

> **Note on GitHub Pages (`https://debartoloa.github.io/Flux/`):** GitHub Pages serves only the static frontend shell (`public/`) for previewing the Pomodoro timer and Liquid Glass UI. For live accounts, realtime messaging, voice notes, and push notifications, use the **Cloudflare Workers** deployment or run the local Node.js server below.

### 2. Local Development (Node.js v22.5+, Zero `npm install`)

```bash
# Start the local server (or double-click start.bat / run ./start.sh)
npm start

# Open http://localhost:3000 in two browsers/tabs
# Press RESET 7 times rapidly on the Pomodoro timer to unlock
```

### 3. Automated Verification Suite

```bash
npm test
# Runs:
#  1. tests/test_pwa_integrity.js  (manifest, PNG signatures, PRECACHE_ASSETS, SemVer, node --check)
#  2. tests/test_qr_roundtrip.js   (ISO/IEC 18004 QR V1-V10 encode + jsQR decode round-trip)
#  3. tests/test_e2e_server.js     (auth, E2EE DB ciphertext check, WS presence/receipts, uploads)
```

---

## REST API & WebSocket Reference

<details>
<summary><strong>Expand full REST API &amp; WebSocket protocol reference</strong></summary>

### Authentication & Profile
| Method & Path | Description |
| :--- | :--- |
| `GET /api/health` | Server runtime, live `APP_VERSION`, storage mode, and push availability (`no-store`). |
| `POST /api/auth/register` | Register account (`username`, `displayName`, `password`, optional `publicKeyJwk`, `encryptedKeyVault`). |
| `POST /api/auth/login` | Authenticate and issue opaque 30-day Bearer session token. |
| `POST /api/auth/logout` | Revoke current session token. |
| `GET /api/me` · `PATCH /api/me` | Read or update profile (`displayName`, `statusText`, `avatarColor`, `avatarUrl`). |
| `PUT /api/me/public-key` | Publish device public key (`409 Conflict` anti-overwrite guard). |
| `PUT /api/me/key-vault` | Save or re-encrypt client-side multi-device Key Vault. |

### Invite-Only Contacts, Conversations & Media
| Method & Path | Description |
| :--- | :--- |
| `GET /api/contacts` | List connected contacts only (zero global user enumeration). |
| `GET /api/invites` · `POST /api/invites` · `DELETE /api/invites/:id` | List, generate, or revoke single-use expiring invite codes. |
| `POST /api/invites/redeem` | Redeem invite code / QR payload to connect and open a 1:1 chat (or trigger Super Password challenge for reusable technical codes). |
| `GET /api/conversations` · `POST /api/conversations` | List or open 1:1 conversations (restricted to existing contacts). |
| `POST /api/conversations/:id/clear` | Delete all messages and attachments in a chat while keeping the conversation open. |
| `DELETE /api/conversations/:id?removeContact=true\|false` | Delete the conversation and optionally remove the mutual contact link. |
| `GET /api/conversations/:id/messages?limit=80&before=<ts>` | Paginated E2EE messages + attachment metadata. |
| `POST /api/attachments` | Raw binary upload (`X-Conversation-Id`, `X-File-Name`, `Content-Type`). |
| `GET /api/attachments/:id?mode=preview\|download` | Authorized streaming with full **HTTP `206 Partial Content` Range** support (`Accept-Ranges: bytes`). |

### Web Push & Super Technical (`SUPERADMIN`)
| Method & Path | Description |
| :--- | :--- |
| `GET /api/push/vapid-public-key` · `GET /api/push/status` | Retrieve VAPID public key and active device count. |
| `POST /api/push/subscribe` · `/unsubscribe` · `/test` | Manage stealth VAPID subscriptions and inspect per-device delivery status. |
| `POST /api/admin/elevate` | Temporary 30-min `SUPERADMIN` elevation using reusable technical code + Super Password (5-fail D1 lockout). |
| `GET /api/admin/users` | Live DB overview: users, conversations, messages, attachments, push devices (`SUPERADMIN` only). |
| `POST /api/admin/users/:id/reset-password` · `/revoke-sessions` · `DELETE /api/admin/users/:id` | User account administration (`SUPERADMIN` only). |
| `POST /api/admin/conversations/:id/clear` · `DELETE /api/admin/conversations/:id` | Database conversation cleanup (`SUPERADMIN` only). |
| `POST /api/admin/invites/custom` · `POST /api/admin/rotate-password` | Manage custom reusable technical code and rotate Super Password (`SUPERADMIN` only). |

### WebSocket (`/ws`)
- **Auth:** First frame `{ "type": "auth", "token": "<bearer>" }`
- **Heartbeat & Viewport:** `ping`/`pong`, `client:state` (`visible`, `focused`, `activeConversationId`)
- **Presence & Typing:** `presence:snapshot`, `presence:update`, `typing:start`, `typing:stop`, `typing:update`
- **Messaging & Sync:** `message:send` → `message:ack` (`sent`) → `message:new` + `message:status` (`delivered` / `read`), `profile:updated`, `contact:added`, `conversation:cleared`, `conversation:deleted`

</details>

---

## Security & Privacy Model

| Aspect | Behavior & Scope |
| :--- | :--- |
| **Message Text** | Encrypted **end-to-end** on the client (`ECDH P-256` + `HKDF-SHA-256` + `AES-GCM-256`). Neither the server nor a `SUPERADMIN` can read message text. |
| **Attachments & Voice Notes** | Intentionally stored and streamed **unencrypted** for instant previews, HTTP 206 audio scrubbing, and cross-browser compatibility. |
| **Metadata** | The server stores routing IDs, timestamps, delivery/read states, presence, and file names/sizes/MIME types. |
| **Stealth Cover & Push** | The Pomodoro cover protects against casual shoulder-surfing; zero-payload pushes hide all chat content from OS push relays. It does not conceal network traffic or installed PWA files from forensic device inspection. |
| **iOS / Browser Constraints** | HTTPS is required for Web Crypto, Service Workers, Camera/Mic, Wake Lock, and Web Push (`http://localhost` works locally). On iOS Safari 16.4+, background Web Push requires **Add to Home Screen** first and uses the system default notification tone in background. |
| **Zero Secrets in Repo** | No admin password, VAPID private key, or fixed technical invite code is ever stored in source code. |
