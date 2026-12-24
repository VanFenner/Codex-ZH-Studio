import { execFile } from 'node:child_process';
import { get } from 'node:http';
import { stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { APPS, BUNDLE_ID, CDP_PORT, HOST, MEDIA_PORT } from './constants.mjs';

const run = promisify(execFile);
const exec = async (bin, args) => (await run(bin, args, {
  encoding: 'utf8', timeout: bin === '/usr/bin/codesign' ? 10000 : 3000, maxBuffer: 64 * 1024
})).stdout.trim();

const helperPath = join(homedir(), '.codex', 'computer-use', 'Codex Computer Use.app', 'Contents',
  'MacOS', 'SkyComputerUseService');
const helperBundle = 'com.openai.sky.CUAService';
const verifiedFiles = new Map();

// On macOS the Computer Use child can inherit the parent's listening FD.
// lsof reports both PIDs, but the lowercase d field identifies the socket.
// Never merge two listeners based on their address or FD number alone.
function listenerRecords(list) {
  const all = [];
  let item;
  for (const line of list.trim().split(/\r?\n/)) {
    const field = line[0], value = line.slice(1);
    if (field === 'p') {
      if (!/^[1-9]\d*$/.test(value) || all.some(r => r.p === value)) return;
      item = { p: value };
      all.push(item);
    } else {
      if (!item || !'Rcuftdn'.includes(field) || !value || Object.hasOwn(item, field)) return;
      item[field] = value;
    }
  }
  if (!all.length || all.some(r => r.n !== HOST + ':' + CDP_PORT ||
      (r.u !== undefined && r.u !== String(process.getuid())) || (r.t && r.t !== 'IPv4'))) return;
  if (all.length === 1) return all;
  if (all.length !== 2) return;
  const main = all.find(r => r.c === 'ChatGPT' || r.c === 'Codex');
  const child = all.find(r => r.c === 'SkyComputerUseService');
  if (!main || !child || child.R !== main.p || !main.u || child.u !== main.u ||
      main.t !== 'IPv4' || child.t !== main.t || !/^\d+$/.test(main.f) || child.f !== main.f ||
      !/^0x[0-9a-f]+$/i.test(main.d) || /^0x0+$/i.test(main.d) || child.d !== main.d) return;
  return [main, child];
}

export function listenerPid(list) {
  return listenerRecords(list)?.[0].p ?? null;
}

export function signatureRequirement(id) {
  return '-R=anchor apple generic and certificate leaf[subject.OU] = "2DC432GLL2" and identifier "' + id + '"';
}

async function verifySignature(command, path, id, pid) {
  let stamp;
  if (command === exec) {
    const s = await stat(path, { bigint: true });
    stamp = [pid, s.dev, s.ino, s.size, s.mtimeNs, s.ctimeNs].join('/');
    if (verifiedFiles.get(path) === stamp) return;
  }
  await command('/usr/bin/codesign', ['--verify', '--strict', signatureRequirement(id), path]);
  if (stamp) verifiedFiles.set(path, stamp);
}

// Never probe a different remote-debugging port, even if a DevToolsActivePort file exists.
export async function verifiedOwner(command = exec) {
  let list;
  try {
    list = await command('/usr/sbin/lsof', ['-nP', '-iTCP:' + CDP_PORT, '-sTCP:LISTEN', '-FpRcuftdn']);
  } catch (e) {
    if (e.code === 1 && !e.stderr?.trim() && !e.stdout?.trim()) return null;
    throw Error('owner check failed');
  }
  const records = listenerRecords(list);
  if (!records) throw Error('unsafe listener');
  for (const [i, { p: pid }] of records.entries()) {
    const path = await command('/bin/ps', ['-ww', '-p', pid, '-o', 'comm=']);
    if (i === 0 ? !APPS.has(path) : path !== helperPath) throw Error('unexpected process');
    const plist = path.slice(0, path.lastIndexOf('/MacOS/')) + '/Info.plist';
    const id = await command('/usr/bin/plutil', ['-extract', 'CFBundleIdentifier', 'raw', '-o', '-', plist]);
    if (id !== (i === 0 ? BUNDLE_ID : helperBundle)) throw Error('unexpected application');
    await verifySignature(command, path, id, pid);
  }
  return records[0].p;
}

export function isUiUrl(value) {
  try {
    const u = new URL(value);
    if (u.username || u.password || u.port) return false;
    const bundled = u.protocol === 'app:' && u.hostname === '-' && u.pathname === '/index.html';
    const frame = u.protocol === 'codex-frame:' && u.hostname === 'prod' &&
      /^\/desktop-frame\/public\/installed\/[\w.-]+\/index\.html$/.test(u.pathname) &&
      u.searchParams.get('desktopFrame') === '1';
    if (!bundled && !frame) return false;
    const hash = decodeURIComponent(u.hash).toLowerCase();
    const routes = [...u.searchParams.getAll('initialRoute'), hash];
    if (u.searchParams.has('window') || routes.some(r =>
      /avatar-overlay|detached-window|mini-window|quick-chat|floating-window|graphics-prewarmer|(?:^|[\/#?=&])(login|oauth|auth|checkout|payment|onboarding|window)(?:[\/#?=&]|$)/i.test(r))) {
      return false;
    }
    return true;
  } catch { return false; }
}

export function isCodexUiTarget(t, mediaPort = MEDIA_PORT) {
  if (t?.type !== 'page' || typeof t.id !== 'string' || !/^[\w-]{1,128}$/.test(t.id)) return false;
  if (!isUiUrl(t.url) || mediaPort === CDP_PORT) return false;
  return t.webSocketDebuggerUrl === 'ws://' + HOST + ':' + CDP_PORT + '/devtools/page/' + t.id;
}

export function listTargets(httpGet = get) {
  return new Promise((resolve, reject) => {
    const req = httpGet({ host: HOST, port: CDP_PORT, path: '/json/list', agent: false,
      signal: AbortSignal.timeout(1800) }, response => {
      if (response.statusCode !== 200) {
        response.destroy();
        return reject(Error('no CDP list'));
      }
      const parts = [];
      let bytes = 0;
      response.on('error', reject);
      response.on('data', part => {
        bytes += part.length;
        if (bytes > 2 * 1024 * 1024) response.destroy(Error('oversized CDP list'));
        else parts.push(part);
      });
      response.on('end', () => {
        try {
          const list = JSON.parse(Buffer.concat(parts).toString('utf8'));
          if (!Array.isArray(list)) throw Error('invalid CDP list');
          // The supervisor revalidates the target before connecting. Keep
          // its type, while dropping titles and unrelated debugger metadata.
          resolve(list.filter(t => isCodexUiTarget(t)).map(({ id, type, url, webSocketDebuggerUrl }) =>
            ({ id, type, url, webSocketDebuggerUrl })));
        } catch { reject(Error('invalid CDP list')); }
      });
    });
    req.on('error', reject);
  });
}

export class CdpClient {
  #socket;
  #next = 0;
  #pending = new Map();
  #events = new Set();
  #opening;
  constructor(url, Socket = globalThis.WebSocket) {
    this.url = url;
    this.Socket = Socket;
  }
  isOpen() { return this.#socket?.readyState === 1; }
  onEvent(fn) {
    this.#events.add(fn);
    return () => this.#events.delete(fn);
  }
  connect(timeout = 5000) {
    if (this.#socket) return Promise.reject(Error('already connected'));
    return new Promise((resolve, reject) => {
      const socket = new this.Socket(this.url);
      this.#socket = socket;
      const timer = setTimeout(() => this.close(), timeout);
      this.#opening = () => { clearTimeout(timer); reject(Error('CDP handshake failed')); };
      socket.addEventListener('open', () => {
        if (this.#socket !== socket) return;
        clearTimeout(timer);
        this.#opening = null;
        resolve(this);
      });
      const ended = () => { if (this.#socket === socket) this.close(); };
      socket.addEventListener('error', ended);
      socket.addEventListener('close', ended);
      socket.addEventListener('message', e => {
        if (this.#socket !== socket) return;
        let msg;
        try { msg = JSON.parse(e.data); } catch { return; }
        if (msg?.method) {
          for (const handler of this.#events) handler(msg.method, msg.params ?? {});
        } else if (this.#pending.has(msg?.id)) {
          const op = this.#pending.get(msg.id);
          clearTimeout(op.timer);
          this.#pending.delete(msg.id);
          if (msg.error) op.reject(Error('CDP request failed: ' + op.method));
          else op.resolve(msg.result);
        }
      });
    });
  }
  send(method, params = {}, timeout = 5000) {
    if (!this.isOpen()) return Promise.reject(Error('CDP offline'));
    const id = ++this.#next;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pending.delete(id);
        reject(Error('CDP timeout: ' + method));
      }, timeout);
      this.#pending.set(id, { resolve, reject, timer, method });
      try { this.#socket.send(JSON.stringify({ id, method, params })); }
      catch (e) {
        clearTimeout(timer);
        this.#pending.delete(id);
        reject(e);
      }
    });
  }
  close() {
    const socket = this.#socket;
    this.#socket = undefined;
    this.#opening?.();
    this.#opening = null;
    for (const op of this.#pending.values()) {
      clearTimeout(op.timer);
      op.reject(Error('CDP disconnected'));
    }
    this.#pending.clear();
    this.#events.clear();
    if (socket && socket.readyState <= 1) {
      try { socket.close(); } catch { /* already closed */ }
    }
  }
}
