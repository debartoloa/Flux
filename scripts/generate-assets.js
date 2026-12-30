import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');
const ICONS_DIR = path.join(ROOT, 'public', 'assets', 'icons');
const SHOTS_DIR = path.join(ROOT, 'public', 'assets', 'screenshots');
const INDEX_HTML = path.join(ROOT, 'public', 'index.html');

fs.mkdirSync(ICONS_DIR, { recursive: true });
fs.mkdirSync(SHOTS_DIR, { recursive: true });

// CRC32 lookup table for PNG chunks
const CRC_TABLE = new Uint32Array(256);
for (let i = 0; i < 256; i++) {
  let c = i;
  for (let k = 0; k < 8; k++) {
    c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
  }
  CRC_TABLE[i] = c >>> 0;
}

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, 'ascii');
  const crcInput = Buffer.concat([typeBuf, data]);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(crcInput), 0);
  return Buffer.concat([len, typeBuf, data, crcBuf]);
}

function encodePNG(width, height, rgba) {
  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0; // compression
  ihdr[11] = 0; // filter
  ihdr[12] = 0; // interlace

  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (stride + 1)] = 0; // filter none
    rgba.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
  }
  const compressed = zlib.deflateSync(raw, { level: 9 });
  return Buffer.concat([
    signature,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', compressed),
    pngChunk('IEND', Buffer.alloc(0))
  ]);
}

function clamp(v, min = 0, max = 1) {
  return v < min ? min : (v > max ? max : v);
}

function lerp(a, b, t) {
  return a + (b - a) * t;
}

function blendPixel(buf, width, x, y, r, g, b, a) {
  if (x < 0 || y < 0 || x >= width || a <= 0) return;
  const idx = (y * width + x) * 4;
  if (idx + 3 >= buf.length) return;
  const alpha = clamp(a, 0, 1);
  const inv = 1 - alpha;
  buf[idx] = Math.round(r * alpha + buf[idx] * inv);
  buf[idx + 1] = Math.round(g * alpha + buf[idx + 1] * inv);
  buf[idx + 2] = Math.round(b * alpha + buf[idx + 2] * inv);
  buf[idx + 3] = 255;
}

function fillRect(buf, width, height, x0, y0, w, h, r, g, b, a = 1) {
  const sx = Math.max(0, Math.floor(x0));
  const sy = Math.max(0, Math.floor(y0));
  const ex = Math.min(width, Math.ceil(x0 + w));
  const ey = Math.min(height, Math.ceil(y0 + h));
  for (let y = sy; y < ey; y++) {
    for (let x = sx; x < ex; x++) {
      blendPixel(buf, width, x, y, r, g, b, a);
    }
  }
}

function drawRoundedRect(buf, width, height, x0, y0, w, h, rad, r, g, b, a = 1) {
  const sx = Math.max(0, Math.floor(x0 - 2));
  const sy = Math.max(0, Math.floor(y0 - 2));
  const ex = Math.min(width, Math.ceil(x0 + w + 2));
  const ey = Math.min(height, Math.ceil(y0 + h + 2));
  for (let y = sy; y < ey; y++) {
    for (let x = sx; x < ex; x++) {
      const cx = Math.min(Math.max(x + 0.5, x0 + rad), x0 + w - rad);
      const cy = Math.min(Math.max(y + 0.5, y0 + rad), y0 + h - rad);
      const dist = Math.hypot(x + 0.5 - cx, y + 0.5 - cy) - rad;
      const cov = clamp(0.5 - dist);
      if (cov > 0) blendPixel(buf, width, x, y, r, g, b, a * cov);
    }
  }
}

