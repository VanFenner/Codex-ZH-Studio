// An ordinary launch has no debugger yet. Only the newly launched main
// process's bounded desktop startup log can supply the two readiness signals.
// Never inspect rollouts, app data stores, credentials or window contents.
import { constants } from 'node:fs';
import { lstat, open, opendir, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

// Only a newly observed process may enter the longer initialization window.
export const DETECT_MS = 12000;
export const STARTUP_MS = 20000;
const MAX_BYTES = 512 * 1024;
const LOG = /^codex-desktop-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}-(\d+)-t0-i1-\d{6}-0\.log$/i;
const safe = s => s.uid === process.getuid() && !(s.mode & 0o022);

function field(line, key) {
  const found = line.split(/\s+/).filter(part => part.startsWith(key + '='));
  return found.length === 1 ? found[0].slice(key.length + 1) : '';
}
function windowKey(line, renderer) {
  const id = field(line, renderer ? 'rendererWindowId' : 'windowId');
  const web = field(line, renderer ? 'rendererWebContentsId' : 'webContentsId');
  return /^[1-9]\d*$/.test(id) && /^[1-9]\d*$/.test(web) ? id + ':' + web : null;
}

export function startupSignals(text, earliest, now) {
  let launch, shown, loaded, host, connected;
  if (!text.endsWith('\n')) return null;
  for (const line of text.split('\n')) {
    const match = /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z) (info|warning|error) (.*)$/.exec(line);
    if (!match) continue;
    const time = Date.parse(match[1]), msg = match[3];
    if (!Number.isFinite(time) || time < earliest || time > now || time < launch) return null;
    if (/^Desktop bootstrap failed|\bConnection for host ID local not found\b|\bshutdown\b|\bApp server utility exited\b/i.test(msg)) return null;
    if (/^\[window-manager\] window (closed|destroyed|closing)\b/.test(msg)) return null;
    if (match[2] !== 'info') continue;
    if (msg.startsWith('Launching app ')) {
      if (launch) return null;
      launch = time;
      continue;
    }
    if (!launch) continue;
    if (/^\[startup\] \[[\d.]+\] Host startup critical-path phases completed\b/.test(msg)) host = true;
    if (/^\[window-manager\] window (ready-to-show|main frame finished load) /.test(msg) &&
        field(msg, 'hostId') === 'local' && field(msg, 'appearance') === 'primary') {
      const key = windowKey(msg, false);
      if (!key || (shown && shown !== key) || (loaded && loaded !== key)) return null;
      if (msg.startsWith('[window-manager] window ready-to-show ')) shown = key;
      else loaded = key;
    }
    if (/^\[electron-message-handler\] remote_connections\.(connection_state_changed|manager_state_set) /.test(msg) &&
        field(msg, 'hostId') === 'local' && field(msg, 'rendererWindowAppearance') === 'primary') {
      const state = field(msg, msg.includes('remote_connections.manager_state_set ') ? 'nextState' : 'state');
      if (state !== 'connected' || field(msg, 'rendererWindowVisible') !== 'true') {
        if (connected) return null;
        continue;
      }
      if (!msg.startsWith('[electron-message-handler] remote_connections.connection_state_changed ')) continue;
      const key = windowKey(msg, true);
      if (!key || (connected && connected !== key)) return null;
      connected = key;
    }
  }
  return host && shown && shown === loaded && shown === connected ? launch + ':' + shown : null;
}

export async function readStartup({ pid, earliest, now, clock = () => now, pause = delay,
  root = join(homedir(), 'Library', 'Logs', 'com.openai.codex') }) {
  if (!/^[1-9]\d*$/.test(pid) || !Number.isFinite(earliest) || !Number.isFinite(now) ||
      earliest > now || now - earliest > STARTUP_MS) return null;
  // The log tree is UTC on the observed build. Include local date for
  // builds using calendar time and both dates on a midnight crossing.
  const dirs = new Set();
  for (const time of [earliest, now]) {
    const date = new Date(time);
    dirs.add(date.toISOString().slice(0, 10).replaceAll('-', '/'));
    dirs.add([date.getFullYear(), date.getMonth() + 1, date.getDate()].map(n => String(n).padStart(2, '0')).join('/'));
  }
  let file, handle;
  try {
    const base = await lstat(root);
    if (!safe(base) || !base.isDirectory() || await realpath(root) !== root) return null;
    for (const day of dirs) {
      const dir = join(root, day);
      const s = await lstat(dir).catch(error => { if (error.code !== 'ENOENT') throw error; });
      if (!s) continue;
      if (!safe(s) || !s.isDirectory() || await realpath(dir) !== dir) return null;
      let count = 0;
      for await (const entry of await opendir(dir)) {
        if (++count > 2048) return null;
        if (LOG.exec(entry.name)?.[1] !== pid) continue;
        if (file || !entry.isFile()) return null;
        file = join(dir, entry.name);
      }
    }
    if (!file || await realpath(file) !== file) return null;
    const original = await lstat(file);
    const eligible = s => safe(s) && s.isFile() && s.nlink === 1 && s.size > 0 && s.size <= MAX_BYTES &&
      s.mtimeMs >= earliest && s.ino === original.ino && s.dev === original.dev;
    if (!eligible(original)) return null;
    handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    // During initialization the log grows in bursts. Retry only an incomplete
    // snapshot of the same file, never failed startup, replacement or shrinkage.
    let size = original.size;
    for (let attempt = 0; attempt < 3; ++attempt) {
      if (attempt) await pause(40);
      const s = await handle.stat();
      if (!eligible(s) || s.size < size || await realpath(file) !== file) return null;
      const bytes = Buffer.alloc(s.size);
      const { bytesRead } = await handle.read(bytes, 0, s.size, 0);
      const after = await handle.stat(), current = await lstat(file);
      if (!eligible(after) || !eligible(current) || after.size < s.size || current.size < after.size) return null;
      size = current.size;
      if (size > s.size || bytesRead !== s.size || bytes[s.size - 1] !== 10) continue;
      if (s.ctimeMs !== after.ctimeMs || s.ctimeMs !== current.ctimeMs) return null;
      // Validate against the end of this read, without admitting future lines.
      const finished = clock();
      if (!Number.isFinite(finished) || finished < now || finished - now > 500) return null;
      const key = startupSignals(bytes.toString('utf8'), Math.max(earliest, finished - STARTUP_MS), finished);
      return key ? s.dev + ':' + s.ino + ':' + key : null;
    }
    return null;
  } catch { return null; }
  finally { await handle?.close().catch(() => {}); }
}
