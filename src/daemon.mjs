import { appendFileSync, constants, mkdirSync, statSync, watch } from 'node:fs';
import { dirname, join } from 'node:path';
import { LOG_PATH, ROOT } from './constants.mjs';
import { createStore, visibleSettings } from './config.mjs';
import { FolderUnavailable, inspectMedia, mediaChanged, publicMedia, chooseMedia, createMediaService, waifuXFolders } from './media.mjs';
import { createLibrary } from './library.mjs';
import { isCodexUiTarget, verifiedOwner, listTargets, CdpClient } from './cdp.mjs';
import { ASSETS, loadBundle, StudioSession } from './session.mjs';
import { createTokenReader } from './tokens.mjs';
import { localAccounts } from './accounts.mjs';
import { publicError } from './account-policy.mjs';
import { createAccountIndex } from './account-files.mjs';
import { createDesktop } from './desktop.mjs';
import { createColdStart } from './cold-start.mjs';
import { createTransfer } from './transfer.mjs';
import { createCustomPrices } from './custom-prices.mjs';

export function createStudio({
  store = createStore(), picker = chooseMedia, service = createMediaService, bundle = loadBundle(),
  status = () => ({}), changed = () => {}, locations = () => ({}),
  tokens = createTokenReader(), accounts, importPicker, previewImage, diagnose, transferPicker
} = {}) {
  let file = null, choosing = false, last = '';
  let folders = locations();
  const shutdown = new AbortController();
  const media = () => file;
  const library = createLibrary({ store, locations, media, pick: importPicker, preview: previewImage });
  const transfers = createTransfer({ store, library, dialog: transferPicker });
  const local = {};
  const prices = createCustomPrices(store.dir);
  function release(source) {
    reports.delete(source);
  }
  let reports = new WeakMap(), checking;
  const http = service({ current: media, status, accounts });
  let revision = 0;
  const snapshot = () => ({ ...visibleState(), revision });
  function visibleState() {
    const state = store.get();
    return { settings: visibleSettings(state), file: publicMedia(file), missing: !!state.media && !file,
      mediaSources: Object.keys(folders), library: library.overview() };
  }
  function notify() {
    const next = JSON.stringify(visibleState());
    if (next !== last) { last = next; revision++; changed(); }
  }
  function refreshFile() {
    const path = store.get().media;
    try { file = path ? inspectMedia(path, file) : null; }
    catch { file = null; }
  }
  refreshFile();
  last = JSON.stringify(visibleState());
  return {
    snapshot, media, release,
    isSwitching: () => accounts?.isSwitching() ?? false,
    expression: () => bundle(snapshot()),
    refreshAssets(next) { bundle = next; },
    start: () => http.listen(),
    close() {
      shutdown.abort();
      transfers.clear();
      reports = new WeakMap();
      return http.close();
    },
    reload() {
      const previous = store.get().media;
      store.reload();
      library.reload();
      if (previous !== store.get().media) library.invalidate();
      folders = locations();
      refreshFile();
      notify();
    },
    checkMedia() {
      const { media, backdrop } = store.get();
      if (media && backdrop === 'file' && !choosing && mediaChanged(media, file)) {
        refreshFile();
        notify();
      }
    },
    async action(action, payload, active = () => true, source = local) {
      if (shutdown.signal.aborted || !active()) throw Error('session ended');
      switch (action) {
        case 'account': {
          if (!accounts) return publicError(null);
          const { op, ...args } = payload;
          try { return await http.account(op, args, () => !shutdown.signal.aborted && active()); }
          catch (error) { return publicError(error); }
        }
        case 'tokens': {
          if (Object.keys(payload).length) throw Error('no arguments allowed');
          const report = await tokens.read();
          if (shutdown.signal.aborted || !active()) throw Error('session ended');
          const view = prices.attach(report);
          reports.set(source, view);
          return view;
        }
        case 'price': {
          if (accounts?.isSwitching?.()) throw Error('busy');
          return prices.save(reports.get(source), payload);
        }
        case 'doctor':
          if (!diagnose || Object.keys(payload).length) throw Error('unavailable');
          checking ??= Promise.resolve().then(() => diagnose({ store, catalog: library })).finally(() => { checking = null; });
          return checking;
        case 'transfer': {
          if (choosing || accounts?.isSwitching?.()) throw Error('busy');
          choosing = true;
          try {
            const result = await transfers.run(payload, { active, signal: shutdown.signal, source, report: reports.get(source) });
            if (result !== true) return result;
          } catch (error) {
            return { error: error.message === 'suffix' ? 'suffix' : 'invalid' };
          } finally { choosing = false; }
          break;
        }
        case 'patch':
          if (payload.backdrop === 'file' && !file) throw Error('no valid media');
          store.save(payload);
          break;
        case 'retry': {
          if (choosing || Object.keys(payload).length || !store.get().media) throw Error('no selection');
          const next = inspectMedia(store.get().media);
          if (store.get().backdrop !== 'file') store.save({ backdrop: 'file' });
          file = next;
          break;
        }
        case 'library': {
          const modifying = !['page', 'thumb'].includes(payload.op);
          if (modifying && choosing) throw Error('picker busy');
          if (modifying) choosing = true;
          try {
            const result = await library.request(payload, {
              signal: shutdown.signal, active,
              apply(patch, next) {
                if (!active() || shutdown.signal.aborted) throw Error('session ended');
                store.save(patch, next?.path);
                if (next) file = next;
              }
            });
            if (result !== true) return result;
          } finally { if (modifying) choosing = false; }
          break;
        }
        case 'choose': {
          if (choosing) throw Error('picker busy');
          const keys = Object.keys(payload);
          let folder;
          if (keys.length) {
            const { source } = payload;
            if (keys.length !== 1 || keys[0] !== 'source' || typeof source !== 'string' ||
                !Object.hasOwn(folders, source)) throw Error('invalid picker source');
            // The directory may have disappeared or been replaced by a symlink.
            folder = folders[source];
            if (locations()[source] !== folder) throw new FolderUnavailable('media folder unavailable');
          }
          choosing = true;
          let next;
          try { next = await picker(shutdown.signal, folder); }
          finally { choosing = false; }
          if (!next || !active() || shutdown.signal.aborted) return false;
          store.save({ backdrop: 'file' }, next.path);
          file = next;
          try { library.remember(next.path, true); } catch { /* keep the chosen background */ }
          break;
        }
        case 'forget': {
          if (choosing) throw Error('picker busy');
          const path = store.get().media;
          store.save({ backdrop: 'none', rotation: 0 }, null);
          file = null;
          try { library.forget(path); } catch { library.invalidate(); }
          break;
        }
        case 'slice': {
          const current = file;
          if (!current || payload.mediaId !== current.id || store.get().backdrop !== 'file') throw Error('unknown media');
          const bytes = await http.slice(current, payload.offset);
          if (!active() || current !== file) throw Error('media changed');
          return bytes.toString('base64');
        }
        default: throw Error('unsupported request');
      }
      notify();
      return snapshot();
    }
  };
}

