import { isNative, NativeAlarmScheduler } from './nativeNotifications.js';
import { startAlarmSound, stopAlarmSound } from '../utils/alarmSound.js';

export const CUSTOM_ALARM_SOUND_MAX_BYTES = 2 * 1024 * 1024; // 2 MB
export const CUSTOM_ALARM_SOUND_MAX_SECONDS = 60;
export const CUSTOM_ALARM_SOUND_ALLOWED_EXTENSIONS = ['mp3', 'm4a', 'wav'];

export const CUSTOM_ALARM_SOUND_ALLOWED_MIME_TYPES = new Set([
  'audio/mpeg',
  'audio/mp3',
  'audio/mp4',
  'audio/x-m4a',
  'audio/m4a',
  'audio/mp4a-latm',
  'audio/aac',
  'audio/wav',
  'audio/x-wav',
  'audio/wave',
  'audio/vnd.wave',
]);

const IDB_NAME = 'habiz_alarm_sound_db';
const IDB_VERSION = 1;
const IDB_STORE = 'custom_sound';
const IDB_KEY = 'active';

let activePreviewController = null;

/**
 * Extract lowercase file extension without leading dot.
 */
export function extractAudioExtension(fileName = '') {
  const clean = String(fileName || '').trim();
  const dotIdx = clean.lastIndexOf('.');
  if (dotIdx <= 0 || dotIdx === clean.length - 1) return '';
  return clean.slice(dotIdx + 1).toLowerCase();
}

function normalizeMimeType(rawType = '') {
  return String(rawType || '').split(';')[0].trim().toLowerCase();
}

