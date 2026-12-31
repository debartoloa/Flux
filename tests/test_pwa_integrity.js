import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { compareSemver } from '../public/js/pwa.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');
const PUBLIC_DIR = path.join(ROOT, 'public');

const EXPECTED_VERSION = '0.13.6';

function check(label, fn) {
  fn();
  console.log(`  [PASS] ${label}`);
}

console.log('=== Flux PWA Integrity Tests ===');

check('Required root files exist', () => {
  for (const rel of ['package.json', 'README.md', 'CHANGELOG.md', '.gitignore', 'start.bat', 'start.sh']) {
    assert.ok(fs.existsSync(path.join(ROOT, rel)), `Missing root file: ${rel}`);
  }
});

check('Required public PWA files exist', () => {
  for (const rel of ['index.html', 'manifest.json', 'sw.js', 'css/style.css', '.well-known/assetlinks.json']) {
    assert.ok(fs.existsSync(path.join(PUBLIC_DIR, rel)), `Missing public file: ${rel}`);
  }
});

check('manifest.json is valid with PNG-only icons and screenshots', () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(PUBLIC_DIR, 'manifest.json'), 'utf8'));
  assert.equal(manifest.name, 'Flux');
  assert.equal(manifest.display, 'standalone');
  assert.ok(Array.isArray(manifest.icons) && manifest.icons.length >= 4, 'Expected separate any/maskable icons');

  for (const icon of manifest.icons) {
    assert.equal(icon.type, 'image/png', `Icon must be PNG: ${icon.src}`);
    assert.ok(icon.purpose === 'any' || icon.purpose === 'maskable', `Separate purpose required: ${icon.purpose}`);
    const iconPath = path.resolve(PUBLIC_DIR, icon.src);
    assert.ok(fs.existsSync(iconPath), `Missing icon file: ${icon.src}`);
    const head = fs.readFileSync(iconPath).subarray(0, 8);
    assert.deepEqual([...head], [137, 80, 78, 71, 13, 10, 26, 10], `Invalid PNG signature: ${icon.src}`);
  }

  assert.ok(Array.isArray(manifest.screenshots) && manifest.screenshots.length >= 2, 'Expected narrow and wide screenshots');
  for (const shot of manifest.screenshots) {
    const shotPath = path.resolve(PUBLIC_DIR, shot.src);
    assert.ok(fs.existsSync(shotPath), `Missing screenshot file: ${shot.src}`);
  }
});

check('sw.js PRECACHE_ASSETS all exist on disk and version matches', () => {
  const swText = fs.readFileSync(path.join(PUBLIC_DIR, 'sw.js'), 'utf8');
  const verMatch = swText.match(/const SW_VERSION\s*=\s*'([^']+)'/);
  assert.ok(verMatch, 'Missing SW_VERSION in sw.js');
  assert.equal(verMatch[1], EXPECTED_VERSION, 'SW_VERSION mismatch');

  const arrMatch = swText.match(/const PRECACHE_ASSETS\s*=\s*\[([\s\S]*?)\];/);
  assert.ok(arrMatch, 'Missing PRECACHE_ASSETS in sw.js');
  const entries = [...arrMatch[1].matchAll(/'([^']+)'/g)].map((m) => m[1]);
  assert.ok(entries.length > 5, 'PRECACHE_ASSETS unexpectedly small');

  for (const entry of entries) {
    const target = entry === './' ? path.join(PUBLIC_DIR, 'index.html') : path.resolve(PUBLIC_DIR, entry);
    assert.ok(fs.existsSync(target), `PRECACHE_ASSETS entry missing on disk: ${entry}`);
  }
});

check('index.html has inline base64 apple-touch-icon and matching version', () => {
  const html = fs.readFileSync(path.join(PUBLIC_DIR, 'index.html'), 'utf8');
  assert.match(html, /<link\s+rel="apple-touch-icon"[^>]*href="data:image\/png;base64,[A-Za-z0-9+/=]{100,}"/, 'Missing inline base64 apple-touch-icon');
  assert.ok(html.includes(`v${EXPECTED_VERSION}`), 'Expected version badge in index.html');
  assert.ok(html.includes(`?v=${EXPECTED_VERSION}`), 'Expected versioned asset query string in index.html');
  assert.ok(!html.includes('black-translucent'), 'Must not use black-translucent status bar style');
});

check('Version consistency across config.js, package.json, and server.js', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  assert.equal(pkg.version, EXPECTED_VERSION);

  const cfg = fs.readFileSync(path.join(PUBLIC_DIR, 'js', 'config.js'), 'utf8');
  assert.ok(cfg.includes(`APP_VERSION = '${EXPECTED_VERSION}'`), 'config.js APP_VERSION mismatch');

  const srv = fs.readFileSync(path.join(ROOT, 'server', 'server.js'), 'utf8');
  assert.ok(srv.includes(`APP_VERSION = '${EXPECTED_VERSION}'`), 'server.js APP_VERSION mismatch');

  const wrk = fs.readFileSync(path.join(ROOT, 'worker', 'index.js'), 'utf8');
  assert.ok(wrk.includes(`APP_VERSION = '${EXPECTED_VERSION}'`), 'worker/index.js APP_VERSION mismatch');
});

check('compareSemver prevents false-positive PWA update prompts', () => {
  assert.equal(compareSemver('0.11.1', '0.11.0'), 1);
  assert.equal(compareSemver('0.10.1', '0.11.0'), -1);
  assert.equal(compareSemver('0.11.0', '0.11.0'), 0);
  assert.equal(compareSemver('v1.0.0', '0.11.9'), 1);
  assert.equal(compareSemver(null, '0.11.0'), null);
});

check('All JS files pass node --check syntax validation', () => {
  const dirs = [
    path.join(PUBLIC_DIR, 'js'),
    path.join(PUBLIC_DIR),
    path.join(ROOT, 'server'),
    path.join(ROOT, 'worker'),
    path.join(ROOT, 'scripts'),
    path.join(ROOT, 'tests')
  ];
  const files = new Set();
  for (const dir of dirs) {
    for (const name of fs.readdirSync(dir)) {
      if (name.endsWith('.js')) {
        files.add(path.join(dir, name));
      }
    }
  }
  for (const file of files) {
    execFileSync(process.execPath, ['--check', file], { stdio: 'pipe' });
  }
  assert.ok(files.size >= 15, `Expected >=15 JS files checked, got ${files.size}`);
});

console.log('All PWA integrity checks passed!\n');
