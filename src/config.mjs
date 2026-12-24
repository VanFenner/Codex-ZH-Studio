import { closeSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { ROOT } from './constants.mjs';

export const DEFAULTS = Object.freeze({
  theme: 'auto', backdrop: 'none', fit: 'cover', opacity: 64, blur: 2,
  particles: false, density: 40, pauseOnBlur: true, x: null, y: null,
  effect: 'glow', clickEffect: 'off', pointerTrail: false, powerMode: 'normal',
  fxSpeed: 100, fxSize: 100, fxOpacity: 100,
  chatWidth: 0, textSize: 0, codeSize: 0,
  brightness: 100, saturation: 100, speed: 100, rotation: 0,
  sidebarMask: 52, chatMask: 28, headerMask: 48, inputMask: 100, inputMaskExplicit: false, bubbleMask: 90, codeMask: 96,
  glassBlur: 16, shadow: 0, adaptive: false, baseColor: '#172333', textColor: '#eff5f8'
});

const enums = {
  theme: ['auto', 'light', 'dark', 'glass', 'paper', 'matcha', 'daylight', 'galaxy', 'clear', 'personal'],
  rotation: [0, 5, 15, 30, 60],
  effect: ['glow', 'sakura', 'snow', 'stardust', 'meteor'],
  clickEffect: ['off', 'ripple', 'fireworks'],
  powerMode: ['normal', 'eco', 'still'],
  backdrop: ['none', 'tide', 'peach', 'night', 'file'],
  fit: ['cover', 'contain', 'fill']
};
const bounds = { opacity: [0, 100], blur: [0, 24], density: [8, 100],
  fxSpeed: [25, 200], fxSize: [50, 200], fxOpacity: [10, 100],
  brightness: [0, 150], saturation: [0, 150], speed: [50, 200], shadow: [0, 100],
  sidebarMask: [0, 100], chatMask: [0, 100], headerMask: [0, 100], inputMask: [30, 100],
  bubbleMask: [0, 100], codeMask: [0, 100], glassBlur: [0, 40],
  chatWidth: [560, 1440], textSize: [12, 24], codeSize: [11, 22] };

export function validatePatch(data) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw Error('invalid settings');
  const out = {};
  for (const [k, v] of Object.entries(data)) {
    if (!Object.hasOwn(DEFAULTS, k)) throw Error('unknown setting');
    let valid;
    if (Object.hasOwn(enums, k)) valid = enums[k].includes(v);
    else if (Object.hasOwn(bounds, k)) {
      const [min, max] = bounds[k];
      valid = Number.isInteger(v) && v >= min && v <= max;
      if (['chatWidth', 'textSize', 'codeSize'].includes(k) && v === 0) valid = true;
    } else if (k === 'baseColor' || k === 'textColor') {
      valid = typeof v === 'string' && /^#[0-9a-f]{6}$/i.test(v);
    } else if (k === 'x' || k === 'y') {
      valid = v === null || (Number.isFinite(v) && v >= 0 && v <= 1);
    } else valid = typeof v === 'boolean';
    if (!valid) throw Error('invalid setting');
    out[k] = v;
  }
  return out;
}

export class SettingsChanged extends Error {}

export function writePrivateJson(dir, name, value, expected) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = join(dir, name);
  // For versioned stores the staging file is also an exclusive writer lock.
  // Never unlink another writer's file if exclusive creation failed.
  const temp = join(dir, '.' + (expected === undefined ? randomUUID() : name + '.write') + '.tmp');
  let fd;
  try { fd = openSync(temp, 'wx', 0o600); }
  catch (e) {
    if (expected !== undefined && e.code === 'EEXIST') throw new SettingsChanged();
    throw e;
  }
  let installed = false;
  try {
    try {
      writeFileSync(fd, JSON.stringify(value, null, 2) + '\n');
      fsyncSync(fd);
    } finally { closeSync(fd); }
    if (expected !== undefined && diskStamp(file) !== expected) throw new SettingsChanged();
    renameSync(temp, file);
    installed = true;
  } finally {
    if (!installed) {
      try { unlinkSync(temp); } catch (err) { if (err.code !== 'ENOENT') throw err; }
    }
  }
}

// A file selection is made only by the native picker or an explicit CLI command.
// No renderer patch can carry a path.
export function diskStamp(path) {
  const s = lstatSync(path, { throwIfNoEntry: false });
  if (!s) return 'absent';
  if (!s.isFile() || s.nlink !== 1 || s.uid !== process.getuid() || (s.mode & 0o022)) throw Error('unsafe configuration');
  return [s.dev, s.ino, s.size, s.ctimeMs, s.mtimeMs].join('/');
}

export function createStore(dir = join(ROOT, 'dict')) {
  const file = join(dir, 'config.json');
  let state, stamp;
  function reload() {
    const before = diskStamp(file);
    let data;
    try { data = JSON.parse(readFileSync(file, 'utf8')); }
    catch (err) {
      if (err.code !== 'ENOENT') throw err;
      data = {};
    }
    if (!data || typeof data !== 'object' || Array.isArray(data)) throw Error('invalid config');
    // Legacy language preferences have no effect. Keep all other settings
    // and leave the on-disk file alone until the next explicit change.
    const { media = null, language: _legacyLanguage, ...settings } = data;
    if (media !== null && (typeof media !== 'string' || !media.startsWith('/') || /[\0\r\n]/.test(media))) {
      throw Error('invalid media path');
    }
    if (diskStamp(file) !== before) throw Error('configuration changed');
    state = Object.freeze({ ...DEFAULTS, ...validatePatch(settings), media });
    stamp = before;
    return state;
  }
  function save(patch = {}, media = state.media) {
    const next = { ...state, ...validatePatch(patch), media };
    if (next.backdrop === 'file' && !media) throw Error('no media selected');
    if (stamp !== 'absent' && Object.keys(next).every(k => next[k] === state[k])) {
      if (diskStamp(file) !== stamp) throw new SettingsChanged();
      return state;
    }
    writePrivateJson(dir, 'config.json', next, stamp);
    stamp = diskStamp(file);
    state = Object.freeze(next);
    return state;
  }
  reload();
  return { get: () => state, reload, save, dir, unchanged: () => diskStamp(file) === stamp };
}

export function visibleSettings(state) {
  const { media, ...settings } = state;
  return settings;
}