function drawRing(buf, width, height, cx, cy, radius, thickness, r, g, b, a = 1, startDeg = 0, endDeg = 360) {
  const pad = thickness + 3;
  const sx = Math.max(0, Math.floor(cx - radius - pad));
  const sy = Math.max(0, Math.floor(cy - radius - pad));
  const ex = Math.min(width, Math.ceil(cx + radius + pad));
  const ey = Math.min(height, Math.ceil(cy + radius + pad));
  const half = thickness / 2;
  const full = (endDeg - startDeg) >= 359.9;

  for (let y = sy; y < ey; y++) {
    for (let x = sx; x < ex; x++) {
      const dx = x + 0.5 - cx;
      const dy = y + 0.5 - cy;
      const dist = Math.hypot(dx, dy);
      const ringDist = Math.abs(dist - radius) - half;
      if (ringDist > 1.2) continue;

      let cov = clamp(0.5 - ringDist);
      if (!full) {
        // Angle in degrees clockwise from 12 o'clock
        let deg = (Math.atan2(dy, dx) * 180) / Math.PI + 90;
        if (deg < 0) deg += 360;
        const arcSpan = endDeg - startDeg;
        let rel = deg - startDeg;
        if (rel < 0) rel += 360;
        if (rel > arcSpan) {
          // Soft round caps at start and end
          const sRad = ((startDeg - 90) * Math.PI) / 180;
          const eRad = ((endDeg - 90) * Math.PI) / 180;
          const dStart = Math.hypot(dx - Math.cos(sRad) * radius, dy - Math.sin(sRad) * radius) - half;
          const dEnd = Math.hypot(dx - Math.cos(eRad) * radius, dy - Math.sin(eRad) * radius) - half;
          cov = Math.max(clamp(0.5 - dStart), clamp(0.5 - dEnd));
        }
      }
      if (cov > 0) blendPixel(buf, width, x, y, r, g, b, a * cov);
    }
  }
}

function drawCircle(buf, width, height, cx, cy, radius, r, g, b, a = 1) {
  const sx = Math.max(0, Math.floor(cx - radius - 2));
  const sy = Math.max(0, Math.floor(cy - radius - 2));
  const ex = Math.min(width, Math.ceil(cx + radius + 2));
  const ey = Math.min(height, Math.ceil(cy + radius + 2));
  for (let y = sy; y < ey; y++) {
    for (let x = sx; x < ex; x++) {
      const dist = Math.hypot(x + 0.5 - cx, y + 0.5 - cy) - radius;
      const cov = clamp(0.5 - dist);
      if (cov > 0) blendPixel(buf, width, x, y, r, g, b, a * cov);
    }
  }
}

function drawCapsuleLine(buf, width, height, x1, y1, x2, y2, thickness, r, g, b, a = 1) {
  const half = thickness / 2;
  const minX = Math.max(0, Math.floor(Math.min(x1, x2) - half - 2));
  const maxX = Math.min(width, Math.ceil(Math.max(x1, x2) + half + 2));
  const minY = Math.max(0, Math.floor(Math.min(y1, y2) - half - 2));
  const maxY = Math.min(height, Math.ceil(Math.max(y1, y2) + half + 2));
  const vx = x2 - x1;
  const vy = y2 - y1;
  const vlen2 = vx * vx + vy * vy || 1;
  for (let y = minY; y < maxY; y++) {
    for (let x = minX; x < maxX; x++) {
      const px = x + 0.5 - x1;
      const py = y + 0.5 - y1;
      const t = clamp((px * vx + py * vy) / vlen2);
      const dist = Math.hypot(px - vx * t, py - vy * t) - half;
      const cov = clamp(0.5 - dist);
      if (cov > 0) blendPixel(buf, width, x, y, r, g, b, a * cov);
    }
  }
}

function generateIcon(size) {
  const rgba = Buffer.alloc(size * size * 4);
  const cx = size / 2;
  const cy = size / 2;

  // Opaque deep obsidian background with subtle radial glow
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const d = Math.hypot(x + 0.5 - cx, y + 0.5 - cy) / (size * 0.68);
      const glow = Math.pow(clamp(1 - d), 2.2);
      const r = Math.round(lerp(6, 15, glow));
      const g = Math.round(lerp(11, 28, glow));
      const b = Math.round(lerp(22, 54, glow));
      const idx = (y * size + x) * 4;
      rgba[idx] = r;
      rgba[idx + 1] = g;
      rgba[idx + 2] = b;
      rgba[idx + 3] = 255;
    }
  }

  // Soft outer sapphire blue halo
  drawRing(rgba, size, size, cx, cy, size * 0.31, size * 0.09, 59, 130, 246, 0.18, 0, 265);

  // Subtle dial backdrop circle
  drawCircle(rgba, size, size, cx, cy, size * 0.365, 13, 22, 42, 0.94);
  drawRing(rgba, size, size, cx, cy, size * 0.365, Math.max(1.5, size * 0.009), 96, 165, 250, 0.45);

  // Base track ring (safe maskable padding)
  drawRing(rgba, size, size, cx, cy, size * 0.305, size * 0.052, 23, 37, 68, 0.95);

  // Active Pomodoro cobalt-blue arc (0 -> 265 deg)
  drawRing(rgba, size, size, cx, cy, size * 0.305, size * 0.052, 37, 99, 235, 1, 0, 265);
  // Subtle bright azure tip highlight on arc
  drawRing(rgba, size, size, cx, cy, size * 0.305, size * 0.038, 56, 189, 248, 0.95, 215, 265);

  // Minimal clock tick marks at cardinal points
  const tickInner = size * 0.215;
  const tickOuter = size * 0.242;
  const tickW = Math.max(1.8, size * 0.014);
  for (let i = 0; i < 4; i++) {
    const rad = (i * Math.PI) / 2 - Math.PI / 2;
    drawCapsuleLine(
      rgba, size, size,
      cx + Math.cos(rad) * tickInner,
      cy + Math.sin(rad) * tickInner,
      cx + Math.cos(rad) * tickOuter,
      cy + Math.sin(rad) * tickOuter,
      tickW, 148, 163, 184, 0.55
    );
  }

  // Minimal clock hand pointing to ~10 o'clock (stealth focus timer aesthetic)
  drawCapsuleLine(rgba, size, size, cx, cy, cx, cy - size * 0.14, Math.max(2.5, size * 0.026), 241, 245, 249, 0.96);
  drawCapsuleLine(rgba, size, size, cx, cy, cx + size * 0.095, cy + size * 0.055, Math.max(2.2, size * 0.02), 56, 189, 248, 0.96);
  drawCircle(rgba, size, size, cx, cy, size * 0.032, 241, 245, 249, 1);
  drawCircle(rgba, size, size, cx, cy, size * 0.014, 59, 130, 246, 1);

  return encodePNG(size, size, rgba);
}

