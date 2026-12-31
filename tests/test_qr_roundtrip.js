import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { encodeQR } from '../public/js/qr-encoder.js';
import { extractInviteCode } from '../public/js/qr-scanner.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');

// Load vendored Apache-2.0 jsQR in a clean sandbox to independently decode our generated QR matrices
const jsqrCode = fs.readFileSync(path.join(ROOT, 'public', 'js', 'vendor', 'jsqr.js'), 'utf8');
const sandbox = { window: {}, self: {}, module: { exports: {} } };
sandbox.exports = sandbox.module.exports;
vm.runInNewContext(jsqrCode, sandbox);
const jsQR = sandbox.module.exports || sandbox.window.jsQR;
assert.equal(typeof jsQR, 'function', 'Failed to load vendored jsQR');

function rasterizeAndDecode(text) {
  const qr = encodeQR(text);
  const quiet = 4;
  const scale = 4;
  const dim = (qr.size + quiet * 2) * scale;
  const rgba = new Uint8ClampedArray(dim * dim * 4);
  rgba.fill(255); // Pure white background

  for (let r = 0; r < qr.size; r++) {
    for (let c = 0; c < qr.size; c++) {
      if (!qr.modules[r][c]) continue;
      for (let dy = 0; dy < scale; dy++) {
        for (let dx = 0; dx < scale; dx++) {
          const y = (r + quiet) * scale + dy;
          const x = (c + quiet) * scale + dx;
          const idx = (y * dim + x) * 4;
          rgba[idx] = 6;
          rgba[idx + 1] = 11;
          rgba[idx + 2] = 22;
          rgba[idx + 3] = 255;
        }
      }
    }
  }

  const decoded = jsQR(rgba, dim, dim, { inversionAttempts: 'dontInvert' });
  assert.ok(decoded, `jsQR failed to decode QR v${qr.version} for "${text}"`);
  assert.equal(decoded.data, text, `Decoded payload mismatch for QR v${qr.version}`);
  return qr;
}

console.log('=== Flux QR Code Round-Trip Tests ===');

const testPayloads = [
  'FLUX-7K4M-9P2Q-3W8N', // V2 (19 bytes)
  'https://flux.debartoloa.workers.dev/#c=FLUX-7K4M-9P2Q-3W8N', // V4 (58 bytes)
  'http://localhost:3000/#c=FLUX-ABCD-1234-EF56', // V3 (44 bytes)
  'A'.repeat(10),  // V1
  'B'.repeat(25),  // V2
  'C'.repeat(40),  // V3
  'D'.repeat(60),  // V4
  'E'.repeat(80),  // V5
  'F'.repeat(100), // V6
  'G'.repeat(120), // V7 (tests Version Info bits!)
  'H'.repeat(148), // V8 (tests mixed RS blocks!)
  'I'.repeat(175), // V9
  'J'.repeat(205)  // V10 (tests 16-bit char count!)
];

for (const payload of testPayloads) {
  const qr = rasterizeAndDecode(payload);
  console.log(`  [PASS] QR v${qr.version} (${qr.size}x${qr.size}, mask ${qr.mask}) round-trip OK (${payload.length} bytes)`);
}

// Verify extractInviteCode helper
assert.equal(extractInviteCode('FLUX-7K4M-9P2Q-3W8N'), 'FLUX-7K4M-9P2Q-3W8N');
assert.equal(extractInviteCode('  flux-abcd-1234-ef56  '), 'FLUX-ABCD-1234-EF56');
assert.equal(extractInviteCode('https://flux.debartoloa.workers.dev/#c=FLUX-7K4M-9P2Q-3W8N'), 'FLUX-7K4M-9P2Q-3W8N');
assert.equal(extractInviteCode('https://example.com/unrelated'), null);
console.log('  [PASS] extractInviteCode handles raw codes, URLs, and invalid strings');
console.log('All QR round-trip tests passed!\n');
