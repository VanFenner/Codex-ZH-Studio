import { constants as fs, closeSync, fstatSync, lstatSync, openSync, readSync, realpathSync } from 'node:fs';
import { open } from 'node:fs/promises';
import { basename, extname, join, resolve } from 'node:path';
import { homedir } from 'node:os';
import { createServer, request } from 'node:http';
import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { HOST, MEDIA_PORT } from './constants.mjs';
import { serveAccount, requestAccount } from './account-api.mjs';

const flags = fs.O_RDONLY | fs.O_NOFOLLOW | fs.O_NONBLOCK;
const formats = {
  '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png',
  '.gif': 'image/gif', '.webp': 'image/webp', '.mp4': 'video/mp4',
  '.m4v': 'video/mp4', '.mov': 'video/quicktime', '.webm': 'video/webm'
};
const starts = (buf, bytes) => buf.subarray(0, bytes.length).equals(Buffer.from(bytes));
export function mediaKind(path) {
  return formats[extname(path).toLowerCase()]?.split('/')[0];
}
function hasSignature(type, b) {
  switch (type) {
    case 'image/jpeg': return starts(b, [255, 216, 255]);
    case 'image/png': return starts(b, [137, 80, 78, 71, 13, 10, 26, 10]);
    case 'image/webp': return starts(b, 'RIFF') && b.toString('ascii', 8, 12) === 'WEBP';
    case 'image/gif': return starts(b, 'GIF87a') || starts(b, 'GIF89a');
    case 'video/webm': return starts(b, [26, 69, 223, 163]);
    case 'video/mp4':
    case 'video/quicktime': return b.toString('ascii', 4, 8) === 'ftyp';
    default: return false;
  }
}
const stamp = s => [s.dev, s.ino, s.size, s.mtimeMs, s.ctimeMs].join('/');

export class UnsupportedMedia extends Error {}
export class FolderUnavailable extends Error {}

export function mediaChanged(path, file) {
  try {
    const stat = lstatSync(path);
    return stat.isFile() ? stamp(stat) !== file?.fingerprint : !!file;
  } catch { return !!file; }
}

export function inspectMedia(path, previous) {
  if (typeof path !== 'string' || !path || /[\0\r\n]/.test(path)) throw Error('invalid file');
  const file = resolve(path);
  const type = formats[extname(file).toLowerCase()];
  if (!type || !lstatSync(file).isFile()) throw new UnsupportedMedia('unsupported file');
  const canonical = realpathSync(file);
  const fd = openSync(canonical, flags);
  try {
    const stat = fstatSync(fd);
    const head = Buffer.alloc(16);
    if (!stat.isFile() || readSync(fd, head, 0, head.length, 0) !== head.length || !hasSignature(type, head)) {
      throw new UnsupportedMedia('media signature mismatch');
    }
    const fingerprint = stamp(stat);
    if (previous?.path === canonical && previous.fingerprint === fingerprint) return previous;
    return Object.freeze({
      path: canonical, id: randomUUID(), name: basename(canonical), type,
      size: stat.size, fingerprint, kind: type.split('/')[0]
    });
  } finally { closeSync(fd); }
}

export function publicMedia(file) {
  if (!file) return null;
  const { id, name, type, size, kind } = file;
  return { id, name, type, size, kind };
}

// Resolve only known locations. Never list or open a file on discovery.
const waifuXChildren = { wallpapers: 'Wallpapers', videos: 'Media', covers: 'Covers', screensaver: 'ScreenSaverMedia' };
export function waifuXFolders(home = homedir()) {
  const root = join(home, 'Library', 'Application Support', 'WaifuX');
  function directory(path) {
    try { return lstatSync(path).isDirectory(); } catch { return false; }
  }
  if (!directory(root)) return {};
  const folders = { waifux: root };
  for (const [key, name] of Object.entries(waifuXChildren)) {
    const path = join(root, name);
    if (directory(path)) folders[key] = path;
  }
  return folders;
}

export const PICK_FILE = `
function run(argv) {
  const app = Application.currentApplication();
  app.includeStandardAdditions = true;
  const options = {withPrompt:'选择 Codex 背景图片或视频', ofType:['public.image', 'public.movie', 'org.webmproject.webm', 'webm']};
  if (argv.length) options.defaultLocation = Path(argv[0]);
  try {
    app.activate();
    return app.chooseFile(options).toString();
  } catch (err) {
    if (err.errorNumber === -128) return '';
    throw err;
  }
}`;

export async function chooseMedia(signal, folder, run = promisify(execFile)) {
  const args = ['-l', 'JavaScript', '-e', PICK_FILE];
  if (folder) args.push(folder);
  const { stdout } = await run('/usr/bin/osascript', args, { timeout: 120000, maxBuffer: 16384, signal });
  const path = stdout.replace(/\r?\n$/, '');
  return path ? inspectMedia(path) : null;
}

