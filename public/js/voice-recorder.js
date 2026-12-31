/**
 * Zero-dependency Voice Message Recorder for Flux PWA.
 * Prioritizes `audio/mp4` (AAC/M4A) so recordings play natively across iOS Safari,
 * Android Chrome, Windows Chrome/Edge, and macOS Safari, falling back cleanly to Opus/WebM or OGG.
 * Renders a live amplitude waveform via Web Audio AnalyserNode while recording.
 */

const MAX_RECORDING_MS = 5 * 60 * 1000; // 5 minutes safety cap

function pickBestAudioMime() {
  if (typeof MediaRecorder === 'undefined' || typeof MediaRecorder.isTypeSupported !== 'function') {
    return { mimeType: '', ext: 'm4a' };
  }
  const candidates = [
    { mimeType: 'audio/mp4;codecs=mp4a.40.2', ext: 'm4a' },
    { mimeType: 'audio/mp4', ext: 'm4a' },
    { mimeType: 'audio/webm;codecs=opus', ext: 'webm' },
    { mimeType: 'audio/webm', ext: 'webm' },
    { mimeType: 'audio/ogg;codecs=opus', ext: 'ogg' }
  ];
  for (const c of candidates) {
    try {
      if (MediaRecorder.isTypeSupported(c.mimeType)) return c;
    } catch {
      // ignore
    }
  }
  return { mimeType: '', ext: 'webm' };
}

export function formatDuration(seconds) {
  const s = Math.max(0, Math.floor(Number(seconds || 0)));
  const mins = Math.floor(s / 60);
  const secs = s % 60;
  return `${mins}:${String(secs).padStart(2, '0')}`;
}

