// Web Audio API & Custom Audio Alarm Sound Controller
// Plays user-configured custom sound when set, or falls back to the built-in looping alarm tone.

let audioCtx = null;
let alarmIntervalId = null;
let customAudioEl = null;
let customAudioObjectUrl = null;
let cachedCustomBlob = null;
let customBlobLoaded = false;
let customBlobLoadPromise = null;
let isPlaying = false;
let isMuted = false;
let masterGainNode = null;

const SOUND_IDB_NAME = 'habiz_alarm_sound_db';
const SOUND_IDB_STORE = 'custom_sound';
const SOUND_IDB_KEY = 'active';

function loadStoredCustomBlobFromIdb() {
  if (typeof indexedDB === 'undefined') {
    customBlobLoaded = true;
    cachedCustomBlob = null;
    return Promise.resolve(null);
  }
  return new Promise((resolve) => {
    try {
      const req = indexedDB.open(SOUND_IDB_NAME, 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(SOUND_IDB_STORE)) {
          db.createObjectStore(SOUND_IDB_STORE);
        }
      };
      req.onsuccess = () => {
        const db = req.result;
        try {
          const tx = db.transaction(SOUND_IDB_STORE, 'readonly');
          const getReq = tx.objectStore(SOUND_IDB_STORE).get(SOUND_IDB_KEY);
          getReq.onsuccess = () => {
            const record = getReq.result;
            cachedCustomBlob = record?.blob || null;
            customBlobLoaded = true;
            try { db.close(); } catch {}
            resolve(cachedCustomBlob);
          };
          getReq.onerror = () => {
            customBlobLoaded = true;
            cachedCustomBlob = null;
            try { db.close(); } catch {}
            resolve(null);
          };
        } catch {
          customBlobLoaded = true;
          cachedCustomBlob = null;
          try { db.close(); } catch {}
          resolve(null);
        }
      };
      req.onerror = () => {
        customBlobLoaded = true;
        cachedCustomBlob = null;
        resolve(null);
      };
    } catch {
      customBlobLoaded = true;
      cachedCustomBlob = null;
      resolve(null);
    }
  });
}

export function refreshCustomAlarmSoundCache() {
  customBlobLoaded = false;
  customBlobLoadPromise = loadStoredCustomBlobFromIdb();
  return customBlobLoadPromise;
}

if (typeof window !== 'undefined') {
  window.addEventListener('habiz-custom-alarm-sound-changed', () => {
    refreshCustomAlarmSoundCache();
  });
}

export function getAudioContext() {
  if (!audioCtx) {
    const AudioContextClass = window.AudioContext || window.webkitAudioContext;
    if (AudioContextClass) {
      audioCtx = new AudioContextClass();
    }
  }
  if (audioCtx && audioCtx.state === 'suspended') {
    audioCtx.resume().catch(() => {});
  }
  return audioCtx;
}

export function isAudioContextSuspended() {
  return Boolean(audioCtx && audioCtx.state === 'suspended');
}

export function resumeAudioContext() {
  if (customAudioEl && customAudioEl.paused && isPlaying && !isMuted) {
    customAudioEl.play().catch(() => {});
  }
  if (audioCtx && audioCtx.state === 'suspended') {
    return audioCtx.resume().catch(() => {});
  }
  return Promise.resolve();
}

// Automatically wake up AudioContext on first user interaction anywhere
if (typeof window !== 'undefined') {
  const handleUserGesture = () => {
    if (customAudioEl && customAudioEl.paused && isPlaying && !isMuted) {
      customAudioEl.play().catch(() => {});
    }
    if (audioCtx && audioCtx.state === 'suspended') {
      audioCtx.resume().catch(() => {});
    }
  };
  ['click', 'touchstart', 'keydown', 'pointerdown'].forEach((evt) => {
    window.addEventListener(evt, handleUserGesture, { capture: true, passive: true });
  });
}

// Plays a single synthetic chime burst (dual-tone)
function playToneBurst(ctx, freq, startTime, duration = 0.15, gainLevel = 0.3) {
  if (isMuted) return;

  try {
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();

    osc.type = 'triangle';
    osc.frequency.setValueAtTime(freq, startTime);

    // Smooth envelope: fast ramp-up (5ms), exponential decay
    gain.gain.setValueAtTime(0.001, startTime);
    gain.gain.exponentialRampToValueAtTime(gainLevel, startTime + 0.02);
    gain.gain.exponentialRampToValueAtTime(0.001, startTime + duration);

    osc.connect(gain);
    if (masterGainNode) {
      gain.connect(masterGainNode);
    } else {
      gain.connect(ctx.destination);
    }

    osc.start(startTime);
    osc.stop(startTime + duration + 0.05);
  } catch (err) {
    console.warn('[AlarmSound] playToneBurst error:', err);
  }
}

// Single sequence: 4-pulse pattern (A5, D6, A5, E6)
function playAlarmCycle() {
  const ctx = getAudioContext();
  if (!ctx || isMuted) return;

  const now = ctx.currentTime;
  // Double-pulse 1
  playToneBurst(ctx, 880, now + 0.0, 0.12, 0.35);
  playToneBurst(ctx, 1174.66, now + 0.16, 0.18, 0.4);

  // Double-pulse 2
  playToneBurst(ctx, 880, now + 0.45, 0.12, 0.35);
  playToneBurst(ctx, 1318.51, now + 0.62, 0.22, 0.45);
}