export function createSupervisor(studio, {
  owner = verifiedOwner, list = listTargets, connect = url => new CdpClient(url),
  session = client => new StudioSession(client, studio), report = () => {}, coldStart
} = {}) {
  const sessions = new Map();
  let pid = null, stopped = false, progress, previous;
  const count = () => [...sessions.values()].filter(s => s.installed).length;
  function note(code) {
    if (code !== previous) { previous = code; report(code); }
  }
  async function drop(id) {
    const item = sessions.get(id);
    sessions.delete(id);
    if (item) await item.stop();
  }
  async function clear() { await Promise.allSettled([...sessions.keys()].map(drop)); }
  async function scan() {
    if (studio.isSwitching?.()) return;
    try {
      const current = await owner();
      if (stopped || studio.isSwitching?.()) return;
      if (current !== pid) { await clear(); pid = current; }
      const active = () => !stopped && !studio.isSwitching?.();
      if (!active()) return;
      const message = await coldStart?.(current, active);
      if (!active()) return;
      if (!current) { note(message || '等待 Codex 手动开启 9224'); return; }
      const targets = (await list()).filter(t => isCodexUiTarget(t));
      if (stopped) return;
      const ids = new Set(targets.map(t => t.id));
      for (const [id, s] of sessions) if (!ids.has(id) || !s.client.isOpen()) await drop(id);
      if (targets.some(t => !sessions.has(t.id)) && await owner() !== pid) {
        throw Error('listener changed');
      }
      let failed = 0;
      for (const t of targets) {
        if (stopped) return;
        try {
          if (!sessions.has(t.id)) {
            const client = connect(t.webSocketDebuggerUrl);
            const s = session(client);
            sessions.set(t.id, s);
            await client.connect();
            if (stopped) return;
            await s.start();
          } else await sessions.get(t.id).refresh();
        } catch {
          failed++;
          await drop(t.id);
        }
      }
      const total = count();
      if (total) {
        if (active()) coldStart?.mounted?.(current);
        note('已连接主窗口 ' + total);
      }
      else if (failed) note('候选窗口连接或隔离环境初始化失败');
      else if (targets.length) note('等待主界面 DOM 就绪');
      else note('未发现允许的 Codex 页面');
    } catch {
      await clear();
      note('监听身份或 CDP 协议检查未通过，暂停连接');
    }
  }
  return {
    count,
    tick() {
      if (stopped) return Promise.resolve();
      if (!progress) progress = scan().finally(() => { progress = null; });
      return progress;
    },
    update(rebuild = false) {
      return Promise.allSettled([...sessions.values()].map(s => rebuild ? s.refresh(true) : s.update()));
    },
    async close() {
      stopped = true;
      await progress;
      await clear();
    }
  };
}