export function createVoiceRecorder({ canvasEl, onTick, onMaxReached, onError }) {
  let mediaStream = null;
  let recorder = null;
  let audioCtx = null;
  let analyser = null;
  let chunks = [];
  let startedAt = 0;
  let tickTimer = null;
  let rafId = null;
  let recording = false;
  let chosenFormat = { mimeType: '', ext: 'm4a' };
  let waveHistory = new Array(28).fill(0.12);

  function cleanupAudioGraph() {
    if (rafId) {
      cancelAnimationFrame(rafId);
      rafId = null;
    }
    if (tickTimer) {
      clearInterval(tickTimer);
      tickTimer = null;
    }
    if (audioCtx) {
      audioCtx.close().catch(() => {});
      audioCtx = null;
    }
    analyser = null;
    if (mediaStream) {
      mediaStream.getTracks().forEach((t) => {
        try { t.stop(); } catch { /* ignore */ }
      });
      mediaStream = null;
    }
  }

  function drawLiveWaveform() {
    if (!recording || !canvasEl || !analyser) return;
    const data = new Uint8Array(analyser.frequencyBinCount);
    analyser.getByteTimeDomainData(data);
    let peak = 0;
    for (let i = 0; i < data.length; i++) {
      const v = Math.abs(data[i] - 128) / 128;
      if (v > peak) peak = v;
    }
    const level = Math.min(1, Math.max(0.12, peak * 2.6));
    waveHistory.shift();
    waveHistory.push(level);

    const ctx = canvasEl.getContext('2d');
    const w = canvasEl.width;
    const h = canvasEl.height;
    ctx.clearRect(0, 0, w, h);

    const count = waveHistory.length;
    const gap = 3;
    const barW = Math.max(2, Math.floor((w - gap * (count - 1)) / count));
    const accent = getComputedStyle(document.documentElement).getPropertyValue('--accent-light').trim() || '#60a5fa';
    ctx.fillStyle = accent;

    for (let i = 0; i < count; i++) {
      const barH = Math.max(4, Math.round(waveHistory[i] * (h - 4)));
      const x = i * (barW + gap);
      const y = Math.round((h - barH) / 2);
      ctx.beginPath();
      ctx.roundRect ? ctx.roundRect(x, y, barW, barH, 2) : ctx.rect(x, y, barW, barH);
      ctx.fill();
    }

    rafId = requestAnimationFrame(drawLiveWaveform);
  }

  async function start() {
    if (recording) return true;
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia || typeof MediaRecorder === 'undefined') {
      onError?.('Registrazione vocale non supportata su questo browser o contesto non HTTPS.');
      return false;
    }

    try {
      mediaStream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
        video: false
      });
    } catch (err) {
      if (err?.name === 'NotAllowedError' || err?.name === 'PermissionDeniedError') {
        onError?.('Permesso microfono negato. Consenti il microfono dalle impostazioni del browser e riprova.');
      } else if (err?.name === 'NotFoundError' || err?.name === 'DevicesNotFoundError') {
        onError?.('Nessun microfono rilevato su questo dispositivo.');
      } else {
        onError?.(err?.message || 'Impossibile accedere al microfono.');
      }
      return false;
    }

    chosenFormat = pickBestAudioMime();
    chunks = [];
    waveHistory = new Array(28).fill(0.12);

    try {
      const opts = chosenFormat.mimeType ? { mimeType: chosenFormat.mimeType, audioBitsPerSecond: 64000 } : {};
      recorder = new MediaRecorder(mediaStream, opts);
    } catch {
      recorder = new MediaRecorder(mediaStream);
    }

    recorder.ondataavailable = (e) => {
      if (e.data && e.data.size > 0) chunks.push(e.data);
    };

    try {
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      if (AudioCtx) {
        audioCtx = new AudioCtx();
        const src = audioCtx.createMediaStreamSource(mediaStream);
        analyser = audioCtx.createAnalyser();
        analyser.fftSize = 256;
        src.connect(analyser);
      }
    } catch {
      // Live visual waveform is optional; recording still works without AnalyserNode
    }

    startedAt = Date.now();
    recording = true;
    recorder.start(250);
    onTick?.(0);

    tickTimer = setInterval(() => {
      if (!recording) return;
      const elapsedMs = Date.now() - startedAt;
      onTick?.(Math.floor(elapsedMs / 1000));
      if (elapsedMs >= MAX_RECORDING_MS) {
        onMaxReached?.();
      }
    }, 250);

    if (canvasEl && analyser) {
      rafId = requestAnimationFrame(drawLiveWaveform);
    }
    return true;
  }

  function cancel() {
    if (!recording && !mediaStream) return;
    recording = false;
    if (recorder && recorder.state !== 'inactive') {
      recorder.onstop = null;
      try { recorder.stop(); } catch { /* ignore */ }
    }
    recorder = null;
    chunks = [];
    cleanupAudioGraph();
  }

  function stopAndBuildFile() {
    return new Promise((resolve) => {
      if (!recording || !recorder) {
        cleanupAudioGraph();
        resolve(null);
        return;
      }
      recording = false;
      const elapsedSec = Math.max(1, Math.round((Date.now() - startedAt) / 1000));
      const actualMime = (recorder.mimeType || chosenFormat.mimeType || 'audio/webm').split(';')[0].trim();
      const ext = actualMime.includes('mp4') || actualMime.includes('m4a') || actualMime.includes('aac')
        ? 'm4a'
        : (actualMime.includes('ogg') ? 'ogg' : 'webm');

      const finish = () => {
        const blob = new Blob(chunks, { type: actualMime });
        chunks = [];
        recorder = null;
        cleanupAudioGraph();
        if (blob.size < 256) {
          resolve(null);
          return;
        }
        const mins = String(Math.floor(elapsedSec / 60)).padStart(2, '0');
        const secs = String(elapsedSec % 60).padStart(2, '0');
        const fileName = `vocale-${mins}m${secs}s.${ext}`;
        const file = new File([blob], fileName, { type: actualMime });
        resolve({ file, durationSec: elapsedSec });
      };

      if (recorder.state === 'inactive') {
        finish();
        return;
      }
      recorder.onstop = finish;
      try {
        recorder.stop();
      } catch {
        finish();
      }
    });
  }

  return {
    start,
    cancel,
    stopAndBuildFile,
    isRecording: () => recording
  };
}
