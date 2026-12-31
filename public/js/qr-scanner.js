/**
 * Client-side QR Code scanner for Flux invite codes.
 * - Tier 1: Native BarcodeDetector API (Chrome / Edge / Android — hardware accelerated)
 * - Tier 2: Lazy-loaded local vendored jsQR (Apache-2.0) for iOS Safari / Firefox / desktop
 * Supports both live rear-camera video streams and decoding QR screenshots from files.
 */

const INVITE_CODE_REGEX = /FLUX-[A-Z0-9]{4}-[A-Z0-9]{4}-[A-Z0-9]{4}/i;

let jsQrPromise = null;

/**
 * Extracts a canonical Flux invite code (`FLUX-XXXX-XXXX-XXXX`) from either
 * a raw invite code or a Flux invite URL/fragment (`#c=FLUX-...`).
 */
export function extractInviteCode(rawText) {
  if (!rawText || typeof rawText !== 'string') return null;
  const match = rawText.trim().match(INVITE_CODE_REGEX);
  return match ? match[0].toUpperCase() : null;
}

/**
 * Builds the scannable QR payload for a Flux invite code.
 * Uses a URL fragment (`#c=...`) so:
 * - Scanning inside Flux extracts the code immediately and opens the chat.
 * - Scanning with a phone's native camera opens Flux (still behind the Pomodoro cover),
 *   stores the code silently in sessionStorage, strips the URL hash, and redeems after unlock.
 */
export function buildInviteQrPayload(code) {
  const clean = String(code || '').trim().toUpperCase();
  try {
    const base = `${window.location.origin}${window.location.pathname}`;
    return `${base}#c=${encodeURIComponent(clean)}`;
  } catch {
    return clean;
  }
}

function loadJsQrFallback() {
  if (typeof window !== 'undefined' && typeof window.jsQR === 'function') {
    return Promise.resolve(window.jsQR);
  }
  if (!jsQrPromise) {
    jsQrPromise = new Promise((resolve, reject) => {
      const script = document.createElement('script');
      script.src = './js/vendor/jsqr.js';
      script.async = true;
      script.onload = () => {
        if (typeof window.jsQR === 'function') {
          resolve(window.jsQR);
        } else {
          reject(new Error('Modulo decodifica QR non inizializzato.'));
        }
      };
      script.onerror = () => {
        jsQrPromise = null;
        reject(new Error('Impossibile caricare il lettore QR offline.'));
      };
      document.head.appendChild(script);
    });
  }
  return jsQrPromise;
}

async function createNativeDetector() {
  if (typeof window === 'undefined' || !('BarcodeDetector' in window)) return null;
  try {
    if (typeof window.BarcodeDetector.getSupportedFormats === 'function') {
      const formats = await window.BarcodeDetector.getSupportedFormats();
      if (!formats.includes('qr_code')) return null;
    }
    return new window.BarcodeDetector({ formats: ['qr_code'] });
  } catch {
    return null;
  }
}

/**
 * Decodes a QR Code from an uploaded image File / Blob (screenshot or photo from gallery).
 * @param {File|Blob} file
 * @returns {Promise<string|null>} raw QR string or null if none found
 */
export async function decodeQrFromImageFile(file) {
  const bitmap = await createImageBitmap(file);
  try {
    // 1. Try native BarcodeDetector first if available
    const detector = await createNativeDetector();
    if (detector) {
      try {
        const codes = await detector.detect(bitmap);
        if (codes && codes.length > 0 && codes[0].rawValue) {
          return codes[0].rawValue;
        }
      } catch {
        // Fall through to jsQR
      }
    }

    // 2. Fallback to vendored jsQR on a downscaled canvas (max 1200px)
    const jsQR = await loadJsQrFallback();
    const maxDim = 1200;
    const scale = Math.min(1, maxDim / Math.max(bitmap.width, bitmap.height));
    const w = Math.max(1, Math.round(bitmap.width * scale));
    const h = Math.max(1, Math.round(bitmap.height * scale));

    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    ctx.drawImage(bitmap, 0, 0, w, h);
    const imgData = ctx.getImageData(0, 0, w, h);
    const decoded = jsQR(imgData.data, w, h, { inversionAttempts: 'attemptBoth' });
    return decoded ? decoded.data : null;
  } finally {
    bitmap.close();
  }
}