function formatMegabytesLabel(bytes) {
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/**
 * Validate format and 2 MB size limit synchronously from File metadata.
 */
export function validateCustomAlarmSoundMeta(fileMeta) {
  if (!fileMeta) {
    return {
      valid: false,
      limit: 'missing',
      error: 'Please choose an MP3, M4A, or WAV audio file.',
    };
  }

  const name = String(fileMeta.name || '').trim();
  const extension = extractAudioExtension(name);
  if (!CUSTOM_ALARM_SOUND_ALLOWED_EXTENSIONS.includes(extension)) {
    return {
      valid: false,
      limit: 'format',
      error: 'Unsupported file format. Only MP3, M4A, and WAV files are allowed.',
    };
  }

  const mimeType = normalizeMimeType(fileMeta.type);
  if (mimeType && mimeType !== 'application/octet-stream' && !CUSTOM_ALARM_SOUND_ALLOWED_MIME_TYPES.has(mimeType)) {
    return {
      valid: false,
      limit: 'format',
      error: 'Unsupported file format. Only MP3, M4A, and WAV files are allowed.',
    };
  }

  const size = Number(fileMeta.size);
  if (!Number.isFinite(size) || size <= 0) {
    return {
      valid: false,
      limit: 'empty',
      error: 'Selected audio file is empty.',
    };
  }

  if (size > CUSTOM_ALARM_SOUND_MAX_BYTES) {
    return {
      valid: false,
      limit: 'size',
      error: `File is too large (${formatMegabytesLabel(size)}). Maximum allowed size is 2 MB.`,
    };
  }

  return {
    valid: true,
    extension,
    name: name || `custom.${extension}`,
    size,
    type: mimeType || `audio/${extension === 'mp3' ? 'mpeg' : extension}`,
  };
}

/**
 * Validate the 60-second maximum duration limit.
 */
export function validateCustomAlarmSoundDuration(durationSeconds) {
  const duration = Number(durationSeconds);
  if (!Number.isFinite(duration) || duration <= 0) {
    return {
      valid: false,
      limit: 'duration_unreadable',
      error: 'Could not read audio duration. Please select a valid MP3, M4A, or WAV file.',
    };
  }

  if (duration > CUSTOM_ALARM_SOUND_MAX_SECONDS) {
    return {
      valid: false,
      limit: 'duration',
      error: `Audio is too long (${Math.ceil(duration)}s). Maximum allowed duration is 60 seconds.`,
    };
  }

  return {
    valid: true,
    durationSeconds: duration,
  };
}

/**
 * Decode an audio file's duration using HTMLAudioElement, falling back to AudioContext.
 */
export async function measureAudioFileDuration(file) {
  if (!file || typeof window === 'undefined') {
    return NaN;
  }

  const htmlDuration = await new Promise((resolve) => {
    if (typeof Audio === 'undefined' || typeof URL?.createObjectURL !== 'function') {
      resolve(NaN);
      return;
    }
    const url = URL.createObjectURL(file);
    const audio = new Audio();
    audio.preload = 'metadata';
    let settled = false;

    const finish = (val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      audio.onloadedmetadata = null;
      audio.onerror = null;
      try { audio.src = ''; } catch {}
      try { URL.revokeObjectURL(url); } catch {}
      resolve(val);
    };

    const timer = setTimeout(() => finish(NaN), 5000);
    audio.onloadedmetadata = () => finish(audio.duration);
    audio.onerror = () => finish(NaN);
    audio.src = url;
  });

  if (Number.isFinite(htmlDuration) && htmlDuration > 0) {
    return htmlDuration;
  }

  // Fallback for VBR MP3 or browser builds that report Infinity until decoded
  const AudioContextClass = window.AudioContext || window.webkitAudioContext;
  if (AudioContextClass && typeof file.arrayBuffer === 'function') {
    let ctx = null;
    try {
      ctx = new AudioContextClass();
      const buffer = await file.arrayBuffer();
      const decoded = await ctx.decodeAudioData(buffer.slice(0));
      if (decoded && Number.isFinite(decoded.duration) && decoded.duration > 0) {
        return decoded.duration;
      }
    } catch {
      // Unreadable or corrupted audio stream
    } finally {
      if (ctx && typeof ctx.close === 'function') {
        ctx.close().catch(() => {});
      }
    }
  }

  return NaN;
}

/**
 * Full validation (format + 2 MB cap + 60s duration cap) for a picked audio file.
 */
export async function validateCustomAlarmSoundFile(file, { measureDuration = measureAudioFileDuration } = {}) {
  const metaCheck = validateCustomAlarmSoundMeta(file);
  if (!metaCheck.valid) {
    return metaCheck;
  }

  const measuredDuration = await measureDuration(file);
  const durationCheck = validateCustomAlarmSoundDuration(measuredDuration);
  if (!durationCheck.valid) {
    return durationCheck;
  }

  return {
    valid: true,
    name: metaCheck.name,
    extension: metaCheck.extension,
    mimeType: metaCheck.type,
    sizeBytes: metaCheck.size,
    durationSeconds: durationCheck.durationSeconds,
  };
}

export function formatSoundMetaSummary(meta) {
  if (!meta) return '';
  const parts = [];
  const sizeBytes = Number(meta.sizeBytes ?? meta.size);
  if (Number.isFinite(sizeBytes) && sizeBytes > 0) {
    const kb = Math.round(sizeBytes / 1024);
    parts.push(kb >= 1024 ? `${(sizeBytes / (1024 * 1024)).toFixed(1)} MB` : `${Math.max(1, kb)} KB`);
  }
  const durSec = Number(
    meta.durationSeconds ?? (Number.isFinite(Number(meta.durationMs)) ? Number(meta.durationMs) / 1000 : NaN)
  );
  if (Number.isFinite(durSec) && durSec > 0) {
    parts.push(`${Math.round(durSec)}s`);
  }
  if (meta.extension) {
    parts.push(String(meta.extension).toUpperCase());
  }
  return parts.join(' • ');
}

function fileToBase64(buffer) {
  const bytes = new Uint8Array(buffer);
  const chunkSize = 0x8000;
  let binary = '';
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const slice = bytes.subarray(i, Math.min(i + chunkSize, bytes.length));
    binary += String.fromCharCode.apply(null, slice);
  }
  return btoa(binary);
}

