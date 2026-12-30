# Project Handoff — Flux

## 1. Current State & Version
- **Version:** `v0.9.0` (tag `v0.9.0`, commit `1f55622` on branch `main`)
- **Repository:** `https://github.com/debartoloa/Flux`
- **Production URL (Cloudflare Workers):** `https://flux.debartoloa.workers.dev/` (auto-deploy via native Cloudflare Workers Builds on push to `main`; build `da57225e` running for `1f55622`, `70b1a4e7` succeeded for `654a4c2`).
- **Static Demo (GitHub Pages):** `https://debartoloa.github.io/Flux/` (static Pomodoro cover shell only via `.github/workflows/pages.yml`).
- **Architecture:**
  - **Frontend (`public/`):** Zero-build Vanilla HTML5/CSS3/ES6 Modules PWA, explicit FSM (`COVER_POMODORO`, `PIN_CHALLENGE`, `AUTH_GATE`, `CHAT_ACTIVE`), Cobalt Blue Liquid Glass theme + 6 selectable themes + 7 high-res JPEG wallpapers (`public/assets/wallpapers/`) with optional 10%-step `mix-blend-mode: color` tint overlay, Screen Wake Lock, optional PBKDF2 PIN, Network-First Service Worker (`flux-v0.9.0`), inline base64 `apple-touch-icon`.
  - **Backend (Cloudflare Workers `worker/`):** Workers Static Assets + **D1** SQLite (`flux-db`, UUID `8e775816-3473-444c-a939-24a454e32b2b`, region `EEUR`) + **Durable Object** (`FluxRealtimeDO` with WebSocket Hibernation API) + optional **R2** (`ATTACHMENTS`, fallback chunked storage in D1 `attachment_chunks`).
  - **Local Backend (`server/`):** Zero-dependency Node.js v24 server (`node:http`, `node:sqlite`, RFC 6455 WebSocket hub, VAPID Web Push).
- **Cloudflare Worker Secrets Configured:** `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_JWK`, `VAPID_SUBJECT`.

## 2. Completed in the Last Session
- **`v0.1.0`:** Built complete stealth Pomodoro 1:1 messaging PWA (`RESET × 7` anti-false-positive trigger, E2EE text via `ECDH P-256` + `HKDF-SHA-256` + `AES-GCM-256`, unencrypted attachments, receipts, presence, typing), Node.js backend, pure-Node PNG icon/screenshot generator, and GitHub repo `debartoloa/Flux` with GitHub Pages.
- **`v0.2.0`:** Ported backend to Cloudflare Workers (`D1` + `Durable Object` + `Static Assets`), connected native **Cloudflare Workers Builds** auto-deploy on `main`, redesigned UI in Cobalt Blue **Liquid Glass** with 6 themes and regenerated blue icons.
- **`v0.3.0`:** Implemented **Multi-Device Encrypted Key Vault** (`PBKDF2-SHA-256` 210k + `AES-GCM-256`, per-`userId` IndexedDB isolation, `409` anti-overwrite guard) and **Invite-Only Privacy Model** (removed `GET /api/users`, added single-use SHA-256-hashed `FLUX-XXXX-XXXX-XXXX` invite codes, `contacts` table, strictly scoped WS presence). Migrated live D1.
- **`v0.4.0`–`v0.4.2`:** Added zero-payload **Stealth Background Web Push (VAPID ES256)** (`worker/push.js`, `server/push.js`, `push_subscriptions` table, SW `FORCE_STEALTH_COVER` click guard, auto-recovery + persistent diagnostics in Settings).
- **`v0.4.3`:** Added **D1 chunked attachment storage** (`attachment_chunks`, 256 KB chunks, up to 15 MB) so unencrypted uploads work immediately without requiring R2.
- **`v0.5.0`:** Added **interactive profile photo cropper** (`public/js/avatar-editor.js`: swipe pan, pinch-to-zoom, wheel/slider, 90° rotate, 256×256 JPEG export), Lightbox preview, removal, and realtime `profile:updated` sync. Migrated `users.avatar_url` on live D1.
- **`v0.6.0`–`v0.6.2`:** Fixed background Web Push reliability (`client:state` viewport visibility tracking, read-receipt focus guard, removed `Topic`/`Content-Length: 0` headers for FCM compatibility); added wallpaper selector + optional 10%-step color tint rendered crisply inside both Pomodoro and `.chat-pane`.
- **`v0.7.0`:** Added synthesized Web Audio **"fluxante"** chat send sound (`playFluxSendSound`, toggle + preview in Settings) and always-visible version pills in both the Chat sidebar footer and active chat header.
- **`v0.8.0`:** Replaced SVG patterns with **7 curated high-res Flow JPEG wallpapers** (`silk`, `glass`, `doodle`, `monolith`, `botanical`, `cosmos`, `atelier`) + `Aurora Pura` (`2×4` grid) using `mix-blend-mode: color` tinting (runtime-cached, outside `PRECACHE_ASSETS`).
- **`v0.9.0`:** Added **long-press / right-click Liquid Glass chat action menu** with *Apri conversazione*, *Segna come letta*, *Sicurezza & codice E2EE*, *Svuota chat*, *Elimina chat*, and *Elimina chat e contatto*, backed by `POST /api/conversations/:id/clear` and `DELETE /api/conversations/:id?removeContact=true|false` with realtime peer sync.
- **Verification:** `node tests/test_pwa_integrity.js` and all 12 checks in `node tests/test_e2e_server.js` passed.

## 3. Known Issues / Operational Notes
- **Cloudflare R2 not enabled on account (`code 10042`):** Attachments currently use D1 chunked storage (up to 15 MB). Enabling R2 in Cloudflare Dashboard and uncommenting `r2_buckets` in `wrangler.jsonc` upgrades capacity to 50 MB seamlessly.
- **Legacy `test_e2e_server.js` background hang on Windows:** Tests print `All E2E ... tests passed!` cleanly, though PowerShell may keep the shell task open briefly if an HTTP keep-alive socket stays unref'd.
- **Web Push OS/browser constraints:** iOS Safari requires adding Flux to Home Screen before enabling push; background audio uses the OS default tone while foreground keeps the custom Web Audio chimes.
- **Security scope reminder:** Only message text is E2EE; attachments are stored in plaintext, and the Pomodoro cover protects against casual shoulder-surfing rather than forensic device inspection.
- **Path-excluded builds:** Native Cloudflare Workers Builds skips `*.md` commits (`path_excludes: ["*.md"]`), so committing `PROJECT_HANDOFF.md` will not trigger an unnecessary Worker redeploy.

## 4. Priority Next Steps
1. **Verify `v0.9.0` live on `https://flux.debartoloa.workers.dev/`:** Test the long-press action menu (*Svuota chat*, *Elimina chat*, *Elimina chat e contatto*), wallpapers with 10%-step tint, and the "fluxante" send sound on both desktop and mobile.
2. **Optional — Enable Cloudflare R2:** Turn on R2 in the Cloudflare Dashboard, create bucket `flux-attachments`, and uncomment `r2_buckets` in `wrangler.jsonc` to raise the attachment limit from 15 MB to 50 MB.
3. **Optional — Add "fluxante" incoming message sound / typing refinements:** Consider a distinct subtle sound when receiving messages while in foreground, or message-level delete/reply features if requested.
4. **Optional — Promote to `v1.0.0`:** Once the user confirms full field testing across iOS, Android, and desktop, tag and release `v1.0.0`.