// null means an ordinary full response. false means a malformed or unsatisfiable range.
export function rangeFor(value, size) {
  if (value === undefined) return null;
  const m = /^bytes=(\d*)-(\d*)$/i.exec(value);
  if (!m || (!m[1] && !m[2]) || !size) return false;
  const a = Number(m[1]), b = Number(m[2]);
  if (!Number.isSafeInteger(a) || !Number.isSafeInteger(b)) return false;
  const start = m[1] ? a : Math.max(0, size - b);
  const end = m[1] && m[2] ? Math.min(b, size - 1) : size - 1;
  return start <= end ? { start, end } : false;
}

export function mediaHandler({ current, bearer, status = () => ({}), accounts, tickets }) {
  const expected = Buffer.from('Bearer ' + bearer);
  return async function serve(req, res) {
    const send = code => res.writeHead(code).end();
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
    const auth = Buffer.from(req.headers.authorization ?? '');
    if (req.headers.host !== HOST + ':' + MEDIA_PORT || req.headers.origin !== undefined ||
        auth.length !== expected.length || !timingSafeEqual(auth, expected)) return send(403);
    if (req.url.startsWith('/accounts/')) {
      const active = tickets ? tickets.get(req.headers['x-studio-request']) : () => true;
      if (!active) return send(403);
      tickets?.delete(req.headers['x-studio-request']);
      return serveAccount(req, res, accounts, active);
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') return send(405);
    if (req.url === '/v1/status') {
      const message = JSON.stringify(status());
      res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(message) });
      return res.end(req.method === 'GET' ? message : undefined);
    }
    const file = current();
    if (!file || req.url !== '/v1/media/' + file.id) return send(404);
    const range = rangeFor(req.headers.range, file.size);
    res.setHeader('Accept-Ranges', 'bytes');
    if (range === false) {
      res.setHeader('Content-Range', 'bytes */' + file.size);
      return send(416);
    }
    let handle;
    try {
      handle = await open(file.path, flags);
      if (stamp(await handle.stat()) !== file.fingerprint || current()?.id !== file.id) return send(409);
      if (res.destroyed) return;
      const { start, end } = range ?? { start: 0, end: file.size - 1 };
      if (range) res.setHeader('Content-Range', 'bytes ' + start + '-' + end + '/' + file.size);
      res.writeHead(range ? 206 : 200, { 'Content-Type': file.type, 'Content-Length': end - start + 1 });
      if (req.method === 'HEAD') return res.end();
      const stream = handle.createReadStream({ start, end, autoClose: true });
      handle = null;
      stream.on('error', () => res.destroy());
      res.once('close', () => stream.destroy());
      stream.pipe(res);
    } catch {
      if (res.headersSent) res.destroy();
      else send(404);
    } finally { await handle?.close().catch(() => {}); }
  };
}

export const CHUNK = 512 * 1024;
// Integration fixtures use a private Unix socket and never occupy a TCP port.
export function createMediaService({ current, status, socketPath, accounts }) {
  const bearer = randomBytes(32).toString('hex');
  const tickets = new Map();
  const server = createServer(mediaHandler({ current, bearer, status, accounts, tickets }));
  server.headersTimeout = 5000;
  server.requestTimeout = 10000;
  server.keepAliveTimeout = 2000;

  // The capability stays on the Node side. Never include it in a renderer URL.
  function slice(file, offset, length = CHUNK) {
    if (!Number.isSafeInteger(offset) || offset < 0 || offset >= file.size ||
        !Number.isSafeInteger(length) || length <= 0 || length > CHUNK) throw Error('invalid offset');
    const end = Math.min(file.size, offset + length) - 1;
    return new Promise((resolve, reject) => {
      const req = request({
        host: HOST, port: MEDIA_PORT, socketPath, agent: false, path: '/v1/media/' + file.id,
        headers: { Host: HOST + ':' + MEDIA_PORT, Authorization: 'Bearer ' + bearer, Range: 'bytes=' + offset + '-' + end },
        signal: AbortSignal.timeout(5000)
      }, res => {
        const parts = [];
        if (res.statusCode !== 206 || Number(res.headers['content-length']) !== end - offset + 1 ||
            res.headers['content-range'] !== 'bytes ' + offset + '-' + end + '/' + file.size) {
          res.destroy();
          return reject(Error('media changed'));
        }
        res.on('data', data => parts.push(data));
        res.on('error', reject);
        res.on('end', () => resolve(Buffer.concat(parts)));
      });
      req.on('error', reject);
      req.end();
    });
  }
  return {
    slice,
    async account(op, args, active) {
      const ticket = randomUUID();
      tickets.set(ticket, active);
      try { return await requestAccount({ socketPath, bearer, ticket }, op, args); }
      finally { tickets.delete(ticket); }
    },
    listen: () => new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(socketPath ? { path: socketPath } : { port: MEDIA_PORT, host: HOST }, () => {
        server.off('error', reject);
        resolve();
      });
    }),
    close: () => new Promise(resolve => {
      server.close(resolve);
      server.closeAllConnections();
    })
  };
}
