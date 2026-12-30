/**
 * Interactive Touch & Mouse Avatar Cropper (Swipe Pan, Pinch-to-Zoom, Wheel Zoom, Rotate 90°).
 * Zero external dependencies; exports a sharp 256x256 JPEG data URL (~15-30 KB).
 */

const STAGE_SIZE = 280;
const CROP_RADIUS = 120;
const MIN_ZOOM = 1;
const MAX_ZOOM = 3.5;

function clamp(v, min, max) {
  return v < min ? min : (v > max ? max : v);
}

export function createAvatarEditor({ onSave }) {
  const modal = document.getElementById('modal-avatar-cropper');
  const canvas = document.getElementById('avatar-crop-canvas');
  const zoomSlider = document.getElementById('avatar-zoom-slider');
  const zoomOutBtn = document.getElementById('avatar-zoom-out-btn');
  const zoomInBtn = document.getElementById('avatar-zoom-in-btn');
  const rotateBtn = document.getElementById('avatar-rotate-btn');
  const resetBtn = document.getElementById('avatar-reset-btn');
  const saveBtn = document.getElementById('avatar-save-btn');
  const errorEl = document.getElementById('avatar-crop-error');

  if (!modal || !canvas) {
    return { openWithFile: () => {} };
  }

  const ctx = canvas.getContext('2d');
  let img = null;
  let objectUrl = null;
  let zoom = 1;
  let rotation = 0; // degrees: 0, 90, 180, 270
  let offsetX = 0;
  let offsetY = 0;
  let isInteracting = false;

  // Multi-pointer tracking for swipe pan & 2-finger pinch-to-zoom
  const pointers = new Map();
  let lastSingle = null;
  let lastPinchDist = null;
  let lastPinchMid = null;

  function setupCanvasResolution() {
    const dpr = Math.min(window.devicePixelRatio || 1, 2.5);
    canvas.width = Math.round(STAGE_SIZE * dpr);
    canvas.height = Math.round(STAGE_SIZE * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  }

  function getEffectiveDims() {
    if (!img) return { effW: 1, effH: 1 };
    const swapped = (rotation % 180) !== 0;
    return {
      effW: swapped ? img.naturalHeight : img.naturalWidth,
      effH: swapped ? img.naturalWidth : img.naturalHeight
    };
  }

  function getBaseScale() {
    const { effW, effH } = getEffectiveDims();
    return (CROP_RADIUS * 2) / Math.min(effW, effH);
  }

  function clampOffsets() {
    if (!img) return;
    const { effW, effH } = getEffectiveDims();
    const scale = getBaseScale() * zoom;
    const maxX = Math.max(0, (effW * scale) / 2 - CROP_RADIUS);
    const maxY = Math.max(0, (effH * scale) / 2 - CROP_RADIUS);
    offsetX = clamp(offsetX, -maxX, maxX);
    offsetY = clamp(offsetY, -maxY, maxY);
  }

  function draw() {
    setupCanvasResolution();
    ctx.clearRect(0, 0, STAGE_SIZE, STAGE_SIZE);
    ctx.fillStyle = '#070d1a';
    ctx.fillRect(0, 0, STAGE_SIZE, STAGE_SIZE);

    if (!img) return;

    const scale = getBaseScale() * zoom;
    const cx = STAGE_SIZE / 2;
    const cy = STAGE_SIZE / 2;

    // 1. Draw full transformed image
    ctx.save();
    ctx.translate(cx + offsetX, cy + offsetY);
    ctx.rotate((rotation * Math.PI) / 180);
    ctx.scale(scale, scale);
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(img, -img.naturalWidth / 2, -img.naturalHeight / 2);
    ctx.restore();

    // 2. Dim outside the circular crop mask using even-odd fill
    ctx.save();
    ctx.beginPath();
    ctx.rect(0, 0, STAGE_SIZE, STAGE_SIZE);
    ctx.arc(cx, cy, CROP_RADIUS, 0, Math.PI * 2, true);
    ctx.fillStyle = 'rgba(4, 9, 20, 0.64)';
    ctx.fill('evenodd');

    // 3. Subtle rule-of-thirds grid while swiping/pinching
    if (isInteracting) {
      ctx.save();
      ctx.beginPath();
      ctx.arc(cx, cy, CROP_RADIUS, 0, Math.PI * 2);
      ctx.clip();
      ctx.strokeStyle = 'rgba(255, 255, 255, 0.24)';
      ctx.lineWidth = 1;
      const step = (CROP_RADIUS * 2) / 3;
      const left = cx - CROP_RADIUS;
      const top = cy - CROP_RADIUS;
      for (let i = 1; i <= 2; i++) {
        ctx.beginPath();
        ctx.moveTo(left + step * i, top);
        ctx.lineTo(left + step * i, top + CROP_RADIUS * 2);
        ctx.stroke();

        ctx.beginPath();
        ctx.moveTo(left, top + step * i);
        ctx.lineTo(left + CROP_RADIUS * 2, top + step * i);
        ctx.stroke();
      }
      ctx.restore();
    }

    // 4. Crisp mirrored circular ring border
    ctx.beginPath();
    ctx.arc(cx, cy, CROP_RADIUS, 0, Math.PI * 2);
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.82)';
    ctx.lineWidth = 2;
    ctx.stroke();
    ctx.restore();
  }

  function setZoom(nextZoom) {
    zoom = clamp(nextZoom, MIN_ZOOM, MAX_ZOOM);
    if (zoomSlider) zoomSlider.value = String(zoom.toFixed(2));
    clampOffsets();
    draw();
  }

  function resetView() {
    zoom = 1;
    rotation = 0;
    offsetX = 0;
    offsetY = 0;
    if (zoomSlider) zoomSlider.value = '1';
    clampOffsets();
    draw();
  }

  function getPointInStage(e) {
    const rect = canvas.getBoundingClientRect();
    const scaleX = STAGE_SIZE / (rect.width || STAGE_SIZE);
    const scaleY = STAGE_SIZE / (rect.height || STAGE_SIZE);
    return {
      x: (e.clientX - rect.left) * scaleX,
      y: (e.clientY - rect.top) * scaleY
    };
  }

  function getPinchMetrics() {
    const pts = Array.from(pointers.values());
    const dx = pts[1].x - pts[0].x;
    const dy = pts[1].y - pts[0].y;
    return {
      dist: Math.hypot(dx, dy) || 1,
      midX: (pts[0].x + pts[1].x) / 2,
      midY: (pts[0].y + pts[1].y) / 2
    };
  }

  canvas.addEventListener('pointerdown', (e) => {
    if (!img) return;
    e.preventDefault();
    canvas.setPointerCapture(e.pointerId);
    const pt = getPointInStage(e);
    pointers.set(e.pointerId, pt);
    isInteracting = true;

    if (pointers.size === 1) {
      lastSingle = pt;
      lastPinchDist = null;
      lastPinchMid = null;
    } else if (pointers.size === 2) {
      const m = getPinchMetrics();
      lastPinchDist = m.dist;
      lastPinchMid = { x: m.midX, y: m.midY };
      lastSingle = null;
    }
    draw();
  });

  canvas.addEventListener('pointermove', (e) => {
    if (!img || !pointers.has(e.pointerId)) return;
    e.preventDefault();
    const pt = getPointInStage(e);
    pointers.set(e.pointerId, pt);

    if (pointers.size === 1 && lastSingle) {
      offsetX += pt.x - lastSingle.x;
      offsetY += pt.y - lastSingle.y;
      lastSingle = pt;
      clampOffsets();
      draw();
    } else if (pointers.size === 2 && lastPinchDist && lastPinchMid) {
      const m = getPinchMetrics();
      const factor = m.dist / lastPinchDist;
      offsetX += m.midX - lastPinchMid.x;
      offsetY += m.midY - lastPinchMid.y;
      lastPinchDist = m.dist;
      lastPinchMid = { x: m.midX, y: m.midY };
      setZoom(zoom * factor);
    }
  });

  function handlePointerEnd(e) {
    if (!pointers.has(e.pointerId)) return;
    pointers.delete(e.pointerId);
    if (pointers.size === 1) {
      lastSingle = Array.from(pointers.values())[0];
      lastPinchDist = null;
      lastPinchMid = null;
    } else {
      lastSingle = null;
      lastPinchDist = null;
      lastPinchMid = null;
      isInteracting = false;
    }
    draw();
  }

  canvas.addEventListener('pointerup', handlePointerEnd);
  canvas.addEventListener('pointercancel', handlePointerEnd);

  canvas.addEventListener('wheel', (e) => {
    if (!img) return;
    e.preventDefault();
    const delta = e.deltaY > 0 ? -0.14 : 0.14;
    setZoom(zoom + delta);
  }, { passive: false });

  zoomSlider?.addEventListener('input', (e) => {
    setZoom(Number(e.target.value));
  });

  zoomOutBtn?.addEventListener('click', () => setZoom(zoom - 0.25));
  zoomInBtn?.addEventListener('click', () => setZoom(zoom + 0.25));

  rotateBtn?.addEventListener('click', () => {
    if (!img) return;
    rotation = (rotation + 90) % 360;
    clampOffsets();
    draw();
  });

  resetBtn?.addEventListener('click', resetView);

  function exportCroppedDataUrl(outputSize = 256) {
    const out = document.createElement('canvas');
    out.width = outputSize;
    out.height = outputSize;
    const octx = out.getContext('2d');
    octx.fillStyle = '#0b1222';
    octx.fillRect(0, 0, outputSize, outputSize);

    const ratio = outputSize / (CROP_RADIUS * 2);
    const scale = getBaseScale() * zoom * ratio;
    const half = outputSize / 2;

    octx.save();
    octx.translate(half + offsetX * ratio, half + offsetY * ratio);
    octx.rotate((rotation * Math.PI) / 180);
    octx.scale(scale, scale);
    octx.imageSmoothingEnabled = true;
    octx.imageSmoothingQuality = 'high';
    octx.drawImage(img, -img.naturalWidth / 2, -img.naturalHeight / 2);
    octx.restore();

    let dataUrl = out.toDataURL('image/jpeg', 0.85);
    if (dataUrl.length > 130000) {
      dataUrl = out.toDataURL('image/jpeg', 0.72);
    }
    return dataUrl;
  }

  function cleanupObjectUrl() {
    if (objectUrl) {
      URL.revokeObjectURL(objectUrl);
      objectUrl = null;
    }
  }

  saveBtn?.addEventListener('click', async () => {
    if (!img) return;
    errorEl.hidden = true;
    saveBtn.disabled = true;
    saveBtn.textContent = 'Salvataggio...';
    try {
      const dataUrl = exportCroppedDataUrl(256);
      await onSave(dataUrl);
      cleanupObjectUrl();
      img = null;
      modal.hidden = true;
    } catch (err) {
      errorEl.textContent = err?.message || 'Impossibile salvare la foto profilo.';
      errorEl.hidden = false;
    } finally {
      saveBtn.disabled = false;
      saveBtn.textContent = 'Salva foto profilo';
    }
  });

  function openWithFile(file) {
    if (!file || !file.type.startsWith('image/')) {
      throw new Error('Seleziona un file immagine valido (JPG, PNG o WebP).');
    }
    errorEl.hidden = true;
    cleanupObjectUrl();
    objectUrl = URL.createObjectURL(file);

    const nextImg = new Image();
    nextImg.onload = () => {
      img = nextImg;
      modal.hidden = false;
      resetView();
    };
    nextImg.onerror = () => {
      cleanupObjectUrl();
      errorEl.textContent = 'Impossibile leggere questa immagine.';
      errorEl.hidden = false;
    };
    nextImg.src = objectUrl;
  }

  return { openWithFile };
}
