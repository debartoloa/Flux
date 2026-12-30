# Flux Automated CLI Tests

Run the full verification suite from the repository root:

```bash
npm test
# or on Linux/macOS/Git Bash:
./tests/run_all.sh
```

## Included Suites
- `test_pwa_integrity.js`: Verifies required files, `manifest.json` PNG-only icons/screenshots, `sw.js` `PRECACHE_ASSETS` existence, inline base64 `apple-touch-icon`, version consistency (`0.1.0`), and `node --check` syntax validation across all JS modules.
- `test_e2e_server.js`: Launches an isolated server instance in `tests/output/` (cleaned up automatically) and verifies:
  - `/api/health`
  - User registration with real Web Crypto `ECDH P-256` keys
  - 1:1 conversation creation
  - RFC 6455 WebSocket auth, online/offline presence, and `lastSeenAt`
  - Typing indicator relay
  - `AES-GCM-256` message encryption, SQLite ciphertext-only storage, and recipient decryption
  - Delivery/read receipt progression (`sent` → `delivered` → `read` with timestamps)
  - Unencrypted binary attachment upload and authorized byte-for-byte download