function openSoundDb() {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') {
      reject(new Error('IndexedDB unavailable'));
      return;
    }
    const req = indexedDB.open(IDB_NAME, IDB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(IDB_STORE)) {
        db.createObjectStore(IDB_STORE);
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || new Error('Failed to open sound database'));
  });
}

async function idbGetSound() {
  if (typeof indexedDB === 'undefined') return null;
  let db;
  try {
    db = await openSoundDb();
    return await new Promise((resolve, reject) => {
      const tx = db.transaction(IDB_STORE, 'readonly');
      const req = tx.objectStore(IDB_STORE).get(IDB_KEY);
      req.onsuccess = () => resolve(req.result || null);
      req.onerror = () => reject(req.error);
    });
  } catch {
    return null;
  } finally {
    if (db) {
      try { db.close(); } catch {}
    }
  }
}

async function idbSaveSound(record) {
  let db;
  try {
    db = await openSoundDb();
    await new Promise((resolve, reject) => {
      const tx = db.transaction(IDB_STORE, 'readwrite');
      const req = tx.objectStore(IDB_STORE).put(record, IDB_KEY);
      req.onsuccess = () => resolve();
      req.onerror = () => reject(req.error);
    });
  } finally {
    if (db) {
      try { db.close(); } catch {}
    }
  }
}

async function idbClearSound() {
  if (typeof indexedDB === 'undefined') return;
  let db;
  try {
    db = await openSoundDb();
    await new Promise((resolve, reject) => {
      const tx = db.transaction(IDB_STORE, 'readwrite');
      const req = tx.objectStore(IDB_STORE).delete(IDB_KEY);
      req.onsuccess = () => resolve();
      req.onerror = () => reject(req.error);
    });
  } catch {
    // Best effort
  } finally {
    if (db) {
      try { db.close(); } catch {}
    }
  }
}

function notifyAlarmSoundChanged() {
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent('habiz-custom-alarm-sound-changed'));
  }
}

/**
 * Retrieve currently persisted custom alarm sound metadata (or null if Default).
 */
export async function getStoredCustomAlarmSound() {
  if (isNative) {
    try {
      const res = await NativeAlarmScheduler.getCustomAlarmSound();
      if (res && res.hasCustomSound && res.fileName) {
        return {
          name: res.fileName,
          extension: res.extension || extractAudioExtension(res.fileName),
          mimeType: res.mimeType || '',
          sizeBytes: Number(res.sizeBytes) || 0,
          durationSeconds: Number(res.durationMs) > 0 ? Number(res.durationMs) / 1000 : 0,
          hasCustomSound: true,
        };
      }
    } catch {
      // Fall through to IDB if bridge returns empty
    }
    return null;
  }

  const record = await idbGetSound();
  if (!record || !record.blob) return null;
  return {
    name: record.name,
    extension: record.extension,
    mimeType: record.mimeType,
    sizeBytes: record.sizeBytes,
    durationSeconds: record.durationSeconds,
    hasCustomSound: true,
  };
}

/**
 * Read persisted web custom sound Blob for Web Audio/HTMLAudio alarm playback.
 */
export async function getStoredCustomAlarmSoundRecord() {
  const record = await idbGetSound();
  if (!record || !record.blob) return null;
  return record;
}

/**
 * Validate and persist a single custom alarm sound into app storage, replacing any existing one.
 */
export async function saveCustomAlarmSound(file, prevalidatedMeta = null) {
  const meta = prevalidatedMeta && prevalidatedMeta.valid
    ? prevalidatedMeta
    : await validateCustomAlarmSoundFile(file);

  if (!meta.valid) {
    throw new Error(meta.error || 'Invalid audio file.');
  }

  const arrayBuffer = await file.arrayBuffer();
  const blob = new Blob([arrayBuffer], { type: meta.mimeType });

  if (isNative) {
    const dataBase64 = fileToBase64(arrayBuffer);
    await NativeAlarmScheduler.setCustomAlarmSound({
      dataBase64,
      fileName: meta.name,
      mimeType: meta.mimeType,
      durationMs: Math.round((meta.durationSeconds || 0) * 1000),
    });
  }

  try {
    await idbSaveSound({
      name: meta.name,
      extension: meta.extension,
      mimeType: meta.mimeType,
      sizeBytes: meta.sizeBytes,
      durationSeconds: meta.durationSeconds,
      blob,
      updatedAt: Date.now(),
    });
  } catch (idbErr) {
    if (!isNative) {
      throw idbErr;
    }
  }

  notifyAlarmSoundChanged();
  return meta;
}