function generateScreenshot(width, height) {
  const rgba = Buffer.alloc(width * height * 4);
  const cx = width / 2;
  const isWide = width > height;
  const ringCy = isWide ? height * 0.48 : height * 0.44;
  const ringR = isWide ? Math.min(width, height) * 0.24 : width * 0.29;

  // Background gradient
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const d = Math.hypot(x + 0.5 - cx, y + 0.5 - ringCy) / (Math.max(width, height) * 0.6);
      const glow = Math.pow(clamp(1 - d), 2.4);
      const idx = (y * width + x) * 4;
      rgba[idx] = Math.round(lerp(6, 16, glow));
      rgba[idx + 1] = Math.round(lerp(11, 30, glow));
      rgba[idx + 2] = Math.round(lerp(22, 62, glow));
      rgba[idx + 3] = 255;
    }
  }

  // Top header bar
  fillRect(rgba, width, height, 0, 0, width, 56, 13, 22, 42, 0.78);
  fillRect(rgba, width, height, 0, 56, width, 1, 96, 165, 250, 0.22);
  drawCircle(rgba, width, height, 34, 28, 12, 59, 130, 246, 0.95);
  drawCircle(rgba, width, height, 34, 28, 5, 6, 11, 22, 1);
  drawRoundedRect(rgba, width, height, 56, 20, 68, 16, 8, 226, 232, 240, 0.85);
  drawRoundedRect(rgba, width, height, width - 92, 18, 68, 20, 10, 23, 37, 68, 0.9);

  // Mode segmented pill
  const pillW = isWide ? 360 : width - 80;
  const pillX = cx - pillW / 2;
  const pillY = isWide ? 84 : 92;
  drawRoundedRect(rgba, width, height, pillX, pillY, pillW, 44, 16, 13, 22, 42, 0.95);
  drawRoundedRect(rgba, width, height, pillX + 5, pillY + 5, pillW / 3 - 8, 34, 12, 59, 130, 246, 0.92);

  // Center timer card ring
  drawRing(rgba, width, height, cx, ringCy, ringR, isWide ? 18 : 16, 23, 37, 68, 0.95);
  drawRing(rgba, width, height, cx, ringCy, ringR, isWide ? 18 : 16, 59, 130, 246, 1, 0, 275);
  drawRing(rgba, width, height, cx, ringCy, ringR, isWide ? 28 : 24, 56, 189, 248, 0.16, 0, 275);

  // Simulated minimal time bars in center (25:00 visual motif)
  drawRoundedRect(rgba, width, height, cx - 54, ringCy - 18, 108, 28, 10, 241, 245, 249, 0.9);
  drawRoundedRect(rgba, width, height, cx - 32, ringCy + 24, 64, 10, 5, 148, 163, 184, 0.55);

  // Primary CTA button
  const btnY = ringCy + ringR + (isWide ? 44 : 58);
  drawRoundedRect(rgba, width, height, cx - 120, btnY, 240, 50, 18, 37, 99, 235, 1);

  // Secondary action buttons (2 symmetrical pills)
  const secY = btnY + 66;
  drawRoundedRect(rgba, width, height, cx - 120, secY, 114, 44, 14, 23, 37, 68, 0.95);
  drawRoundedRect(rgba, width, height, cx + 6, secY, 114, 44, 14, 23, 37, 68, 0.95);

  // Cycle progress dots
  const dotY = secY + 68;
  for (let i = 0; i < 4; i++) {
    const dx = cx - 30 + i * 20;
    drawCircle(rgba, width, height, dx, dotY, 4.5, i === 0 ? 59 : 51, i === 0 ? 130 : 65, i === 0 ? 246 : 85, 1);
  }

  return encodePNG(width, height, rgba);
}

