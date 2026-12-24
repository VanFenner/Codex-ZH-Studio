import {
  constants, lstatSync, readFileSync, fstatSync, fsyncSync, openSync, closeSync, writeFileSync, renameSync,
  unlinkSync, mkdirSync
} from 'node:fs';
import { join } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { MAX_AUTH, exact, fail, validId, validateRecords, zeroBuffer } from './account-policy.mjs';
import { writePrivateJson } from './config.mjs';

function owner(s) { return s.uid === process.getuid() && !(s.mode & 0o022); }
function directory(path) {
  const s = lstatSync(path);
  if (!s.isDirectory() || !owner(s)) fail('unsafe');
}
const stamp = s => [s.dev, s.ino, s.size, s.mtimeMs, s.ctimeMs].join('/');
function safeStat(s, max, shared) {
  if (!s.isFile() || s.nlink !== 1 || !owner(s) || (!shared && (s.mode & 0o077)) || s.size > max) fail('unsafe');
}

// No following links, special files, shared inodes, or changing file identities.
function readLocal(path, max, shared = false) {
  const s = lstatSync(path, { throwIfNoEntry: false });
  if (!s) return null;
  safeStat(s, max, shared);
  let fd, data;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    if (stamp(s) !== stamp(fstatSync(fd))) fail('changed');
    data = readFileSync(fd);
    if (stamp(fstatSync(fd)) !== stamp(s) || data.length !== s.size ||
        stamp(lstatSync(path)) !== stamp(s)) fail('changed');
    return data;
  } catch (error) { zeroBuffer(data); throw error; }
  finally { if (fd !== undefined) closeSync(fd); }
}

export function createAccountIndex(dir) {
  const path = join(dir, 'accounts.json'), lock = join(dir, '.accounts.lock');
  let lastKnown;
  function read() {
    lastKnown = undefined;
    let bytes;
    try {
      directory(dir);
      bytes = readLocal(path, 256 * 1024);
      if (!bytes) return [];
      const doc = JSON.parse(bytes);
      if (!exact(doc, ['version', 'accounts', 'lastKnown']) || doc.version !== 1) fail('metadata');
      const records = validateRecords(doc.accounts);
      if (doc.lastKnown !== undefined) {
        const hint = doc.lastKnown;
        if (!exact(hint, ['id', 'stamp']) || !validId(hint.id) || typeof hint.stamp !== 'string' ||
            !/^[a-f0-9]{64}$/.test(hint.stamp) || !records.some(r => r.id === hint.id)) fail('metadata');
        lastKnown = hint;
      }
      return records;
    } catch { fail('metadata'); }
    finally { zeroBuffer(bytes); }
  }
  function write(records, hint = lastKnown) {
    directory(dir);
    const s = lstatSync(path, { throwIfNoEntry: false });
    if (s) safeStat(s, 256 * 1024, false);
    const keep = hint && records.some(r => r.id === hint.id) ? hint : undefined;
    writePrivateJson(dir, 'accounts.json', { version: 1, accounts: validateRecords(records), lastKnown: keep });
    lastKnown = keep;
  }
  function remember(records, id, fingerprint) {
    const next = id && /^[a-f0-9]{64}$/.test(fingerprint) ? { id, stamp: fingerprint } : null;
    if (next?.id !== lastKnown?.id || next?.stamp !== lastKnown?.stamp) write(records, next);
  }
  // The CLI and the foreground service contend for the same exclusive file.
  // Never reclaim a stale lock by guessing whether another process is alive.
  function acquire() {
    mkdirSync(dir, { mode: 0o700, recursive: true });
    directory(dir);
    let fd;
    try { fd = openSync(lock, 'wx', 0o600); }
    catch (error) { fail(error.code === 'EEXIST' ? 'busy' : 'metadata'); }
    const s = fstatSync(fd);
    function release() {
      try {
        const cur = lstatSync(lock, { throwIfNoEntry: false });
        if (cur && cur.ino === s.ino && cur.dev === s.dev) unlinkSync(lock);
      } finally { closeSync(fd); }
    }
    try { writeFileSync(fd, String(process.pid) + '\n'); }
    catch { release(); fail('metadata'); }
    return release;
  }
  return { read, write, acquire, remember, hint: () => lastKnown };
}

