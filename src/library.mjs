import { randomUUID, randomInt } from 'node:crypto';
import { constants, lstatSync, readFileSync, realpathSync } from 'node:fs';
import { opendir } from 'node:fs/promises';
import { setImmediate as yieldToIO } from 'node:timers/promises';
import { basename, dirname, extname, isAbsolute, join, normalize } from 'node:path';
import { exact, validId } from './account-policy.mjs';
import { inspectMedia, mediaKind } from './media.mjs';
import { DEFAULTS, validatePatch, visibleSettings, writePrivateJson, diskStamp } from './config.mjs';
import { importMedia, thumbnail } from './preview-media.mjs';

const PAGE = 6, LIMIT = 5000;
const filters = ['all', 'image', 'video', 'favorite', 'recent'];
const plainPath = p => typeof p === 'string' && isAbsolute(p) && normalize(p) === p && !/[\0\r\n]/.test(p);
const nameOK = s => typeof s === 'string' && /^[\p{L}\p{M}\p{N} ()（）_-]{1,18}$/u.test(s) && s === s.trim() && s.length;
const folderKey = s => [s.dev, s.ino].join('/');
const label = path => basename(path).replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g, '').slice(0, 160);
const empty = () => ({ version: 1, folders: [], files: [], favorites: [], recent: [], looks: [] });
const paths = (a, max) => Array.isArray(a) && a.length <= max && a.every(p => plainPath(p) && mediaKind(p));

function validate(data) {
  if (!exact(data, Object.keys(empty())) || data.version !== 1 ||
      !paths(data.files, 500) || !paths(data.favorites, 500) || !paths(data.recent, 30) ||
      !Array.isArray(data.folders) || data.folders.length > 20 ||
      !Array.isArray(data.looks) || data.looks.length > 12) throw Error('library data');
  for (const f of data.folders) {
    if (!exact(f, ['id', 'path', 'key']) || !validId(f.id) || !plainPath(f.path) ||
        !/^\d+\/\d+$/.test(f.key)) throw Error('folder');
  }
  for (const p of data.looks) {
    if (!exact(p, ['id', 'name', 'settings', 'media']) || !validId(p.id) || !nameOK(p.name) ||
        'x' in p.settings || 'y' in p.settings ||
        (p.settings.backdrop === 'file' ? !plainPath(p.media) || !mediaKind(p.media) : p.media !== null)) {
      throw Error('preset');
    }
    validatePatch(p.settings);
  }
  return data;
}

function available(f) {
  try {
    const s = lstatSync(f.path);
    return s.isDirectory() && folderKey(s) === f.key && realpathSync(f.path) === f.path;
  } catch { return false; }
}