const iconSvg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512" width="512" height="512">
  <defs>
    <linearGradient id="blueArc" x1="0%" y1="0%" x2="100%" y2="100%">
      <stop offset="0%" stop-color="#38bdf8"/>
      <stop offset="100%" stop-color="#2563eb"/>
    </linearGradient>
  </defs>
  <rect width="512" height="512" fill="#060b16"/>
  <circle cx="256" cy="256" r="186" fill="#0d162a" stroke="#60a5fa" stroke-width="4" stroke-opacity="0.45"/>
  <circle cx="256" cy="256" r="156" fill="none" stroke="#172544" stroke-width="26"/>
  <circle cx="256" cy="256" r="156" fill="none" stroke="url(#blueArc)" stroke-width="26" stroke-linecap="round"
    stroke-dasharray="722 981" transform="rotate(-90 256 256)"/>
  <line x1="256" y1="134" x2="256" y2="148" stroke="#94a3b8" stroke-width="7" stroke-linecap="round" opacity="0.55"/>
  <line x1="256" y1="364" x2="256" y2="378" stroke="#94a3b8" stroke-width="7" stroke-linecap="round" opacity="0.55"/>
  <line x1="134" y1="256" x2="148" y2="256" stroke="#94a3b8" stroke-width="7" stroke-linecap="round" opacity="0.55"/>
  <line x1="364" y1="256" x2="378" y2="256" stroke="#94a3b8" stroke-width="7" stroke-linecap="round" opacity="0.55"/>
  <line x1="256" y1="256" x2="256" y2="184" stroke="#f1f5f9" stroke-width="13" stroke-linecap="round"/>
  <line x1="256" y1="256" x2="305" y2="284" stroke="#38bdf8" stroke-width="10" stroke-linecap="round"/>
  <circle cx="256" cy="256" r="16" fill="#f1f5f9"/>
  <circle cx="256" cy="256" r="7" fill="#3b82f6"/>
</svg>
`;

fs.writeFileSync(path.join(ICONS_DIR, 'icon.svg'), iconSvg, 'utf8');

const icon180 = generateIcon(180);
const icon192 = generateIcon(192);
const icon512 = generateIcon(512);
fs.writeFileSync(path.join(ICONS_DIR, 'icon-180.png'), icon180);
fs.writeFileSync(path.join(ICONS_DIR, 'icon-192.png'), icon192);
fs.writeFileSync(path.join(ICONS_DIR, 'icon-512.png'), icon512);

const narrow = generateScreenshot(540, 720);
const wide = generateScreenshot(1280, 720);
fs.writeFileSync(path.join(SHOTS_DIR, 'narrow.png'), narrow);
fs.writeFileSync(path.join(SHOTS_DIR, 'wide.png'), wide);

// Inject base64 apple-touch-icon into public/index.html if present
if (fs.existsSync(INDEX_HTML)) {
  const b64 = icon180.toString('base64');
  let html = fs.readFileSync(INDEX_HTML, 'utf8');
  const tag = `<link rel="apple-touch-icon" sizes="180x180" href="data:image/png;base64,${b64}">`;
  const re = /<link\s+rel="apple-touch-icon"[^>]*>/i;
  if (re.test(html)) {
    html = html.replace(re, tag);
    fs.writeFileSync(INDEX_HTML, html, 'utf8');
    console.log('Updated inline base64 apple-touch-icon in public/index.html');
  }
}

console.log(`Generated assets successfully:
  icon.svg (${Buffer.byteLength(iconSvg)} B)
  icon-180.png (${icon180.length} B)
  icon-192.png (${icon192.length} B)
  icon-512.png (${icon512.length} B)
  narrow.png (${narrow.length} B)
  wide.png (${wide.length} B)`);