// Interpret only the single root setting that selects credential storage. An
// ambiguous declaration must never authorize replacing a fallback auth file.
export function fileMode(config) {
  let found = false, inTable = false, quote = '', depth = 0;
  for (let line of config.split(/\r?\n/)) {
    // A bracket inside a multiline value must not move an escaped root
    // key into a presumed subtable. Only unquoted # starts a comment.
    const top = !quote && !depth;
    for (let i = 0; i < line.length; ++i) {
      const c = line[i];
      if (quote) {
        if (quote[0] === '"' && c === '\\') { ++i; continue; }
        if (line.startsWith(quote, i)) {
          i += quote.length - 1;
          if (quote.length === 3) {
            // Up to two literal quotes can precede a triple terminator.
            for (let n = 0; n < 2 && line[i + 1] === c; n++) ++i;
          }
          quote = '';
        }
      } else if (c === '#') { line = line.slice(0, i); break; }
      else if (c === '"' || c === "'") {
        quote = line.startsWith(c.repeat(3), i) ? c.repeat(3) : c;
        i += quote.length - 1;
      } else if (c === '[') depth++;
      else if (c === ']' && --depth < 0) return false;
    }
    if (quote.length === 1) return false;
    if (!top) continue;
    if (/^\s*\[.*\]\s*$/.test(line)) {
      if (/^\s*\[{1,2}\s*(?:cli_auth_credentials_store|"cli_auth_credentials_store"|'cli_auth_credentials_store')(?=\s|\.|\])/.test(line)) return false;
      inTable = true;
    }
    // Escaped root keys can spell the storage key in more than one way.
    if (!inTable && /^\s*"[^"\\]*\\/.test(line)) return false;
    if (!/^\s*(?:cli_auth_credentials_store|"cli_auth_credentials_store"|'cli_auth_credentials_store')(?=\s|=|\.|$)/.test(line)) continue;
    if (found || inTable ||
        !/^\s*(?:cli_auth_credentials_store|"cli_auth_credentials_store"|'cli_auth_credentials_store')\s*=\s*(?:"file"|'file')\s*$/.test(line)) return false;
    found = true;
  }
  return !quote && depth === 0;
}

export function createFileAuth(home, { env = {}, managed = [] } = {}) {
  const path = join(home, 'auth.json');
  function check() {
    if ((env.CODEX_HOME && env.CODEX_HOME !== home) || env.CODEX_API_KEY || env.OPENAI_API_KEY ||
        env.CODEX_ACCESS_TOKEN || managed.some(p => lstatSync(p, { throwIfNoEntry: false }))) fail('storage');
    directory(home);
    let config;
    try {
      config = readLocal(join(home, 'config.toml'), 2 * 1024 * 1024, true);
      if (config && !fileMode(new TextDecoder('utf-8', { fatal: true }).decode(config))) fail('storage');
    } finally { zeroBuffer(config); }
  }
  function read() {
    check();
    return readLocal(path, MAX_AUTH);
  }
  function stampNow() {
    directory(home);
    const s = lstatSync(path, { throwIfNoEntry: false });
    if (s) safeStat(s, MAX_AUTH, false);
    // Hash file attributes only. Never read or hash login bytes for display.
    return s ? createHash('sha256').update(stamp(s)).digest('hex') : 'absent';
  }
  function replace(expected, next) {
    // No backup copy in the project or in the active directory. The staging
    // file is adjacent to the official file and exists only during replacement.
    let temp, actual;
    try {
      check();
      if (next !== null) {
        if (!Buffer.isBuffer(next) || !next.length || next.length > MAX_AUTH) fail('unsupported');
        const name = join(home, '.czs-' + randomUUID() + '.tmp');
        const fd = openSync(name, 'wx', 0o600);
        temp = name;
        try { writeFileSync(fd, next); fsyncSync(fd); } finally { closeSync(fd); }
      }
      actual = read();
      if (!sameLogin(actual, expected)) fail('changed');
      if (temp) { renameSync(temp, path); temp = undefined; }
      else if (actual !== null) unlinkSync(path);
    } finally {
      zeroBuffer(actual);
      if (temp) try { unlinkSync(temp); } catch (e) { if (e.code !== 'ENOENT') fail('recovery'); }
    }
  }
  return { read, replace, stamp: stampNow };
}

export function sameLogin(a, b) {
  return a === null && b === null || Buffer.isBuffer(a) && Buffer.isBuffer(b) && a.equals(b);
}
