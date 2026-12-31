# Flux Automated CLI Tests

Run the full verification suite from the repository root:

```bash
npm test
# or on Linux/macOS/Git Bash:
./tests/run_all.sh
```

## Included Suites
- **`test_pwa_integrity.js`:** Verifies required root/public files, `manifest.json` PNG-only icons and screenshots, `sw.js` `PRECACHE_ASSETS` existence on disk, inline base64 `apple-touch-icon`, version consistency across `package.json` / `config.js` / `sw.js` / `server.js` / `worker/index.js` / `index.html`, `compareSemver` update logic, and `node --check` syntax validation across all JS modules.
- **`test_qr_roundtrip.js`:** Verifies ISO/IEC 18004 QR Code encoding (`public/js/qr-encoder.js`) across Versions 1–10 and Flux invite URL payloads by rasterizing and decoding each matrix with the vendored Apache-2.0 `jsQR` decoder (`public/js/vendor/jsqr.js`), plus `extractInviteCode` parsing tests.
- **`test_e2e_server.js`:** Launches an isolated local Node.js server in `tests/output/` (cleaned up automatically) and verifies:
  - `/api/health`
  - User registration with real Web Crypto `ECDH P-256` keys and encrypted Key Vault
  - Invite-only privacy graph (`POST /api/invites`, `POST /api/invites/redeem`)
  - RFC 6455 WebSocket auth, scoped online/offline presence, and `lastSeenAt`
  - Typing indicator relay
  - `AES-GCM-256` message encryption, SQLite ciphertext-only storage, and recipient decryption
  - Delivery/read receipt progression (`sent` → `delivered` → `read` with timestamps)
  - Binary attachment upload and authorized byte-for-byte download
