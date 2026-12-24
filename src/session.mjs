import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Script } from 'node:vm';
import { ROOT, WORLD, SLOT, BINDING } from './constants.mjs';
import { isUiUrl } from './cdp.mjs';
import { inspectMedia, FolderUnavailable, UnsupportedMedia } from './media.mjs';
import { SettingsChanged } from './config.mjs';

export const ASSETS = ['injector.js', 'transport.js', 'panel.css', 'surface.css', 'tools.js',
  'account-panel.js', 'gallery.js', 'appearance.js', 'effects.js', 'insights.js', 'maintenance.js'];

function mainSurface() {
  const root = document.getElementById('root');
  if (!root || window.top !== window || !root.querySelector('main[data-app-shell-main-surface]')) return false;
  if (document.querySelector('input[type=password], [data-avatar-overlay]')) return false;
  return !!root.querySelector('header[data-app-shell-titlebar], aside.app-shell-left-panel, [data-composer-surface-variant]');
}

export const GUARD = '(' + isUiUrl + ')(location.href) && (' + mainSurface + ')()';
const slot = 'globalThis.' + SLOT;

export function loadBundle(dir = join(ROOT, 'src')) {
  const [inject, transport, panel, surface, ...modules] = ASSETS.map(name => readFileSync(join(dir, name), 'utf8'));
  const styles = JSON.stringify({ panel, surface });
  const build = snapshot => [
    '(() => { "use strict"; if (!(' + GUARD + ')) return false;',
    'const saved = ' + slot + '?.destroy();', transport, ...modules, inject,
    'const link = createStudioTransport(globalThis.' + BINDING + ');',
    slot + ' = mountStudio(' + JSON.stringify(snapshot) + ', link, ' + styles + ', saved);',
    'return true; })()'
  ].join('\n');
  // Compile without executing. A partially saved asset must not evict the
  // last usable bundle while an editor is still writing it.
  new Script(build({ settings: {}, file: null }), { filename: 'studio-renderer' });
  return build;
}

export function parseAction(raw) {
  if (typeof raw !== 'string' || raw.length > 2048) return;
  let msg;
  try { msg = JSON.parse(raw); } catch { return; }
  if (!Number.isSafeInteger(msg?.id) || msg.id < 1 ||
      !['choose', 'patch', 'forget', 'slice', 'open', 'tokens', 'account', 'library', 'retry',
        'doctor', 'transfer', 'remount', 'price'].includes(msg.action) ||
      !msg.payload || typeof msg.payload !== 'object' || Array.isArray(msg.payload)) return;
  return msg;
}

function readOnly({ action, payload }) {
  return ['slice', 'tokens', 'doctor'].includes(action) ||
    (action === 'library' && ['thumb', 'page'].includes(payload.op));
}