/**
 * Delete custom alarm sound from app storage and revert to Default.
 */
export async function clearCustomAlarmSound() {
  if (isNative) {
    await NativeAlarmScheduler.clearCustomAlarmSound();
  }
  await idbClearSound();
  notifyAlarmSoundChanged();
}

/**
 * Stop any active sound preview in the reminder editor.
 */
export function stopSoundPreview() {
  if (activePreviewController) {
    const ctrl = activePreviewController;
    activePreviewController = null;
    ctrl.stop();
  }
  if (isNative) {
    NativeAlarmScheduler.stopPreviewAlarmSound().catch(() => {});
  }
}

/**
 * Preview either the Default sound, a stored custom sound, or a newly selected unsaved File.
 */
export async function startSoundPreview({ file = null, useDefault = false, onEnded = null } = {}) {
  stopSoundPreview();

  let stopped = false;
  let audioEl = null;
  let objectUrl = null;
  let defaultStopTimer = null;

  const stop = () => {
    if (stopped) return;
    stopped = true;
    if (defaultStopTimer) {
      clearTimeout(defaultStopTimer);
      defaultStopTimer = null;
    }
    if (audioEl) {
      try {
        audioEl.pause();
        audioEl.currentTime = 0;
        audioEl.onended = null;
        audioEl.onerror = null;
        audioEl.src = '';
      } catch {}
      audioEl = null;
    }
    if (objectUrl) {
      try { URL.revokeObjectURL(objectUrl); } catch {}
      objectUrl = null;
    }
    stopAlarmSound();
    if (isNative) {
      NativeAlarmScheduler.stopPreviewAlarmSound().catch(() => {});
    }
  };

  activePreviewController = { stop };

  const notifyEnded = () => {
    if (!stopped) {
      if (activePreviewController?.stop === stop) {
        activePreviewController = null;
      }
      stop();
      if (typeof onEnded === 'function') onEnded();
    }
  };

  // Unsaved newly selected file (play directly in memory before saving)
  if (!useDefault && file) {
    try {
      objectUrl = URL.createObjectURL(file);
      audioEl = new Audio(objectUrl);
      audioEl.volume = 0.85;
      audioEl.onended = notifyEnded;
      audioEl.onerror = notifyEnded;
      await audioEl.play();
      return;
    } catch {
      notifyEnded();
      return;
    }
  }

  // On Android native, play through Android's alarm audio stack for accurate preview
  if (isNative) {
    try {
      await NativeAlarmScheduler.previewAlarmSound({ useDefault: Boolean(useDefault) });
      // Auto-reset preview button state after a safe window if user doesn't manually tap Stop
      defaultStopTimer = setTimeout(notifyEnded, useDefault ? 4000 : 12000);
      return;
    } catch {
      // Fallback to Web audio preview below if plugin method unavailable
    }
  }

  if (!useDefault) {
    const record = await getStoredCustomAlarmSoundRecord();
    if (record?.blob) {
      try {
        objectUrl = URL.createObjectURL(record.blob);
        audioEl = new Audio(objectUrl);
        audioEl.volume = 0.85;
        audioEl.onended = notifyEnded;
        audioEl.onerror = notifyEnded;
        await audioEl.play();
        return;
      } catch {
        notifyEnded();
        return;
      }
    }
  }

  // Web Default chime preview (~3 seconds)
  startAlarmSound({ forceDefault: true });
  defaultStopTimer = setTimeout(notifyEnded, 3000);
}