/**
 * Controller for live rear-camera QR code scanning inside a <video> element.
 */
export function createQrCameraScanner({ videoEl, onCode, onStatus, onError }) {
  let stream = null;
  let running = false;
  let rafId = null;
  let nativeDetector = null;
  let jsQrFn = null;
  let scanCanvas = null;
  let scanCtx = null;
  let lastScanTs = 0;

  function stop() {
    running = false;
    if (rafId) {
      cancelAnimationFrame(rafId);
      rafId = null;
    }
    if (stream) {
      stream.getTracks().forEach((track) => {
        try { track.stop(); } catch { /* ignore */ }
      });
      stream = null;
    }
    if (videoEl) {
      try {
        videoEl.pause();
        videoEl.srcObject = null;
      } catch { /* ignore */ }
    }
  }

  async function scanLoop(ts) {
    if (!running) return;
    // Throttle decoding to ~8 FPS to keep battery/CPU cool on mobile
    if (ts - lastScanTs >= 125 && videoEl.readyState >= videoEl.HAVE_CURRENT_DATA && videoEl.videoWidth > 0) {
      lastScanTs = ts;
      try {
        let rawValue = null;
        if (nativeDetector) {
          const codes = await nativeDetector.detect(videoEl);
          if (codes && codes.length > 0 && codes[0].rawValue) {
            rawValue = codes[0].rawValue;
          }
        } else if (jsQrFn) {
          const vw = videoEl.videoWidth;
          const vh = videoEl.videoHeight;
          const scale = Math.min(1, 720 / Math.max(vw, vh));
          const w = Math.max(1, Math.round(vw * scale));
          const h = Math.max(1, Math.round(vh * scale));
          if (!scanCanvas) {
            scanCanvas = document.createElement('canvas');
            scanCtx = scanCanvas.getContext('2d', { willReadFrequently: true });
          }
          if (scanCanvas.width !== w || scanCanvas.height !== h) {
            scanCanvas.width = w;
            scanCanvas.height = h;
          }
          scanCtx.drawImage(videoEl, 0, 0, w, h);
          const imgData = scanCtx.getImageData(0, 0, w, h);
          const res = jsQrFn(imgData.data, w, h, { inversionAttempts: 'dontInvert' });
          if (res && res.data) rawValue = res.data;
        }

        if (rawValue) {
          const code = extractInviteCode(rawValue);
          if (code) {
            stop();
            onCode(code);
            return;
          }
          onStatus?.('QR rilevato, ma non è un codice invito Flux.');
        }
      } catch {
        // Ignore single-frame decode errors and continue scanning
      }
    }
    if (running) {
      rafId = requestAnimationFrame(scanLoop);
    }
  }

  async function start() {
    stop();
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      onError?.('Fotocamera non disponibile su questo browser o contesto non HTTPS. Usa "Carica immagine QR".');
      return false;
    }

    onStatus?.('Avvio fotocamera...');
    try {
      nativeDetector = await createNativeDetector();
      if (!nativeDetector) {
        jsQrFn = await loadJsQrFallback();
      }

      try {
        stream = await navigator.mediaDevices.getUserMedia({
          video: { facingMode: { ideal: 'environment' }, width: { ideal: 1280 }, height: { ideal: 720 } },
          audio: false
        });
      } catch {
        // Fallback to any available camera (e.g. desktop webcam)
        stream = await navigator.mediaDevices.getUserMedia({ video: true, audio: false });
      }

      videoEl.srcObject = stream;
      videoEl.setAttribute('playsinline', 'true');
      await videoEl.play();

      running = true;
      lastScanTs = 0;
      onStatus?.('Inquadra il QR Code di invito Flux');
      rafId = requestAnimationFrame(scanLoop);
      return true;
    } catch (err) {
      stop();
      if (err?.name === 'NotAllowedError' || err?.name === 'PermissionDeniedError') {
        onError?.('Permesso fotocamera negato. Consentilo nelle impostazioni del browser oppure carica uno screenshot del QR.');
      } else if (err?.name === 'NotFoundError' || err?.name === 'DevicesNotFoundError') {
        onError?.('Nessuna fotocamera rilevata su questo dispositivo. Usa "Carica immagine QR".');
      } else {
        onError?.(err?.message || 'Impossibile avviare la fotocamera.');
      }
      return false;
    }
  }

  return {
    start,
    stop,
    isRunning: () => running
  };
}