/**
 * Start continuous looping alarm sound
 */
function startDefaultSynthesizedLoop() {
  if (!isPlaying || customAudioEl) return;

  const ctx = getAudioContext();
  if (!ctx) return;

  if (ctx.state === 'suspended') {
    ctx.resume().catch(() => {});
  }

  if (!masterGainNode) {
    masterGainNode = ctx.createGain();
    masterGainNode.gain.setValueAtTime(isMuted ? 0 : 0.8, ctx.currentTime);
    masterGainNode.connect(ctx.destination);
  } else {
    try {
      masterGainNode.gain.setValueAtTime(isMuted ? 0 : 0.8, ctx.currentTime);
    } catch {}
  }

  // Play initial cycle immediately
  playAlarmCycle();

  // Loop every 1.5 seconds
  if (alarmIntervalId) clearInterval(alarmIntervalId);
  alarmIntervalId = setInterval(() => {
    if (isPlaying && !customAudioEl) {
      if (ctx.state === 'suspended') {
        ctx.resume().catch(() => {});
      }
      playAlarmCycle();
    }
  }, 1500);
}

function cleanupCustomAudioElement() {
  if (customAudioEl) {
    try {
      customAudioEl.pause();
      customAudioEl.currentTime = 0;
      customAudioEl.onerror = null;
      customAudioEl.src = '';
    } catch {}
    customAudioEl = null;
  }
  if (customAudioObjectUrl) {
    try { URL.revokeObjectURL(customAudioObjectUrl); } catch {}
    customAudioObjectUrl = null;
  }
}

function startCustomBlobLoop(blob) {
  if (!blob || !isPlaying || typeof Audio === 'undefined' || typeof URL?.createObjectURL !== 'function') {
    return false;
  }
  cleanupCustomAudioElement();
  try {
    customAudioObjectUrl = URL.createObjectURL(blob);
    const el = new Audio(customAudioObjectUrl);
    el.loop = true;
    el.muted = isMuted;
    el.volume = isMuted ? 0 : 0.85;
    el.onerror = () => {
      cleanupCustomAudioElement();
      if (isPlaying) startDefaultSynthesizedLoop();
    };
    customAudioEl = el;
    const playPromise = el.play();
    if (playPromise && typeof playPromise.catch === 'function') {
      playPromise.catch(() => {
        // Keep element ready for user-gesture resume, or use Web Audio if blocked
      });
    }
    return true;
  } catch {
    cleanupCustomAudioElement();
    return false;
  }
}

export function startAlarmSound(options = {}) {
  const forceDefault = Boolean(options?.forceDefault);
  if (isPlaying) {
    if (customAudioEl && customAudioEl.paused && !isMuted) {
      customAudioEl.play().catch(() => {});
    } else if (audioCtx && audioCtx.state === 'suspended') {
      audioCtx.resume().catch(() => {});
    }
    return;
  }
  isPlaying = true;

  if (!forceDefault) {
    if (customBlobLoaded && cachedCustomBlob) {
      if (startCustomBlobLoop(cachedCustomBlob)) return;
    } else if (!customBlobLoaded && typeof indexedDB !== 'undefined') {
      const loader = customBlobLoadPromise || refreshCustomAlarmSoundCache();
      loader.then((blob) => {
        if (!isPlaying) return;
        if (blob && startCustomBlobLoop(blob)) {
          if (alarmIntervalId) {
            clearInterval(alarmIntervalId);
            alarmIntervalId = null;
          }
          if (masterGainNode && audioCtx) {
            try { masterGainNode.gain.setValueAtTime(0, audioCtx.currentTime); } catch {}
          }
        }
      });
    }
  }

  startDefaultSynthesizedLoop();
}

/**
 * Stop alarm sound immediately
 */
export function stopAlarmSound() {
  isPlaying = false;
  cleanupCustomAudioElement();

  if (alarmIntervalId) {
    clearInterval(alarmIntervalId);
    alarmIntervalId = null;
  }

  if (masterGainNode && audioCtx) {
    try {
      masterGainNode.gain.setValueAtTime(0, audioCtx.currentTime);
    } catch {}
  }
}

/**
 * Toggle Mute
 */
export function toggleMuteAlarm() {
  isMuted = !isMuted;
  if (customAudioEl) {
    customAudioEl.muted = isMuted;
    customAudioEl.volume = isMuted ? 0 : 0.85;
    if (!isMuted && isPlaying && customAudioEl.paused) {
      customAudioEl.play().catch(() => {});
    }
  }
  if (masterGainNode && audioCtx) {
    try {
      masterGainNode.gain.setValueAtTime(isMuted ? 0 : 0.8, audioCtx.currentTime);
    } catch {}
  }
  return isMuted;
}

export function isAlarmMuted() {
  return isMuted;
}

export function isAlarmPlaying() {
  return isPlaying;
}