export class StudioSession {
  #ctx;
  #frame;
  #off;
  #timer;
  #mountEpoch = 0;
  #source;
  #refreshing = Promise.resolve();
  #stopped = false;
  #pending = new Set();
  #installed = false;
  constructor(client, studio) {
    this.client = client;
    this.studio = studio;
  }
  get installed() { return this.#installed; }
  #release() {
    this.#pending.clear();
    if (this.#source) this.studio.release?.(this.#source);
    this.#source = undefined;
  }
  async start() {
    this.#off = this.client.onEvent((method, params) => this.#event(method, params));
    await this.client.send('Page.enable');
    await this.client.send('Runtime.enable');
    await this.client.send('Runtime.addBinding', { name: BINDING, executionContextName: WORLD });
    await this.refresh();
  }
  #event(method, p) {
    if (this.#stopped) return;
    if (method === 'Runtime.bindingCalled' && p.name === BINDING &&
        p.executionContextId === this.#ctx && this.#installed) {
      const message = parseAction(p.payload);
      if (message) {
        const remount = message.action === 'remount';
        // Reserve a control slot at the read limit. Once accepted, block
        // new writes until this mount is replaced or the request fails.
        if ((this.#pending.size >= 8 && !remount) ||
            [...this.#pending].some(p => p.action === 'remount' || (remount && !readOnly(p)))) {
          void this.#reply(this.#ctx, message.id, false).catch(() => {});
          return;
        }
        this.#pending.add(message);
        this.#accept(message).catch(() => {}).finally(() => this.#pending.delete(message));
      }
      return;
    }
    const navigated = method === 'Page.frameNavigated' && p.frame && !p.frame.parentId;
    const route = method === 'Page.navigatedWithinDocument' && p.frameId === this.#frame;
    const ready = method === 'Runtime.executionContextCreated' &&
      p.context?.auxData?.isDefault === true && p.context.auxData.frameId === this.#frame;
    const lost = method === 'Runtime.executionContextsCleared' ||
      (method === 'Runtime.executionContextDestroyed' && p.executionContextId === this.#ctx);
    if (lost || navigated) {
      this.#release();
      this.#mountEpoch++;
      this.#ctx = null;
      this.#installed = false;
    } else if (route && p.url && !isUiUrl(p.url)) {
      void this.#remove();
    }
    // History events and creation of the default world only debounce the
    // next probe. Neither invalidates requests in a surviving isolated world.
    if (navigated || route || ready || lost) {
      clearTimeout(this.#timer);
      this.#timer = setTimeout(() => this.refresh().catch(() => {}), 250);
    }
  }
  async #eval(expression, contextId = this.#ctx, returnByValue = true) {
    if (!contextId) throw Error('no context');
    const result = await this.client.send('Runtime.evaluate', {
      expression, contextId, returnByValue, silent: true, awaitPromise: false
    });
    if (result.exceptionDetails) throw Error('renderer rejected operation');
    return returnByValue ? result.result?.value : result.result?.objectId;
  }
  refresh(force = false) {
    const run = async () => {
      if (this.#stopped) return;
      let version = this.#mountEpoch;
      const current = () => !this.#stopped && this.#mountEpoch === version;
      const { frameTree } = await this.client.send('Page.getFrameTree');
      if (!current()) return;
      const frame = frameTree.frame;
      this.#frame = frame.id;
      if (frame.parentId || !isUiUrl(frame.url)) return this.#remove();
      const { executionContextId } = await this.client.send('Page.createIsolatedWorld', {
        frameId: frame.id, worldName: WORLD
      });
      if (!current()) return;
      if (this.#ctx !== executionContextId) {
        this.#release();
        this.#installed = false;
      }
      this.#ctx = executionContextId;
      const allowed = await this.#eval(GUARD);
      if (!current()) return;
      if (!allowed) return this.#remove();
      if (this.#installed && !force && await this.#eval(slot + '?.alive()')) return;
      if (!current()) return;
      // The renderer restarts its serial at 1 on each mount, even when the
      // numeric executionContextId survives a hot reload.
      version = ++this.#mountEpoch;
      this.#release();
      this.#source = {};
      this.#installed = true;
      try {
        const ok = await this.#eval(this.studio.expression());
        if (current()) this.#installed = !!ok;
      } catch (err) { if (current()) this.#installed = false; throw err; }
    };
    this.#refreshing = this.#refreshing.then(run, run);
    return this.#refreshing;
  }
  async update() {
    if (this.#installed) {
      const state = this.studio.snapshot();
      await this.#eval('(' + GUARD + ') && ' + slot + '?.update(' + JSON.stringify(state) + ')');
    }
  }
  #reply(ctx, id, ok, value = null) {
    return this.#eval(slot + '?.receive(' + id + ',' + ok + ',' + JSON.stringify(value ?? null) + ')', ctx);
  }
  async #accept({ id, action, payload }) {
    const ctx = this.#ctx, epoch = this.#mountEpoch;
    const active = () => !this.#stopped && this.client.isOpen() && this.#installed && this.#ctx === ctx && epoch === this.#mountEpoch;
    let value = null, ok = false;
    try {
      if (!await this.#eval(GUARD, ctx) || !active()) throw Error('inactive');
      if (action === 'remount') {
        if (payload.confirm !== true || Object.keys(payload).length !== 1 ||
            this.studio.isSwitching?.()) throw Error('busy');
        value = true;
      } else if (action === 'open') {
        const file = this.studio.media();
        if (!file || file.id !== payload.mediaId || this.studio.snapshot().settings.backdrop !== 'file') {
          throw Error('missing media');
        }
        const objectId = await this.#eval(slot + '?.input(' + JSON.stringify(file.id) + ')', ctx, false);
        if (!objectId) throw Error('no file input');
        try {
          if (!active() || this.studio.media() !== file || inspectMedia(file.path, file) !== file) throw Error('stale media');
          await this.client.send('DOM.setFileInputFiles', { objectId, files: [file.path] });
        } finally { await this.client.send('Runtime.releaseObject', { objectId }).catch(() => {}); }
      } else {
        value = await this.studio.action(action, payload, active, this.#source);
      }
      ok = true;
    } catch (error) {
      // Return only fixed categories, never the native exception or path.
      if (error instanceof SettingsChanged && ['patch', 'library', 'choose', 'forget', 'retry'].includes(action)) {
        value = { error: 'settingsChanged' };
        ok = true;
      }
      if (action === 'choose' && (error instanceof FolderUnavailable || error instanceof UnsupportedMedia)) {
        value = { error: error instanceof FolderUnavailable ? 'folderUnavailable' : 'unsupportedMedia' };
        ok = true;
      }
    }
    if (active()) await this.#reply(ctx, id, ok, ok ? value : null);
    if (ok && action === 'remount' && active() && !this.studio.isSwitching?.()) {
      await this.refresh(true);
    }
  }
  async #remove() {
    this.#release();
    this.#mountEpoch++;
    this.#installed = false;
    if (this.#ctx && this.client.isOpen()) {
      await this.#eval(slot + '?.destroy(); delete ' + slot).catch(() => {});
    }
  }
  async stop() {
    this.#stopped = true;
    clearTimeout(this.#timer);
    this.#off?.();
    await this.#remove();
    if (this.client.isOpen()) await this.client.send('Runtime.removeBinding', { name: BINDING }, 1000).catch(() => {});
    this.client.close();
  }
}