export function createLibrary({ store, locations, media = () => null, pick = importMedia, preview = thumbnail, random = randomInt }) {
  const dir = store.dir, db = join(dir, 'library.json');
  let data, stamp, damaged = false, revision = 0, entries, scanning, inflight = 0;
  const thumbs = new Map(), ids = new Map();
  const decoding = new Map(), queued = [];
  function checkFile() {
    const s = lstatSync(db, { throwIfNoEntry: false });
    if (s && (!s.isFile() || s.uid !== process.getuid() || s.nlink !== 1 || (s.mode & 0o077) || s.size > 2097152)) {
      throw Error('unsafe library');
    }
    return s;
  }
  function reload() {
    try {
      const before = diskStamp(db);
      if (!damaged && before === stamp) return false;
      const next = checkFile() ? validate(JSON.parse(readFileSync(db, { flag: constants.O_RDONLY | constants.O_NOFOLLOW }))) : empty();
      if (diskStamp(db) !== before) throw Error('library changed');
      data = next;
      stamp = before;
      damaged = false;
    } catch { damaged = true; data = empty(); }
    invalidate();
    revision++;
    return true;
  }
  reload();
  revision = 0;

  function invalidate() {
    entries = undefined;
    scanning = undefined;
    ids.clear();
    thumbs.clear();
    for (const job of queued.splice(0)) {
      decoding.delete(job.key);
      job.resolve(null);
    }
  }
  function commit(patch) {
    if (damaged) throw Error('library unavailable');
    const next = validate({ ...data, ...patch });
    if (Buffer.byteLength(JSON.stringify(next, null, 2)) >= 2097152) throw Error('library full');
    checkFile();
    writePrivateJson(dir, 'library.json', next, stamp);
    stamp = diskStamp(db);
    data = next;
    revision++;
    if (patch.files || patch.folders) invalidate();
  }
  function overview() {
    return { revision, damaged, favorite: data.favorites.includes(store.get().media),
      folders: data.folders.map(f => ({ id: f.id, name: label(f.path) })),
      looks: data.looks.map(({ id, name }) => ({ id, name })) };
  }
  function remember(path, direct = false) {
    const recent = [path, ...data.recent.filter(p => p !== path)].slice(0, 30);
    const patch = { recent };
    if (direct && !data.files.includes(path) && data.files.length < 500) patch.files = [...data.files, path];
    commit(patch);
  }
  function forget(path) {
    if (!path) return;
    const without = items => items.filter(p => p !== path);
    commit({ files: without(data.files), favorites: without(data.favorites), recent: without(data.recent) });
  }

  // A folder grant applies to its original directory and its direct children.
  // No recursive scan or user-supplied absolute path crosses the bridge.
  function directoryStamp() {
    return data.folders.map(f => {
      try {
        const s = lstatSync(f.path);
        return [s.dev, s.ino, s.mtimeMs, s.ctimeMs].join('/');
      } catch { return '-'; }
    }).join('|');
  }
  async function scan() {
    const found = new Map();
    const stamp = directoryStamp();
    let skipped = 0, truncated = false;
    const add = (path, folder) => {
      if (!mediaKind(path) || found.has(path)) return;
      found.set(path, { id: randomUUID(), path, folder, kind: mediaKind(path) });
    };
    const current = store.get().media;
    if (current) add(current);
    for (const path of data.files) add(path);
    for (const folder of data.folders) {
      if (!available(folder)) { skipped++; continue; }
      try {
        const handle = await opendir(folder.path);
        let visited = 0;
        for await (const entry of handle) {
          if (++visited > 20000 || found.size >= LIMIT) { truncated = true; break; }
          if (entry.isFile() && !entry.name.startsWith('.') && !/[\r\n]/.test(entry.name)) {
            add(join(folder.path, entry.name), folder);
          }
        }
      } catch { skipped++; }
      if (found.size >= LIMIT) break;
    }
    const collator = new Intl.Collator('zh', { numeric: true });
    const rows = [...found.values()].sort((a, b) => collator.compare(basename(a.path), basename(b.path)));
    return { rows, skipped, truncated, stamp };
  }
  async function read(filter = 'all') {
    if (!filters.includes(filter) || damaged) throw Error('filter');
    if (entries && entries.stamp !== directoryStamp()) invalidate();
    if (!entries) {
      const job = scanning ??= scan();
      const result = await job;
      if (scanning !== job) throw Error('catalog changed');
      entries = result;
      for (const row of entries.rows) ids.set(row.id, row);
    }
    const { rows } = entries;
    if (filter === 'all') return rows;
    if (filter === 'favorite') return rows.filter(r => data.favorites.includes(r.path));
    if (filter === 'recent') {
      const map = new Map(rows.map(r => [r.path, r]));
      return data.recent.map(p => map.get(p)).filter(Boolean);
    }
    return rows.filter(r => r.kind === filter);
  }
  function resolve(row) {
    if (!row || (row.folder && !available(row.folder)) || realpathSync(row.path) !== row.path) throw Error('stale');
    const s = lstatSync(row.path);
    if (!s.isFile() || s.nlink !== 1) throw Error('not a regular file');
    return inspectMedia(row.path, media());
  }
  // Windows often request the same tile together. Share only the exact file
  // generation and keep a bounded FIFO behind the two native decoders.
  async function cover(row, signal, active) {
    const file = resolve(row);
    const key = row.id + ':' + file.fingerprint;
    if (thumbs.has(key)) return thumbs.get(key);
    let job = decoding.get(key);
    if (!job) {
      if (queued.length >= 2 * PAGE) return null;
      job = { ...Promise.withResolvers(), row, file, signal, key, clients: [], created: performance.now() };
      decoding.set(key, job);
      queued.push(job);
    }
    job.clients.push(active);
    pump();
    const result = await job.promise;
    return !signal.aborted && active() && ids.get(row.id) === row ? result : null;
  }
  function pump() {
    while (inflight < 2 && queued.length) {
      const job = queued.shift();
      inflight++;
      decode(job).then(job.resolve, () => job.resolve(null)).finally(() => {
        decoding.delete(job.key);
        inflight--;
        pump();
      });
    }
  }
  async function decode({ row, file, key, signal, clients, created }) {
    try {
      if (signal.aborted || !clients.some(active => active()) || ids.get(row.id) !== row ||
          performance.now() - created > 8500 || resolve(row).fingerprint !== file.fingerprint) return null;
      let jpeg;
      try { jpeg = await preview(file, signal); } catch { /* try an approved cover */ }
      if (!jpeg && file.kind === 'video' && !signal.aborted && ids.get(row.id) === row) {
        const stem = p => basename(p, extname(p)).normalize().toLowerCase();
        const name = stem(file.path);
        const cover = entries.rows.find(r => r.kind === 'image' && r.folder &&
          basename(r.folder.path) === 'Covers' && stem(r.path) === name &&
          dirname(r.folder.path) === dirname(dirname(row.path)));
        if (cover) jpeg = await preview(resolve(cover), signal);
      }
      if (ids.get(row.id) !== row || !jpeg || resolve(row).fingerprint !== file.fingerprint) return null;
      if (thumbs.size >= 48) thumbs.delete(thumbs.keys().next().value);
      thumbs.set(key, jpeg);
      return jpeg;
    } catch { return null; }
  }
  function bind(input) {
    const folders = [...data.folders];
    for (const path of input) {
      if (!isAbsolute(path) || !lstatSync(path).isDirectory()) throw Error('folder');
      const canonical = realpathSync(path);
      const folder = { id: randomUUID(), path: canonical, key: folderKey(lstatSync(canonical)) };
      const i = folders.findIndex(f => f.path === canonical);
      if (i < 0) folders.push(folder);
      else folders[i] = folder;
    }
    commit({ folders });
  }
  async function request(payload, { active, signal, apply }) {
    const { op, id, filter = 'all' } = payload;
    const only = (...keys) => {
      if (!exact(payload, ['op', ...keys]) || signal.aborted || !active()) throw Error('invalid gallery request');
    };
    if (op === 'page') {
      only('filter', 'page', 'rescan');
      if (payload.rescan !== undefined && typeof payload.rescan !== 'boolean') throw Error('rescan');
      if (payload.rescan) invalidate();
      const rows = await read(filter);
      const requested = payload.page ?? 0;
      if (!Number.isSafeInteger(requested) || requested < 0) throw Error('page');
      const pages = Math.max(1, Math.ceil(rows.length / PAGE));
      const page = Math.min(pages - 1, requested);
      return { page, pages, total: rows.length, skipped: entries.skipped, truncated: entries.truncated,
        items: rows.slice(PAGE * page, PAGE * (page + 1)).map(r => ({
          id: r.id, name: label(r.path), kind: r.kind, current: store.get().media === r.path && store.get().backdrop === 'file',
          favorite: data.favorites.includes(r.path), direct: data.files.includes(r.path)
        })) };
    }
    if (op === 'thumb') {
      only('id');
      return cover(ids.get(id), signal, active);
    }
    if (op === 'files' || op === 'folder') {
      only();
      const paths = await pick(op, signal);
      only();
      if (!paths.length) return false;
      if (op === 'folder') bind(paths);
      else {
        const valid = new Set();
        for (const path of paths) {
          try {
            if (plainPath(path)) valid.add(inspectMedia(path).path);
          } catch { /* skip unsupported items in a mixed selection */ }
        }
        if (!valid.size) throw Error('unsupported');
        commit({ files: [...new Set([...data.files, ...valid])] });
      }
    } else if (op === 'waifux') {
      only();
      const folders = Object.values(locations());
      if (!folders.length) throw Error('missing');
      bind(folders);
    } else if (op === 'unbind') {
      only('id');
      const folder = data.folders.find(f => f.id === id);
      if (!folder) throw Error('unknown folder');
      const keep = path => dirname(path) !== folder.path || data.files.includes(path) || path === store.get().media;
      commit({ folders: data.folders.filter(f => f !== folder), favorites: data.favorites.filter(keep),
        recent: data.recent.filter(keep) });
    } else if (op === 'drop') {
      only('id');
      const row = ids.get(id);
      if (!row || !data.files.includes(row.path)) throw Error('unknown file');
      const retained = store.get().media === row.path || (!basename(row.path).startsWith('.') &&
        data.folders.some(folder => folder.path === dirname(row.path)));
      if (retained) commit({ files: data.files.filter(p => p !== row.path) });
      else forget(row.path);
    } else if (op === 'favorite') {
      only('id', 'value');
      const path = id === undefined ? store.get().media : ids.get(id)?.path;
      if (!path || typeof payload.value !== 'boolean') throw Error('favorite');
      const favorites = data.favorites.filter(p => p !== path);
      if (payload.value) favorites.push(resolve(ids.get(id) ?? { path }).path);
      commit({ favorites });
    } else if (op === 'select' || op === 'step') {
      if (op === 'select') only('id');
      else only('direction', 'filter');
      let file;
      if (op === 'select') file = resolve(ids.get(id));
      else {
        const rows = await read(filter);
        const { direction } = payload;
        if (!['next', 'previous', 'random'].includes(direction)) throw Error('direction');
        const current = store.get().backdrop === 'file' ? store.get().media : null;
        const ordered = direction === 'previous' ? [...rows].reverse() : rows;
        const index = ordered.findIndex(r => r.path === current);
        const options = index < 0 ? [...ordered] : ordered.slice(index + 1).concat(ordered.slice(0, index));
        // Walk the bounded catalog once. Yield between batches so a row of
        // missing files cannot pin the Next button or block heartbeats.
        const catalog = entries, initial = store.get(), started = performance.now();
        for (let i = 0; i < options.length; i++) {
          if (i && i % 16 === 0) {
            await yieldToIO();
            if (signal.aborted || !active() || entries !== catalog || initial.media !== store.get().media ||
                initial.backdrop !== store.get().backdrop) return false;
            if (performance.now() - started > 7500) throw Error('catalog busy');
          }
          if (direction === 'random') {
            const at = i + random(options.length - i);
            [options[i], options[at]] = [options[at], options[i]];
          }
          const row = options[i];
          if (ids.get(row.id) !== row) return false;
          try { file = resolve(row); break; } catch { /* skip */ }
        }
        if (!file) throw Error('no alternate');
      }
      if (signal.aborted || !active()) return false;
      apply({ backdrop: 'file' }, file);
      try { remember(file.path); } catch { /* the active file is already committed */ }
    } else if (op === 'saveLook') {
      only('name');
      const name = payload.name;
      if (!nameOK(name) || data.looks.some(p => p.name === name)) throw Error('name');
      const { x, y, ...settings } = visibleSettings(store.get());
      const media = settings.backdrop === 'file' ? resolve({ path: store.get().media }).path : null;
      commit({ looks: [...data.looks, { id: randomUUID(), name, settings, media }] });
    } else if (op === 'applyLook' || op === 'deleteLook') {
      only('id');
      const look = data.looks.find(p => p.id === id);
      if (!look) throw Error('unknown preset');
      if (op === 'deleteLook') commit({ looks: data.looks.filter(p => p !== look) });
      else {
        // Older presets predate pointer effects. Do not inherit those from a
        // different, currently active scene, or move the user's dock.
        const { x, y, ...defaults } = DEFAULTS;
        apply({ ...defaults, ...look.settings }, look.media ? resolve({ path: look.media }) : undefined);
      }
    } else throw Error('unknown gallery action');
    return true;
  }
  const unchanged = () => !damaged && diskStamp(db) === stamp;
  function portableLooks() {
    if (!unchanged()) throw Error('library changed');
    return data.looks.map(({ name, settings }) => ({ name, settings: { ...settings } }));
  }
  function mergeLooks(added) {
    if (!added.length) return () => {};
    if (!unchanged()) throw Error('library changed');
    const previous = data.looks;
    commit({ looks: [...previous, ...added] });
    return () => {
      if (!unchanged()) throw Error('library changed');
      commit({ looks: previous });
    };
  }
  return { overview, remember, forget, request, invalidate, unchanged, portableLooks, mergeLooks, reload };
}