export function watchAssets(root, reload, onError, pollMs = 2000) {
  const watchers = [], timers = new Map(), polls = [];
  function stop() {
    for (const timer of timers.values()) clearTimeout(timer);
    for (const poll of polls) clearInterval(poll);
    for (const w of watchers) w.close();
  }
  try {
    for (const [dir, names] of [
      ['src', ASSETS],
      ['dict', ['config.json', 'library.json']]
    ]) {
      const stamp = () => names.map(name => {
        const s = statSync(join(root, dir, name), { bigint: true, throwIfNoEntry: false });
        return s ? [s.ino, s.size, s.mtimeNs, s.ctimeNs].join('/') : '-';
      }).join('|');
      let seen = stamp();
      const scan = () => {
        try {
          const current = stamp();
          if (current === seen) return;
          seen = current;
          reload(dir);
        } catch { onError(); }
      };
      // macOS can coalesce or omit rename events. Check only the fixed list,
      // even when the watcher cannot provide a filename.
      polls.push(setInterval(scan, pollMs));
      const watcher = watch(join(root, dir), (_event, name) => {
        if (name && !names.includes(String(name))) return;
        clearTimeout(timers.get(dir));
        timers.set(dir, setTimeout(scan, 180));
      });
      watcher.on('error', onError);
      watchers.push(watcher);
    }
    return stop;
  } catch (e) { stop(); throw e; }
}

export function createReporter(path = LOG_PATH, terminal = process.stdout.isTTY) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const flag = constants.O_WRONLY | constants.O_CREAT | constants.O_APPEND | constants.O_NOFOLLOW;
  return line => {
    const record = new Date().toISOString() + ' ' + line;
    if (terminal) console.log(record);
    try { appendFileSync(path, record + '\n', { flag, mode: 0o600 }); }
    catch { if (terminal) console.error('日志路径不可写'); }
  };
}

export async function runDaemon({ auto = false } = {}) {
  const report = createReporter();
  let supervisor;
  const studio = createStudio({
    accounts: localAccounts(),
    diagnose: async options => {
      const { localDiagnostics } = await import('./diagnostics.mjs');
      return localDiagnostics({ ...options, pid: process.pid });
    },
    locations: waifuXFolders,
    changed: () => void supervisor.update(),
    status: () => ({ running: true, windows: supervisor.count() })
  });
  const coldStart = auto ? createColdStart({
    desktop: createDesktop(), acquire: createAccountIndex(join(ROOT, 'dict')).acquire
  }) : undefined;
  supervisor = createSupervisor(studio, { report, coldStart });
  await studio.start();
  let stopWatch;
  try {
    stopWatch = watchAssets(ROOT, dir => {
      if (dir === 'src') {
        studio.refreshAssets(loadBundle());
        void supervisor.update(true);
      } else studio.reload();
    }, () => report('配置或资源无法重新载入'));
  } catch (e) { await studio.close(); throw e; }
  report('本地媒体服务已就绪 127.0.0.1:9225');
  // Look for a newly opened client at Agy's two-second cadence only while
  // waiting for an auto mount. Don't increase polling in normal use.
  let ticker, stopping = false;
  async function poll() {
    await supervisor.tick();
    if (!stopping) ticker = setTimeout(poll, auto && !supervisor.count() ? 2000 : 3500);
  }
  const files = setInterval(() => { if (supervisor.count()) studio.checkMedia(); }, 12000);
  const stop = async () => {
    stopping = true;
    clearTimeout(ticker);
    clearInterval(files);
    stopWatch();
    await Promise.allSettled([supervisor.close(), studio.close()]);
    report('已停止增强服务，Codex 仍由用户管理');
  };
  function finish() {
    if (stopping) return;
    stopping = true;
    void stop();
  }
  process.once('SIGTERM', finish);
  process.once('SIGINT', finish);
  await poll();
  return { stop, count: supervisor.count };
}
