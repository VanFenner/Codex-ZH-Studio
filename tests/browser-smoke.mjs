// Optional macOS smoke test. Only the disposable browser child has a CDP pipe.
// The production listener verifier and the user's browser are never involved.
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, realpathSync, existsSync, readFileSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { createStore } from '../src/config.mjs';
import { inspectMedia, createMediaService, waifuXFolders } from '../src/media.mjs';
import { StudioSession, GUARD } from '../src/session.mjs';
import { createStudio } from '../src/daemon.mjs';
import { createTokenReader } from '../src/tokens.mjs';
import { WORLD, SLOT } from '../src/constants.mjs';
import { fail } from '../src/account-policy.mjs';
import { createAccounts } from '../src/accounts.mjs';
import { mockAccounts, mockLogin } from './account-fixtures.mjs';

const chrome = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const ffmpeg = ['/opt/homebrew/bin/ffmpeg', '/usr/local/bin/ffmpeg'].find(file => existsSync(file));

function browserPipe(dir) {
  const proc = spawn(chrome, [
    '--headless', '--remote-debugging-pipe', '--user-data-dir=' + join(dir, 'mock-profile'),
    '--disable-background-networking', '--disable-sync', '--no-default-browser-check',
    '--use-mock-keychain', '--password-store=basic', '--no-first-run', '--disable-component-update',
    '--disable-extensions', '--host-resolver-rules=MAP * ~NOTFOUND', '--window-size=1220,800', 'about:blank'
  ], { cwd: dir, env: { HOME: dir, TMPDIR: dir, PATH: '/bin:/usr/bin', LANG: 'en_US.UTF-8' },
    stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'] });
  let serial = 0, raw = '';
  const pending = new Map();
  const events = new Set();
  const exited = new Promise(resolve => proc.once('exit', resolve));
  proc.stdio[4].setEncoding('utf8');
  proc.stdio[4].on('data', data => {
    raw += data;
    let i;
    while ((i = raw.indexOf('\0')) >= 0) {
      const msg = JSON.parse(raw.slice(0, i));
      raw = raw.slice(i + 1);
      const op = pending.get(msg.id);
      if (op) {
        pending.delete(msg.id);
        clearTimeout(op.timer);
        if (msg.error) op.reject(Error(op.method + ' ' + msg.error.message));
        else op.resolve(msg.result);
      } else if (msg.method) {
        for (const f of events) f(msg);
      }
    }
  });
  function send(method, params = {}, sessionId) {
    return new Promise((resolve, reject) => {
      const id = ++serial;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(Error('timeout on ' + method));
      }, 9000);
      pending.set(id, { resolve, reject, timer, method });
      proc.stdio[3].write(JSON.stringify({ id, method, params, sessionId }) + '\0');
    });
  }
  return { send, events, async end() {
    if (proc.exitCode === null) {
      await send('Browser.close').catch(() => {});
      proc.stdio[3].end();
      await exited;
    }
  } };
}

async function eventually(fn, desc, attempts = 80) {
  for (let i = 0; i < attempts; i++) {
    if (await fn()) return;
    await delay(100);
  }
  throw Error('Timed out: ' + desc);
}

async function smoke(dir) {
  assert.ok(ffmpeg && existsSync(chrome), 'Requires local Chrome and FFmpeg');
  const regular = join(dir, '4k.mp4'), fragmented = join(dir, 'fragments.mp4');
  const png = join(dir, 'picture.png');
  const broken = join(dir, 'broken.webm');
  writeFileSync(broken, Buffer.from([26, 69, 223, 163, ...Array(60).fill(0)]));
  const large = join(dir, '4K 壁纸.png');
  function ff(...args) {
    execFileSync(ffmpeg, ['-hide_banner', '-loglevel', 'error', ...args], { cwd: dir });
  }
  ff('-f', 'lavfi', '-i', 'testsrc2=size=3840x2160:rate=12', '-t', '2', '-an',
    '-c:v', 'libx264', '-threads', '3', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p',
    '-g', '6', '-crf', '25', '-movflags', '+faststart', regular);
  ff('-i', regular, '-c:v', 'copy', '-an', '-movflags', '+frag_keyframe+empty_moov+default_base_moof', fragmented);
  ff('-i', regular, '-frames:v', '1', png);
  ff('-i', regular, '-frames:v', '1', '-compression_level', '0', large);
  assert.ok(inspectMedia(large).size > 4 * 1024 * 1024);
  const path = join(dir, 'fixture.html');
  writeFileSync(path, `<!DOCTYPE html><html lang="en" data-theme="dark">
    <meta charset="utf-8"><meta http-equiv="Content-Security-Policy"
    content="default-src 'none'; style-src 'unsafe-inline'; img-src blob:; media-src blob:; connect-src 'none'">
    <style>
      html,body,#root,[data-app-shell-frame] { height:100%; margin:0 }
      .macos-window-backdrop { position:fixed; inset:0; z-index:-1; background:rgb(232,235,239) }
      [data-app-shell-frame] { position:relative; background:linear-gradient(#eee,#ddd),rgba(239,241,245,.85) }
      header, [data-app-shell-surface-backing] { background:linear-gradient(red,blue),red }
      [data-app-shell-surface-backing] { position:absolute; inset:0 0 0 260px; pointer-events:none }
      [data-app-shell-surface-backing]::before { content:""; position:absolute; inset:0; background:#eff1f5 }
      .thread-scroll-container { position:absolute; inset:0; pointer-events:none }
    </style>
    <body><div class="macos-window-backdrop"></div><div id="root">
    <div data-app-shell-frame data-app-shell-page-surface><header data-app-shell-titlebar>
    <button id="settings" title="Open settings" aria-label="Settings">  Settings  </button>
    <button id="custom">Preview options</button><button id="timed">2 hours ago</button>
    <button id="reverse">搜索</button><input type="search" id="find" placeholder="Search...">
    </header>
    <aside class="app-shell-left-panel"></aside><main data-app-shell-main-surface>
    <div class="thread-scroll-container">Do not touch this text.</div>
    <div data-turn-key="t"><p data-markdown-text-style="assistant-message">Settings</p>
    <div data-user-message-bubble>Mock user</div>
    <pre><code>Settings</code></pre><button>Top secret phrase</button></div>
    <div class="monaco-editor"><button>Settings</button></div>
    <div class="xterm"><button>Settings</button></div>
    <div class="view-lines"><button>Settings</button></div>
    <button contenteditable="true">Settings</button><button data-thread-title>Settings</button>
    <div data-composer-surface-variant="a" data-composer-radius-variant="a"></div>
    <div role="menu"><button role="menuitem" id="dynamic">New chat</button></div>
    <div role="dialog"><h2>Appearance</h2></div>
    </main><div data-app-shell-surface-backing></div></div></div>
    <dialog></dialog><div role="dialog" id="portal"></div><div role="menu" id="popup"></div>
    <div data-menu-overlay-surface></div></body></html>`);
  const url = pathToFileURL(path).href;
  const pipe = browserPipe(dir);
  let session, studio;
  try {
    const { targetId } = await pipe.send('Target.createTarget', { url });
    const { sessionId } = await pipe.send('Target.attachToTarget', { targetId, flatten: true });
    const command = (method, params) => pipe.send(method, params, sessionId);
    await command('Page.bringToFront');
    await eventually(async () => (await command('Page.getFrameTree')).frameTree.frame.url === url, 'local fixture');
    // A desktop composer sees a closed shadow tree's host, not the internal
    // input. Model its capture-phase type-to-compose behaviour before mounting.
    const installComposer = await command('Runtime.evaluate', { expression: `(() => {
      window.fixtureComposer = { redirected: 0 };
      window.addEventListener('keydown', event => {
        if (event.defaultPrevented || event.isComposing || event.ctrlKey || event.metaKey ||
            event.key.length !== 1 || event.key === ' ') return;
        const editable = event.composedPath().some(el => el instanceof HTMLElement &&
          (el.isContentEditable || el.matches('input, textarea, select') ||
           el.closest('[data-codex-character-input-boundary]')));
        if (!editable) {
          event.preventDefault();
          window.fixtureComposer.redirected++;
        }
      }, true);
    })()` });
    assert.equal(installComposer.exceptionDetails, undefined);
    const fakeUrl = 'app://-/index.html';
    let contextId, nativeOpens = 0, chunks = 0;
    const client = {
      async send(method, params = {}) {
        if (method === 'Runtime.evaluate' && params.expression.includes(GUARD)) {
          params = { ...params, expression: params.expression.replace(GUARD,
            GUARD.replace('(location.href)', '(' + JSON.stringify(fakeUrl) + ')')) };
        }
        if (method === 'DOM.setFileInputFiles') {
          assert.equal(params.files.length, 1);
          assert.ok([regular, fragmented, png, large, broken, join(dir, 'Library', 'Application Support',
            'WaifuX', 'Media', '02 山海.mp4')].includes(params.files[0]));
          nativeOpens++;
        }
        const response = await command(method, params);
        if (method === 'Page.getFrameTree') {
          assert.equal(response.frameTree.frame.url, url);
          response.frameTree.frame.url = fakeUrl;
        }
        if (method === 'Page.createIsolatedWorld' && params.worldName === WORLD) contextId = response.executionContextId;
        if (method === 'Runtime.evaluate' && response.exceptionDetails) {
          throw Error(response.exceptionDetails.exception?.description ?? 'fixture script error');
        }
        return response;
      },
      onEvent(handler) {
        const f = msg => { if (msg.sessionId === sessionId) handler(msg.method, msg.params); };
        pipe.events.add(f);
        return () => pipe.events.delete(f);
      },
      isOpen: () => true, close() {}
    };
    const store = createStore(join(dir, 'dict'));
    store.save({ backdrop: 'tide', pauseOnBlur: false, particles: true });
    const service = opts => {
      const http = createMediaService({ ...opts, socketPath: join(dir, 'media.sock') });
      return { ...http, slice(...args) { chunks++; return http.slice(...args); } };
    };
    let fileToPick = null, imports = [];
    const requestedFolders = [];
    const library = join(dir, 'Library', 'Application Support', 'WaifuX');
    for (const folder of ['Wallpapers', 'Media', 'Covers', 'ScreenSaverMedia']) {
      mkdirSync(join(library, folder), { recursive: true });
    }
    mkdirSync(join(dir, 'sessions'));
    mkdirSync(join(dir, 'archived_sessions'));
    const sample = (id, model, total) => [
      { type: 'session_meta', payload: { id } },
      { type: 'turn_context', payload: { model } },
      { type: 'event_msg', ordinal: 3, timestamp: new Date().toISOString(),
        payload: { type: 'token_count', info: { last_token_usage: { input_tokens: total - 3, output_tokens: 3, total_tokens: total } } } }
    ].map(row => JSON.stringify(row)).join('\n');
    writeFileSync(join(dir, 'sessions', 'sample.jsonl'), sample('a', 'test-model-a', 123));
    writeFileSync(join(dir, 'archived_sessions', 'archived.jsonl'), sample('b', 'test-model-b', 30));
    const mockReader = createTokenReader({ home: dir });
    let reads = 0;
    let failRead = false;
    const tokens = { read() { reads++; if (failRead) throw Error('mock read failure'); return mockReader.read(); } };
    const profiles = mockAccounts(dir, { running: true });
    await profiles.seed();
    profiles.manager = createAccounts(profiles.adapters);
    const configExport = join(dir, 'sample.czs.json'), csvExport = join(dir, 'sample.csv');
    let diagnosticCalls = 0;
    studio = createStudio({ store, service, tokens, accounts: profiles.manager, importPicker: async () => imports,
      transferPicker: async op => op === 'csv' ? csvExport : configExport,
      diagnose: async () => {
        diagnosticCalls++;
        return ['Node.js', '登录守护', '媒体 9225', '调试 9224', '窗口挂载', '配置文件', '素材库', '背景文件']
          .map(name => ({ name, status: 'ok', detail: '临时模拟' }));
      },
      locations: () => waifuXFolders(dir),
      picker: async (signal, folder) => {
        requestedFolders.push(folder);
        return fileToPick ? inspectMedia(fileToPick) : null;
      }
    });
    await studio.start();
    session = new StudioSession(client, studio);
    await session.start();
    assert.equal(session.installed, true);
    const evaluate = async (expression, main = false) => {
      const result = await command('Runtime.evaluate', { expression, returnByValue: true, contextId: main ? undefined : contextId });
      if (result.exceptionDetails) throw Error(result.exceptionDetails.exception.description);
      return result.result.value;
    };
    assert.equal(await evaluate('typeof globalThis.' + SLOT, true), 'undefined');
    assert.equal(await evaluate('typeof globalThis.__codexZhRequest', true), 'undefined');
    assert.equal(await evaluate('document.getElementById("codex-zh-studio").shadowRoot'), null);
    const shadow = async () => {
      const { root } = await command('DOM.getDocument', { depth: -1, pierce: true });
      const host = root.children.find(n => n.nodeName === 'HTML').children.find(n => n.nodeName === 'BODY')
        .children.find(n => n.attributes?.includes('codex-zh-studio'));
      return host.shadowRoots[0].nodeId;
    };
    const query = async selector => (await command('DOM.querySelector', { nodeId: await shadow(), selector })).nodeId;
    const box = async selector => (await command('DOM.getBoxModel', { nodeId: await query(selector) })).model;
    async function click(selector) {
      const q = (await box(selector)).content;
      const x = (q[0] + q[4]) / 2, y = (q[1] + q[5]) / 2;
      for (const type of ['mousePressed', 'mouseReleased']) {
        await command('Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount: 1 });
      }
      await delay(70);
    }
    async function typeKey(key, code, text = key, windowsVirtualKeyCode = 0) {
      const params = { key, code, windowsVirtualKeyCode };
      await command('Input.dispatchKeyEvent', { type: 'keyDown', ...params, text });
      await command('Input.dispatchKeyEvent', { type: 'keyUp', ...params });
    }
    async function drag(selector, dx, dy) {
      const q = (await box(selector)).content;
      const x = q[0] + 8, y = (q[1] + q[5]) / 2;
      await command('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', buttons: 1, clickCount: 1 });
      await command('Input.dispatchMouseEvent', { type: 'mouseMoved', x: x + dx, y: y + dy, button: 'left', buttons: 1 });
      await command('Input.dispatchMouseEvent', { type: 'mouseReleased', x: x + dx, y: y + dy, button: 'left', buttons: 0, clickCount: 1 });
      await delay(100);
    }
    async function prop(selector, property) {
      const id = await query(selector);
      if (!id) return;
      const { object } = await command('DOM.resolveNode', { nodeId: id });
      const out = await command('Runtime.callFunctionOn', { objectId: object.objectId,
        functionDeclaration: 'function(){return this.' + property + '}', returnByValue: true });
      await command('Runtime.releaseObject', { objectId: object.objectId });
      return out.result.value;
    }
    async function restoreDesktop(left) {
      await command('Emulation.clearDeviceMetricsOverride');
      // The protocol acknowledgement can precede window.resize. Do not
      // click using the narrow layout while the dragged panel moves back.
      await eventually(async () => {
        const panel = await box('.panel');
        return panel.width === 312 && panel.border[0] === left;
      }, 'restore desktop size and panel position');
      await command('Runtime.evaluate', { contextId, awaitPromise: true,
        expression: 'new Promise(done => requestAnimationFrame(() => requestAnimationFrame(() => done(true))))' });
    }
    await click('.gear');
    assert.equal((await box('.panel')).width, 312);
    await eventually(async () => (await prop('.profile span', 'textContent')) === '个人', 'known alias on panel open');
    assert.deepEqual(profiles.calls, [], 'opening the panel must not read credentials or probe the vault');
    await click('.choose');
    assert.equal(await prop('.file-locations', 'hidden'), false);
    assert.equal(await prop('.background-settings', 'hidden'), true);
    assert.equal(await prop('.location-grid', 'querySelectorAll("button:not([hidden])").length'), 4);
    assert.ok((await prop('.content', 'scrollHeight')) <= (await prop('.content', 'clientHeight')));
    await typeKey('Escape', 'Escape', '', 27);
    assert.equal(await prop('.panel', 'hidden'), false);
    assert.equal(await prop('.file-locations', 'hidden'), true);
    assert.equal(await prop('.choose', 'matches(":focus")'), true);
    assert.deepEqual(requestedFolders, []);
    for (const [key, folder] of [['waifux', library], ['covers', join(library, 'Covers')],
      ['screensaver', join(library, 'ScreenSaverMedia')], ['', undefined]]) {
      await click('.choose');
      await click('[data-source="' + key + '"]');
      assert.equal(requestedFolders.at(-1), folder);
      assert.equal(store.get().backdrop, 'tide');
      assert.equal(await prop('.background-settings', 'hidden'), false);
    }
    assert.equal(requestedFolders.length, 4);
    console.log('PASS WaifuX folder shortcuts, original picker, Escape and cancellation');
    for (const ext of ['heic', 'bmp']) {
      fileToPick = join(library, 'Wallpapers', 'mock.' + ext);
      writeFileSync(fileToPick, 'unsupported');
      await click('.choose');
      await click('[data-source=wallpapers]');
      assert.match(await prop('[role=status]', 'textContent'), /格式/);
      assert.equal(store.get().backdrop, 'tide');
    }
    fileToPick = null;
    renameSync(library, library + '-offline');
    await click('.choose');
    await click('[data-source=videos]');
    assert.match(await prop('[role=status]', 'textContent'), /目录/);
    renameSync(library + '-offline', library);
    console.log('PASS unsupported file and missing directory give distinct messages');
    await drag('.grip', 120, -25);
    assert.ok(store.get().x > 0.1 && store.get().y < 1);
    await drag('.drag', 60, 10);
    const relocated = (await box('.panel')).border[0];
    assert.ok(relocated > 180);
    await click('#tab0');
    const css = (selector, key) => evaluate('getComputedStyle(document.querySelector(' + JSON.stringify(selector) + ')).getPropertyValue(' + JSON.stringify(key) + ')');
    await command('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: 'dark' }] });
    for (const [theme, tone] of [['system', 'dark'], ['other', 'dark'], ['light', 'light'], ['dark', 'dark']]) {
      await evaluate('document.documentElement.dataset.theme=' + JSON.stringify(theme));
      assert.equal(await evaluate('document.documentElement.dataset.czsTone'), tone);
    }
    const stale = studio.snapshot();
    const action = studio.action;
    const wait = Promise.withResolvers();
    let calls = 0;
    studio.action = async (op, args, active) => {
      if (op === 'patch') {
        calls++;
        if (calls === 1) await wait.promise;
        if (calls === 2) throw Error('private mock');
      }
      return action(op, args, active);
    };
    await click('[data-value=light]');
    await session.update();
    assert.equal(await evaluate('document.documentElement.dataset.czsTheme'), 'light');
    await click('[data-value=dark]');
    await session.update();
    assert.equal(await evaluate('document.documentElement.dataset.czsTheme'), 'dark');
    assert.equal(calls, 1);
    wait.resolve();
    await eventually(async () => (await prop('[role=status]', 'textContent')).includes('未能保存'), 'failed patch');
    assert.equal(store.get().theme, 'light');
    await evaluate('globalThis.' + SLOT + '.update(' + JSON.stringify(stale) + ')');
    assert.equal(await evaluate('document.documentElement.dataset.czsTheme'), 'light');
    studio.action = action;
    console.log('PASS system theme, in-flight updates, queued edits, rollback and late snapshots');
    for (const [theme, color] of [['dark', 'rgb(16, 22, 32)'], ['light', 'rgb(247, 249, 251)']]) {
      await studio.action('patch', { backdrop: 'none', particles: false, theme });
      await session.update();
      assert.equal(await evaluate('document.documentElement.hasAttribute("data-czs-wall")'), false);
      for (const node of ['header', '[data-app-shell-frame]', '.macos-window-backdrop', '[data-app-shell-surface-backing]']) {
        assert.equal(await css(node, 'background-image'), 'none');
        assert.equal(await css(node, 'background-color'), color);
      }
    }
    await studio.action('patch', { backdrop: 'tide', particles: true });
    await session.update();
    await click('[data-value=light]');
    assert.equal(await css('main', 'color'), 'rgb(24, 36, 50)');
    assert.equal(await css('[role=dialog]', 'background-color'), 'rgb(255, 255, 255)');
    assert.equal(await css('[data-composer-surface-variant]', 'background-color'), 'rgb(255, 255, 255)');
    await click('[data-value=dark]');
    assert.equal(await css('main', 'color'), 'rgb(239, 245, 248)');
    assert.equal(await css('[role=menu]', 'background-color'), 'rgb(27, 36, 50)');
    for (const key of ['chatWidth', 'textSize', 'codeSize']) await click('[data-setting=' + key + ']');
    await eventually(() => store.get().chatWidth > 0 && store.get().textSize > 0 && store.get().codeSize > 0, 'saved typography');
    assert.match(await css('main', '--thread-content-max-width'), new RegExp(store.get().chatWidth + 'px'));
    assert.equal(await css('p', 'font-size'), store.get().textSize + 'px');
    assert.equal(await css('pre code', 'font-size'), store.get().codeSize + 'px');
    assert.equal(await evaluate('document.documentElement.dataset.theme'), 'dark');
    console.log('PASS global palettes, menu, dialog, composer, thread width, type and code scales');
    await click('[data-value=glass]');
    assert.equal(store.get().theme, 'glass');
    const composer = '[data-composer-surface-variant]';
    await click('[data-look-tab=zones]');
    for (const theme of ['glass', 'daylight', 'galaxy', 'clear']) {
      const mask = theme === 'clear' ? 40 : 82;
      for (const backdrop of ['none', 'tide']) {
        await studio.action('patch',{theme,backdrop,particles:false});
        await session.update();
        assert.equal(await prop('[data-setting=inputMask]','value'),String(mask));
        assert.ok((await css(composer,'background-color')).includes('/ '+mask/100),theme+' '+backdrop);
        assert.equal(await css(composer,'backdrop-filter'),'blur(16px)');
      }
    }
    await click('[data-setting=inputMask]');
    await typeKey('End','End','',35);
    await eventually(()=>store.get().inputMask===100 && store.get().inputMaskExplicit,'explicitly solid');
    assert.doesNotMatch(await css(composer,'background-color'), /\/ 0\./);
    await studio.action('patch',{theme:'glass',particles:true,inputMaskExplicit:false});
    await session.update();
    await click('[data-look-tab=main]');
    console.log('PASS four glass palettes agree with the slider with and without wallpaper and allow explicit solid input');
    for (const node of ['dialog', '#portal', '#popup', '[data-menu-overlay-surface]']) {
      assert.equal(await css(node, 'backdrop-filter'), 'blur(16px)');
      assert.match(await css(node, 'background-color'), /0\.88/);
    }
    console.log('PASS native shell with no wallpaper and body portal glass overlays');
    assert.equal((await box('.panel')).border[0], relocated);
    assert.equal(await prop('canvas', 'width'), await evaluate('innerWidth'));
    await click('[data-setting=particles]');
    assert.equal(await prop('canvas', 'width'), 0);
    await click('[data-setting=particles]');
    await command('Emulation.setDeviceMetricsOverride', { width: 310, height: 390, deviceScaleFactor: 2, mobile: false });
    await eventually(async () => (await box('.panel')).width <= 286, 'panel fits narrow viewport');
    await eventually(async () => (await prop('canvas', 'width')) === 310, 'resize event sets 1x particle width');
    assert.equal(await prop('.panel', 'scrollWidth'), await prop('.panel', 'clientWidth'));
    await click('[data-look-tab=effects]');
    assert.equal(await prop('[data-look-view=effects]', 'hidden'), false);
    assert.equal(await prop('.content', 'scrollWidth'), await prop('.content', 'clientWidth'));
    await click('#tab1');
    await click('.choose');
    assert.equal(await prop('.file-locations', 'hidden'), false);
    assert.equal(await prop('.content', 'scrollWidth'), await prop('.content', 'clientWidth'));
    await click('#tab0');
    assert.equal(await prop('.file-locations', 'hidden'), true);
    await restoreDesktop(relocated);
    console.log('PASS dock and panel dragging, glass preset, 1x particles, narrow window');
    // Only inspect the two Studio drawing layers inside this mock tab.
    await click('.fx-shortcut');
    assert.equal(await prop('[data-look-view="effects"]', 'hidden'), false);
    assert.equal(await prop('.content', 'scrollWidth'), await prop('.content', 'clientWidth'));
    assert.equal(await prop('.content', 'scrollHeight'), await prop('.content', 'clientHeight'));
    const hasInk = selector => prop(selector, 'getContext("2d").getImageData(0,0,this.width,this.height).data.some((v,i)=>i%4===3 && v>0)');
    for (const style of ['sakura', 'snow', 'stardust', 'meteor', 'glow']) {
      await click('[data-effect=' + style + ']');
      assert.equal(store.get().effect, style);
      assert.equal(store.get().particles, true);
      await eventually(() => hasInk('.ambient-fx'), 'paint ' + style);
    }
    for (const key of ['density', 'fxSpeed', 'fxSize', 'fxOpacity']) {
      const before = store.get()[key];
      await click('[data-setting=' + key + ']');
      await eventually(() => store.get()[key] !== before, 'change ' + key);
    }
    await click('[data-effect=off]');
    assert.equal(store.get().particles, false);
    assert.equal(await prop('.ambient-fx', 'width'), 0);
    console.log('PASS five rendered ambient effects, density, speed, size and opacity');
    const at = (x, y, type = 'mouseMoved') => command('Input.dispatchMouseEvent', {
      type, x, y, button: type === 'mouseMoved' ? 'none' : 'left', clickCount: type === 'mouseMoved' ? 0 : 1
    });
    const clickOutside = async (x, y) => {
      await at(x, y, 'mousePressed');
      await at(x, y, 'mouseReleased');
    };
    await evaluate('window.fxClicks=0; window.addEventListener("click",e=>{if(e.isTrusted && e.clientX===910)window.fxClicks++})', true);
    for (const style of ['ripple', 'fireworks']) {
      await click('[data-value=' + style + ']');
      assert.equal(store.get().clickEffect, style);
      assert.equal(await prop('.cursor-fx', 'width'), 0);
      await evaluate('document.body.dispatchEvent(new MouseEvent("click",{detail:1,clientX:910,clientY:420,bubbles:true}))');
      assert.equal(await prop('.cursor-fx', 'width'), 0, 'ignore synthetic pointer events');
      await clickOutside(910, 420);
      await eventually(() => hasInk('.cursor-fx'), 'paint ' + style);
      assert.equal(await evaluate('document.elementFromPoint(910,420).id==="codex-zh-studio"'), false);
      await eventually(async () => (await prop('.cursor-fx', 'width')) === 0, 'release transient layer');
    }
    assert.equal(await evaluate('window.fxClicks', true), 2, 'effects never cancel native clicks');
    await click('[data-setting=pointerTrail]');
    await at(910, 370);
    await eventually(() => hasInk('.cursor-fx'), 'trail on mouse movement');
    await eventually(async () => (await prop('.cursor-fx', 'width')) === 0, 'trail clears itself');
    const inputPoint = await evaluate('(()=>{const r=document.querySelector("#find").getBoundingClientRect();return [r.left+8,r.top+6]})()');
    await at(...inputPoint);
    await clickOutside(...inputPoint);
    assert.equal(await evaluate('document.activeElement.id'), 'find');
    assert.equal(await prop('.cursor-fx', 'width'), 0, 'native input is protected');
    await click('[data-effect=sakura]');
    await click('[data-value=eco]');
    assert.equal(await prop('[data-setting=pauseOnBlur]', 'disabled'), true);
    assert.equal(store.get().pauseOnBlur, false, 'eco cannot overwrite the saved blur preference');
    assert.equal(await prop('.ambient-fx', 'width'), Math.round(await evaluate('innerWidth') * 0.625));
    await command('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
    await eventually(async () => (await prop('.ambient-fx', 'width')) === 0, 'respect reduced motion');
    await clickOutside(910, 420);
    assert.equal(await prop('.cursor-fx', 'width'), 0);
    await command('Emulation.setEmulatedMedia', { features: [] });
    await eventually(async () => (await prop('.ambient-fx', 'width')) > 0, 'restore after reduced motion');
    await click('[data-value=still]');
    await at(940, 440);
    await clickOutside(910, 420);
    assert.equal(await prop('.ambient-fx', 'width'), 0);
    assert.equal(await prop('.cursor-fx', 'width'), 0);
    await click('[data-value=normal]');
    assert.equal(await prop('[data-setting=pauseOnBlur]', 'disabled'), false);
    assert.equal(await prop('[data-setting=pauseOnBlur]', 'checked'), false);
    await click('[data-key=clickEffect][data-value=off]');
    await click('[data-setting=pointerTrail]');
    await click('[data-effect=glow]');
    await click('[data-look-tab=main]');
    console.log('PASS ripple, fireworks, trail, click-through, protected fields, low power and reduced motion');
    const content = selector => evaluate('document.querySelector(' + JSON.stringify(selector) + ').textContent');
    await click('#tab2');
    assert.equal(reads, 0);
    assert.equal(await prop('.dock', 'querySelectorAll("button").length'), 2);
    assert.equal(await prop('.tool-head', 'children.length'), 2);
    assert.equal(await query('.language,[data-section=language],[data-view=language],.scan,.save-word'), 0);
    assert.equal(await content('#settings'), '  Settings  ');
    assert.equal(await content('#reverse'), '搜索');
    assert.equal(await content('#timed'), '2 hours ago');
    assert.equal(await evaluate('document.querySelector("#settings").title'), 'Open settings');
    assert.equal(await evaluate('document.querySelector("#find").placeholder'), 'Search...');
    assert.equal(await evaluate('document.querySelector("#settings").getAttribute("aria-label")'), 'Settings');
    await evaluate('document.querySelector("#dynamic").firstChild.data="Open file"', true);
    await click('[data-section=shortcuts]');
    assert.equal(await prop('[data-view=shortcuts]', 'hidden'), false);
    assert.equal(await prop('[data-view=usage]', 'hidden'), true);
    assert.equal(diagnosticCalls, 0);
    await click('.doctor-open');
    await eventually(async () => (await prop('.doctor-rows', 'children.length')) === 9, 'diagnostics plus renderer health');
    assert.equal(await prop('.doctor-view', 'hidden'), false);
    assert.equal(await prop('.doctor-rows .doctor-line:last-child', 'dataset.result'), 'ok');
    assert.equal(await prop('.content', 'scrollHeight'), await prop('.content', 'clientHeight'));
    await click('.doctor-run');
    assert.equal(diagnosticCalls, 2);
    await click('.manage-back');
    const snapshot = store.get();
    await click('.export-config');
    await eventually(() => existsSync(configExport), 'user-selected settings file');
    assert.ok(!readFileSync(configExport, 'utf8').includes(dir));
    await studio.action('patch', { theme: 'paper' });
    await session.update();
    await click('.import-config');
    assert.equal(await prop('.import-view', 'hidden'), false);
    assert.equal(store.get().theme, 'paper', 'preview never commits');
    await click('.cancel-import');
    assert.equal(store.get().theme, 'paper');
    await click('.import-config');
    assert.equal(await prop('.import-view', 'hidden'), false);
    await click('.apply-import');
    await eventually(() => store.get().theme === snapshot.theme, 'confirmed import');
    assert.deepEqual(store.get(), snapshot);
    assert.equal(await evaluate('document.documentElement.dataset.czsTheme'), snapshot.theme);
    assert.equal(reads, 0);
    assert.deepEqual(profiles.calls, []);
    console.log('PASS on-demand diagnostics and config preview, cancel, apply, no credential or session reads');
    await click('[data-section=usage]');
    assert.equal(await prop('[data-view=usage]', 'hidden'), false);
    assert.equal(await content('#dynamic'), 'Open file');
    assert.equal(reads, 0);
    assert.deepEqual(profiles.calls, []);
    console.log('PASS native interface text, compact dock, usage and shortcuts');
    assert.equal(await prop('.export-csv', 'disabled'), true);
    await click('.token');
    await eventually(async () => (await prop('.stat-hero strong', 'textContent')) === '153', 'mock token total');
    assert.equal(reads, 1);
    assert.equal(await prop('.token-value', 'textContent'), '153');
    assert.match(await prop('.stat-grid', 'textContent'), /缓存命中率0.0%/);
    assert.equal(await prop('.export-csv', 'disabled'), false);
    await click('.export-csv');
    await eventually(() => existsSync(csvExport), 'snapshot CSV export');
    const csv = readFileSync(csvExport, 'utf8');
    assert.match(csv, /test-model-a/);
    assert.doesNotMatch(csv, /fixture|\.jsonl|mock-private|session_meta/);
    assert.equal(reads, 1);
    await click('[data-page="1"]');
    assert.equal(await prop('.week-chart', 'children.length'), 7);
    await click('[data-period="30"]');
    assert.equal(await prop('.week-chart', 'children.length'), 30);
    assert.ok((await box('.thirty .day:last-child i')).width > 2);
    assert.ok((await box('.thirty .day:last-child i')).height > 25);
    assert.equal(await prop('.content', 'scrollWidth'), await prop('.content', 'clientWidth'));
    await click('[data-page="3"]');
    assert.equal(await prop('.month-next', 'disabled'), true);
    await click('[aria-current=date]');
    assert.match(await prop('.month-summary', 'textContent'), /153 Token/);
    await click('.month-prev');
    assert.equal(await prop('.month-next', 'disabled'), false);
    assert.ok((await prop('.month-map', 'querySelectorAll(".heat").length')) >= 28);
    await click('.month-next');
    await click('[data-page="2"]');
    assert.equal(await prop('.rank', 'children.length'), 2);
    assert.equal(await prop('.rank-item span', 'textContent'), 'test-model-a');
    await click('[data-scope=last30]');
    await click('.rank-item summary');
    assert.match(await prop('.rank-item[open] small', 'textContent'), /缓存命中/);
    assert.equal(reads, 1);
    console.log('PASS daily, 30-day painted columns, local calendar, windowed model analysis and CSV without rereading');
    await click('[data-page="4"]');
    assert.equal(await prop('.price-total strong', 'textContent'), '尚未估算');
    await click('.price-use');
    assert.equal(await prop('.price-total strong', 'textContent'), '尚未估算');
    for (const [field, text] of [['input', '2'], ['cache', '0.5'], ['output', '4']]) {
      await click('.price-' + field);
      await command('Input.insertText', { text });
    }
    await click('[data-cost=today]');
    assert.equal(await prop('.price-cache', 'value'), '0.5');
    assert.match(await prop('.price-note','textContent'), /未保存/);
    assert.equal(await prop('.price-total strong','textContent'), '尚未估算');
    await click('[data-page="1"]');
    await click('[data-page="4"]');
    await click('[data-cost=all]');
    assert.equal(await prop('.price-input','value'), '2');
    async function saveAcrossTabs(selector, success) {
      const gate = Promise.withResolvers();
      const original = studio.action;
      let pending = 0;
      studio.action = async (...args) => {
        if (args[0] === 'price') { pending++; await gate.promise; }
        return original(...args);
      };
      try {
        await click(selector);
        assert.equal(pending,1);
        await prop('[data-page="1"]','scrollIntoView({block:"nearest"})');
        await click('[data-page="1"]');
        await click('[data-page="4"]');
        assert.equal(await prop('.price-model','disabled'),true);
        gate.resolve();
        await eventually(async()=>!(await prop('.price-model','disabled')), 'save unlocks replacement view');
        assert.match(await prop('[role=status]','textContent'),success);
      } finally { gate.resolve(); studio.action=original; }
    }
    await saveAcrossTabs('.price-use', /单价已保存/);
    assert.equal(await prop('.price-total strong', 'textContent'), '约 $0.000252');
    assert.match(await prop('.price-coverage', 'textContent'), /未计 30 Token/);
    await click('[data-page="0"]');
    await click('[data-page="4"]');
    assert.equal(await prop('.price-input', 'value'), '2');
    assert.ok((await box('.price-clear')).border[5] <= (await box('.content')).border[5], 'price actions fit panel');
    await click('.price-clear');
    assert.equal(await prop('.price-total strong', 'textContent'), '尚未估算');
    assert.equal(await evaluate('window.fixtureComposer.redirected', true), 0);
    await click('[data-page="0"]');
    console.log('PASS opt-in local model estimates, partial coverage, price editing and clear');
    await evaluate(`(() => {
      const realNow = Date.now;
      Date.now = () => realNow() + 86400000;
      try { window.dispatchEvent(new Event('focus')); } finally { Date.now = realNow; }
    })()`);
    assert.equal(await prop('.token-value', 'textContent'), 'Token');
    assert.equal(await prop('.stats-result', 'hidden'), true);
    assert.equal(await prop('.export-csv', 'disabled'), true);
    assert.equal(reads, 1);
    await click('.read-tokens');
    await eventually(async () => (await prop('.token-value', 'textContent')) === '153', 'explicit refresh');
    assert.equal(reads, 2);
    console.log('PASS on-demand usage, date rollover without reading, explicit refresh, calendar and model ranking');
    failRead = true;
    await click('.refresh');
    await eventually(async () => (await prop('.updated', 'textContent')).includes('旧数据'), 'stale snapshot after failure');
    await click('[data-page="1"]');
    assert.match(await prop('.updated', 'textContent'), /旧数据/);
    assert.match(await prop('.token', 'title'), /刷新失败/);
    assert.match(await prop('.export-csv', 'title'), /上次成功/);
    failRead = false;
    await click('.refresh');
    await eventually(async () => !(await prop('.token-value', 'classList.contains("stale")')), 'fresh after retry');
    assert.match(await prop('.updated', 'textContent'), /更新/);
    await click('[data-page="0"]');
    console.log('PASS stale snapshot remains labeled across tabs and clears after retry');
    await click('.profile');
    await eventually(async () => (await prop('.acct-list', 'children.length')) === 2, 'masked profile list');
    assert.deepEqual(profiles.calls, []);
    assert.equal(await prop('#pane3', 'textContent.includes("MOCK-")'), false);
    assert.equal(await prop('#pane3', 'textContent.includes("mock.invalid")'), false);
    assert.equal(await prop('.acct-alias', 'value'), '', 'save field is always visible');
    assert.equal(await prop('.acct-alias', 'maxLength'), 24);
    assert.equal(await query('.acct-row[data-selected] .acct-remove'), 0);
    assert.equal(await query('.acct-row[data-selected] .acct-switch'), 0);
    assert.ok(await query('.acct-row[data-selected] .acct-rename'));
    assert.equal(await prop('.acct-badge', 'textContent'), '上次核对');
    assert.equal(await query('.acct-remove'), 0);
    profiles.active('new-login');
    await click('#tab0');
    await click('#tab3');
    assert.equal(await query('.acct-row[data-selected]'), 0);
    assert.equal(await query('.acct-remove'), 0);
    assert.equal(await prop('.profile span', 'textContent'), '本机账号');
    assert.deepEqual(profiles.calls, []);
    profiles.active('bob');
    console.log('PASS remembered metadata, stale login invalidation and removal protection without credential access');
    await click('.acct-alias');
    assert.equal(await prop('.acct-alias', 'matches(":focus")'), true);
    await typeKey('a', 'KeyA');
    assert.equal(await prop('.acct-alias', 'value'), 'a', 'typing into the save alias must reach the field');
    await typeKey('1', 'Digit1');
    assert.equal(await prop('.acct-alias', 'value'), 'a1');
    await typeKey('Backspace', 'Backspace', '', 8);
    assert.equal(await prop('.acct-alias', 'value'), 'a');
    await command('Input.imeSetComposition', { text: 'yan', selectionStart: 3, selectionEnd: 3 });
    assert.equal(await prop('.acct-alias', 'value'), 'ayan');
    // Escape during IME candidate selection belongs to the input method.
    await prop('.acct-alias', 'dispatchEvent(new KeyboardEvent("keydown", {key:"Escape", isComposing:true, bubbles:true, composed:true}))');
    assert.equal(await prop('.acct-alias', 'value'), 'ayan', 'IME Escape must keep the editor open');
    await command('Input.insertText', { text: '研' });
    assert.equal(await prop('.acct-alias', 'value'), 'a研');
    await typeKey('Enter', 'Enter', '', 13);
    assert.equal(await prop('.acct-alias', 'value'), 'a研', 'Enter alone cannot archive the login');
    assert.equal(await evaluate('window.fixtureComposer.redirected', true), 0);
    await typeKey('Escape', 'Escape', '', 27);
    assert.equal(await prop('.acct-alias', 'value'), '', 'Escape only clears the draft');
    assert.equal(await prop('.panel', 'hidden'), false);
    assert.deepEqual(profiles.calls, []);
    await evaluate('document.getElementById("custom").focus()', true);
    await typeKey('z', 'KeyZ');
    assert.equal(await evaluate('window.fixtureComposer.redirected', true), 1, 'outside input still reaches the composer');
    await click('.acct-refresh');
    await eventually(async () => (await prop('.profile span', 'textContent')) === '个人', 'profile refresh');
    const probe = profiles.vault.probe;
    profiles.vault.probe = async () => fail('vaultLocked');
    await click('.acct-refresh');
    await eventually(async () => await prop('.acct-alert', 'classList.contains("problem")'), 'locked warning');
    assert.equal(await prop('.acct-row[data-selected=true] strong', 'textContent'), '个人');
    assert.match(await prop('.acct-current small', 'textContent'), /b•••@m•••.*待授权/);
    profiles.vault.probe = probe;
    const get = profiles.vault.get;
    const authorization = Promise.withResolvers();
    let prompts = 0;
    profiles.vault.get = async () => { prompts++; await authorization.promise; fail('vaultLocked'); };
    await click('.acct-switch');
    await click('.acct-confirm');
    assert.equal(await prop('#pane3', 'getAttribute("aria-busy")'), 'true');
    assert.equal(await prop('#pane3', 'querySelectorAll("button:enabled, input:enabled").length'), 0);
    await click('.acct-switch');
    assert.equal(prompts, 1, 'no second request during authorization');
    authorization.resolve();
    await eventually(async () => await prop('.acct-alert', 'classList.contains("problem")'), 'switch refused');
    assert.equal(await prop('.acct-switch', 'disabled'), false);
    assert.equal(profiles.calls.includes('quit'), false);
    profiles.vault.get = get;
    await click('#tab0');
    await click('.close');
    const beforeHeader = profiles.calls.length;
    await click('.gear');
    assert.equal(await prop('.profile span', 'textContent'), '个人');
    assert.equal(profiles.calls.length, beforeHeader, 'preloading a locked profile only uses metadata');
    await click('#tab3');
    assert.equal(await prop('.acct-alert', 'classList.contains("problem")'), true);
    await click('#tab0');
    await click('#tab3');
    assert.equal(await prop('.acct-alert', 'hidden'), true);
    await click('.acct-refresh');
    console.log('PASS locked account keeps selection and masked subtitle, one-shot failure notice');
    const beforeEdit = profiles.calls.length;
    await click('.acct-rename');
    assert.equal(await prop('.acct-row .acct-rename-input', 'matches(":focus")'), true);
    await command('Input.insertText', { text: '草稿' });
    await prop('.acct-rename-input', 'dispatchEvent(new KeyboardEvent("keydown", {key:"Enter", isComposing:true, bubbles:true}))');
    assert.equal(await prop('.acct-rename-input', 'value'), '草稿');
    await typeKey('Escape', 'Escape', '', 27);
    assert.equal(await query('.acct-rename-input'), 0);
    assert.equal(await prop('.acct-row strong', 'textContent'), '工作');
    await click('.acct-rename');
    await command('Input.insertText', { text: '个人' });
    await click('.acct-apply');
    await eventually(async () => (await prop('.acct-alert', 'textContent')).includes('同名'), 'duplicate alias warning');
    assert.equal(await prop('.acct-rename-input', 'value'), '个人', 'failed rename retains the draft');
    assert.equal(await prop('.acct-rename-input', 'matches(":focus")'), true);
    await click('.acct-cancel');
    await click('.acct-rename');
    await typeKey('p', 'KeyP');
    assert.equal(await prop('.acct-rename-input', 'value'), 'p', 'rename replaces the selected alias');
    assert.equal(await prop('.acct-alias', 'value'), '', 'rename and save use separate fields');
    await typeKey('Backspace', 'Backspace', '', 8);
    await command('Input.imeSetComposition', { text: 'xiangmu', selectionStart: 7, selectionEnd: 7 });
    await command('Input.insertText', { text: '项目' });
    await typeKey('Enter', 'Enter', '', 13);
    await eventually(async () => !(await query('.acct-rename-input')), 'rename editor closes after acknowledgement');
    assert.equal(await prop('.acct-info strong', 'textContent'), '项目');
    assert.equal(profiles.calls.length, beforeEdit, 'rename never touches a login or vault');
    console.log('PASS inline rename, IME, duplicate handling, Escape and Enter');
    await prop('.acct-switch', 'click()');
    assert.equal(await query('.acct-confirm'), 0, 'untrusted clicks cannot arm an action');
    await click('.acct-switch');
    assert.equal(await prop('.acct-switch.acct-confirm', 'textContent'), '确认重启？');
    assert.equal(await prop('.acct-list', 'children.length'), 2);
    assert.equal(await prop('.acct-alias', 'getClientRects().length'), 1);
    await click('.acct-remove');
    assert.equal(await query('.acct-switch.acct-confirm'), 0, 'changing action invalidates the first click');
    assert.ok(await query('.acct-remove.acct-confirm'));
    await typeKey('Escape', 'Escape', '', 27);
    assert.equal(await query('.acct-confirm'), 0);
    assert.equal(await prop('.panel', 'hidden'), false);
    await click('.acct-add-new');
    assert.ok(await query('.acct-add-new.acct-confirm'));
    await click('#tab1');
    await click('#tab3');
    assert.equal(await query('.acct-confirm'), 0);
    await click('.acct-switch');
    await evaluate('window.dispatchEvent(new Event("blur"))');
    assert.equal(await query('.acct-confirm'), 0, 'focus loss must cancel confirmation');
    await click('.acct-remove');
    await click('.close');
    await click('.gear');
    assert.equal(await query('.acct-confirm'), 0, 'closing Studio cancels the pending removal');
    await click('.acct-switch');
    await delay(4100);
    assert.equal(await prop('.acct-switch', 'textContent'), '切换');
    await click('.acct-switch');
    assert.equal(profiles.calls.length, beforeEdit, 'only two matching clicks within four seconds may execute');
    assert.equal(profiles.items.size, 2);
    await click('.acct-switch');
    await eventually(async () => (await prop('.profile span', 'textContent')) === '项目', 'mock switch');
    assert.ok(readFileSync(profiles.file).equals(mockLogin()));
    assert.equal(profiles.calls.filter(name => name === 'launch').length, 1);
    await click('.acct-add-new');
    assert.ok(existsSync(profiles.file));
    assert.ok(await query('.acct-add-new.acct-confirm'));
    await click('.acct-add-new');
    await eventually(() => !existsSync(profiles.file), 'mock login cleared after archiving');
    assert.equal(profiles.calls.filter(name => name === 'launch').length, 2);
    console.log('PASS in-place switch and add-new, 4s timeout, action changes and tab cancellation');
    profiles.active('carol');
    await click('.acct-alias');
    await command('Input.imeSetComposition', { text: 'yanjiu', selectionStart: 6, selectionEnd: 6 });
    await command('Input.insertText', { text: '研究' });
    await typeKey('2', 'Digit2');
    assert.equal(await prop('.acct-alias', 'value'), '研究2');
    assert.equal(await evaluate('window.fixtureComposer.redirected', true), 1, 'no account keystrokes redirected');
    await click('.acct-save');
    await eventually(async () => (await prop('.profile span', 'textContent')) === '研究2', 'login archive');
    assert.equal(await prop('.acct-alias', 'value'), '');
    await click('.acct-save');
    assert.equal(await prop('.profile span', 'textContent'), '研究2', 'blank update retains alias');
    assert.equal(await prop('.content', 'scrollHeight'), await prop('.content', 'clientHeight'), 'three rows fit without scrolling');
    console.log('PASS account alias keyboard input, IME, cancellation, rename and explicit mock save');
    assert.equal(profiles.items.size, 3);
    const firstRow = '.acct-row:nth-child(1)', secondRow = '.acct-row:nth-child(2)';
    await click(firstRow + ' .acct-rename');
    const longAlias = '测试'.repeat(12);
    await command('Input.insertText', { text: longAlias });
    await click('.acct-apply');
    assert.equal(await prop(firstRow + ' .acct-info strong', 'title'), longAlias);
    await click(firstRow + ' .acct-switch');
    await click(secondRow + ' .acct-switch');
    assert.equal(await query(firstRow + ' .acct-confirm'), 0, 'a different target can only arm its own action');
    assert.ok(await query(secondRow + ' .acct-confirm'));
    assert.equal(profiles.calls.filter(name => name === 'launch').length, 2);
    await click(firstRow + ' .acct-remove');
    await click(secondRow + ' .acct-remove');
    assert.equal(await query(firstRow + ' .acct-confirm'), 0);
    assert.equal(profiles.items.size, 3);
    await click(firstRow + ' .acct-remove');
    assert.equal(profiles.items.size, 3);
    await click(firstRow + ' .acct-remove');
    await eventually(() => profiles.items.size === 2, 'remove one archive');
    assert.deepEqual(profiles.index.read().map(a => a.alias), ['个人', '研究2']);
    assert.equal(profiles.calls.filter(name => name === 'launch').length, 2);
    console.log('PASS remove is bound to one row and never restarts a mock desktop');
    assert.ok(readFileSync(profiles.file).equals(mockLogin('carol')));
    await command('Emulation.setDeviceMetricsOverride', { width: 310, height: 390, deviceScaleFactor: 1, mobile: false });
    await eventually(async () => {
      const panel = await box('.panel');
      return panel.width === 286 && panel.border[2] <= 310 && panel.border[5] <= 390;
    }, 'account panel resize and placement');
    await click('.acct-add-new');
    assert.ok(await query('.acct-add-new.acct-confirm'));
    assert.equal(await prop('.panel', 'scrollWidth'), await prop('.panel', 'clientWidth'));
    assert.equal(await prop('.content', 'scrollWidth'), await prop('.content', 'clientWidth'));
    await typeKey('Escape', 'Escape', '', 27);
    await restoreDesktop(relocated);
    console.log('PASS account metadata, explicit refresh, alias, cancellation, mock switching, new login and removal');
    for (const tab of [0, 2, 3, 1]) {
      await click('#tab' + tab);
      assert.equal(await prop('#pane' + tab, 'hidden'), false, 'activate tab ' + tab);
    }
    // Sample the painted, disposable fixture outside the control panel.
    // A decoded image under an opaque application frame is still invisible.
    async function paintedPixel(x = 970) {
      const { data } = await command('Page.captureScreenshot', {
        format: 'png', clip: { x, y: 420, width: 16, height: 16, scale: 1 }
      });
      const rgb = execFileSync(ffmpeg, ['-loglevel', 'error', '-i', 'pipe:0', '-frames:v', '1',
        '-vf', 'scale=1:1:flags=area', '-pix_fmt', 'rgb24', '-f', 'rawvideo', 'pipe:1'],
      { input: Buffer.from(data, 'base64'), cwd: dir });
      assert.equal(rgb.length, 3);
      return [...rgb];
    }
    const visibleChange = (a, b) => Math.max(...a.map((v, i) => Math.abs(v - b[i]))) > 18;
    await click('[data-value=peach]');
    const points = [40, 610, 970, 1180];
    const samplePixels = () => Promise.all(points.map(x => paintedPixel(x)));
    const peach = await samplePixels();
    await click('[data-value=night]');
    const nights = await samplePixels();
    const night = nights[2];
    points.forEach((x, i) => assert.ok(visibleChange(peach[i], nights[i]), 'wallpaper obstructed at x=' + x));
    assert.equal(await css('[data-app-shell-frame]', 'background-image'), 'none');
    assert.equal(await css('body > .macos-window-backdrop', 'background-color'), 'rgba(0, 0, 0, 0)');
    console.log('PASS visible wallpaper pixels in the layered macOS shell');
    await eventually(() => store.get().backdrop === 'night', 'save from isolated binding');
    await session.refresh(true);
    assert.equal(await evaluate('document.querySelectorAll("#codex-zh-studio").length'), 1);
    assert.equal(await prop('.panel', 'hidden'), false);
    fileToPick = png;
    await click('.choose');
    await click('[data-source="wallpapers"]');
    assert.equal(requestedFolders.at(-1), join(library, 'Wallpapers'));
    await eventually(async () => (await prop('img', 'naturalWidth')) === 3840, 'PNG from Range service');
    assert.ok(visibleChange(night, await paintedPixel()), '4K PNG must paint outside the preview');
    assert.ok(chunks > 0);
    console.log('PASS single panel, 312px, 4 tabs, isolated world, re-injection, 4K image via Range');
    for (const video of [regular, fragmented]) {
      const before = chunks;
      fileToPick = video;
      await click('.choose');
      await click('[data-source="videos"]');
      assert.equal(requestedFolders.at(-1), join(library, 'Media'));
      await eventually(async () => (await prop('video', 'videoWidth')) === 3840 && (await prop('video', 'currentTime')) > 0.05,
        video === regular ? 'native MP4' : 'fragmented MP4');
      assert.equal(await prop('video', 'videoHeight'), 2160);
      assert.equal(await prop('video', 'muted'), true);
      assert.equal(await prop('video', 'loop'), video === regular);
      if (video === regular) assert.equal(nativeOpens, 1);
      else assert.ok(chunks - before >= 2);
      const playing = await prop('video', 'src');
      await session.refresh();
      await session.refresh();
      assert.equal(await prop('video', 'src'), playing, 'polling must not restart playback');
      await click('.pause');
      assert.equal(await prop('video', 'paused'), true);
      await click('.pause');
      await eventually(async () => (await prop('video', 'paused')) === false, 'resume');
      const decoded = await prop('video', 'getVideoPlaybackQuality().totalVideoFrames');
      await eventually(async () => (await prop('video', 'getVideoPlaybackQuality().totalVideoFrames')) > decoded, 'frame decode');
      assert.ok(visibleChange(night, await paintedPixel()), '4K video must paint outside the preview');
      if (video === regular) {
        await command('Emulation.setFocusEmulationEnabled', { enabled: true });
        await studio.action('patch', { pauseOnBlur: true });
        await session.update();
        await command('Emulation.setFocusEmulationEnabled', { enabled: false });
        const second = await pipe.send('Target.createTarget', { url: 'about:blank' });
        await pipe.send('Target.activateTarget', { targetId: second.targetId });
        await eventually(async () => await prop('video', 'paused'), 'pause when backgrounded');
        await command('Page.bringToFront');
        await eventually(async () => (await prop('video', 'paused')) === false, 'resume after refocus');
        await studio.action('patch', { pauseOnBlur: false });
        await session.update();
      }
      console.log('PASS', video === regular ? 'File-backed 4K MP4' : 'fragmented 4K AVC MediaSource', 'play / pause / resume');
    }
    fileToPick = broken;
    await click('.choose');
    await click('[data-source="videos"]');
    await eventually(async () => (await prop('[role=status]', 'textContent')).includes('无法播放'), 'video failure');
    await session.update();
    assert.equal(await evaluate('document.documentElement.dataset.czsWall'), 'on');
    assert.ok(await prop('canvas', 'width'));
    console.log('PASS particle layer survives video failure and refresh');
    const failedID = studio.media().id;
    assert.equal(await prop('.retry', 'hidden'), false);
    await click('.retry');
    await eventually(() => studio.media().id !== failedID, 'explicit retry must renew file capability');
    await eventually(async () => !await prop('.retry', 'hidden'), 'broken video retry must not spin');
    const secondID = studio.media().id;
    await click('.filename');
    await eventually(() => studio.media().id !== secondID, 'same file retry through its name');
    console.log('PASS fresh media identity for retry and clicking the failed file');
    fileToPick = large;
    const previousOpens = nativeOpens;
    await click('.choose');
    await click('[data-source="wallpapers"]');
    await eventually(async () => (await prop('img', 'naturalWidth')) === 3840, 'file-backed 4K PNG');
    assert.equal(nativeOpens, previousOpens + 1);
    assert.ok(visibleChange(night, await paintedPixel()), 'large 4K PNG must paint outside the preview');
    renameSync(library, library + '-moved');
    studio.reload();
    await session.update();
    assert.equal(await prop('.choose', 'hasAttribute("aria-controls")'), false);
    fileToPick = null;
    await click('.choose');
    assert.equal(requestedFolders.at(-1), undefined);
    assert.equal(store.get().media, large);
    assert.equal(await prop('img', 'naturalWidth'), 3840);
    console.log('PASS large file-backed PNG, missing WaifuX folder, default chooser without losing background');
    await click('.forget');
    await click('.forget');
    await eventually(() => store.get().media === null, 'clear selected file');
    assert.equal(await query('video'), 0);
    // Exercise only temporary, explicitly bound sources. Include a real
    // native thumbnail of an image and a video, never a production library.
    const libraryCall = (op, extra) => studio.action('library', { op, ...extra });
    for (let n = (await libraryCall('page')).total; n > 0; --n) {
      const [item] = (await libraryCall('page')).items;
      await libraryCall('drop', { id: item.id });
    }
    renameSync(library + '-moved', library);
    const wxImage = join(library, 'Wallpapers', '01 云海.png');
    const wxVideo = join(library, 'Media', '02 山海.mp4');
    ff('-i', png, '-vf', 'scale=640:360', '-frames:v', '1', wxImage);
    ff('-i', regular, '-vf', 'scale=640:360', '-t', '1', '-an', '-c:v', 'libx264', '-preset', 'ultrafast', wxVideo);
    studio.reload();
    await session.update();
    await click('[data-bg-tab=library]');
    assert.equal(await query('.gallery-pick'), 0);
    await click('[data-lib=waifux]');
    assert.equal(studio.snapshot().library.folders.length, 0, 'binding requires a second click');
    await click('[data-lib=waifux]');
    await eventually(async () => (await prop('.gallery-grid', 'querySelectorAll(".gallery-thumb").length')) === 2,
      'native JPEG covers', 140);
    for (const n of [1, 2]) {
      const thumb = '.gallery-cell:nth-child(' + n + ') img';
      assert.equal(await prop(thumb, 'naturalWidth'), 224);
      assert.equal(await prop(thumb, 'naturalHeight'), 128);
      assert.ok((await prop(thumb, 'src')).startsWith('blob:'));
    }
    assert.equal(await prop('.gallery-grid', 'textContent.includes("/private/")'), false);
    assert.equal(await prop('.content', 'scrollHeight'), await prop('.content', 'clientHeight'));
    assert.ok(!studio.expression().includes(dir));
    await click('.gallery-star');
    await click('[data-filter=favorite]');
    await eventually(async () => (await prop('.gallery-grid', 'children.length')) === 1, 'favorite filter');
    await click('.gallery-pick');
    await eventually(() => store.get().media === wxImage, 'apply library image');
    await click('[data-filter=all]');
    await click('[data-step=random]');
    await eventually(() => store.get().media === wxVideo, 'no repeat on random');
    await eventually(async () => (await prop('.picture video', 'videoWidth')) === 640, 'play selected library video');
    const selectedSrc = await prop('.picture video','src');
    await click('.gallery-pick[aria-pressed=true]');
    assert.equal(await prop('.picture video','src'),selectedSrc);
    console.log('PASS repeated gallery selection preserves the active video URL');
    await eventually(async () => (await prop('.preview canvas', 'width')) === 480, 'real video poster');
    await click('#tab0');
    await click('[data-look-tab=effects]');
    await click('[data-value=still]');
    assert.equal(await prop('.picture video', 'paused'), true);
    assert.equal(await prop('.pause', 'disabled'), true);
    const stillTime = await prop('.picture video', 'currentTime');
    await delay(150);
    assert.equal(await prop('.picture video', 'currentTime'), stillTime);
    await click('[data-value=normal]');
    await eventually(async () => !(await prop('.picture video', 'paused')), 'video resumes after still mode');
    await command('Emulation.setFocusEmulationEnabled', { enabled: true });
    await session.refresh();
    await click('[data-value=eco]');
    const liveUrl = await prop('.picture video', 'src');
    await eventually(async () => !(await prop('.picture video', 'paused')), 'eco plays when active');
    await delay(14400);
    await eventually(async () => await prop('.picture video', 'paused'), 'eco video stops after real inactivity', 40);
    assert.equal(await prop('.picture video', 'src'), liveUrl);
    await at(880, 470);
    await eventually(async () => !(await prop('.picture video', 'paused')), 'eco video wakes on movement');
    assert.equal(await prop('.picture video', 'src'), liveUrl);
    await click('[data-value=normal]');
    await click('#tab1');
    await click('[data-bg-tab=library]');
    console.log('PASS static video, real eco inactivity pause and wake without reloading the media');
    await click('[data-filter=recent]');
    assert.equal(await prop('.gallery-name', 'textContent'), '02 山海.mp4');
    await click('[data-bg-tab=image]');
    await click('[data-setting=brightness]');
    await click('[data-setting=saturation]');
    await click('[data-setting=speed]');
    await click('[data-setting=adaptive]');
    assert.equal(store.get().adaptive, true);
    assert.equal(await prop('.picture video', 'playbackRate'), store.get().speed / 100);
    assert.match(await prop('.picture', 'style.filter'), /brightness.*saturate/);
    assert.ok(parseFloat(await css('html', '--czs-chat-mask')) > store.get().chatMask);
    await command('Emulation.setFocusEmulationEnabled', { enabled: true });
    await evaluate(`(() => {
      const interval = window.setInterval;
      window.setInterval = (fn, ms, ...rest) => {
        if (ms === 900000) globalThis.simulateRotation = fn;
        return interval(fn, ms, ...rest);
      };
    })()`);
    await click('[data-minutes="15"]');
    assert.equal(store.get().rotation, 15);
    await evaluate('globalThis.simulateRotation()');
    await eventually(()=>store.get().media===wxImage,'rotate while tuning the image');
    await evaluate('globalThis.simulateRotation()');
    await eventually(()=>store.get().media===wxVideo,'wrap while tuning');
    await click('[data-bg-tab=library]');
    await evaluate('globalThis.simulateRotation()');
    await delay(125);
    assert.equal(store.get().media, wxVideo,'browsing pauses rotation');
    await studio.action('patch',{backdrop:'tide'});
    await session.update();
    await click('[data-bg-tab=image]');
    await evaluate('globalThis.simulateRotation()');
    await delay(125);
    assert.equal(store.get().backdrop,'tide','built-ins never switch to a local file');
    await studio.action('patch',{backdrop:'file'});
    await session.update();
    await eventually(async () => (await prop('.picture video', 'videoWidth')) === 640, 'return to local video');
    console.log('PASS rotation in tuning view, pause in library and no implicit access from gradients');
    await click('#tab2');
    await click('[data-section=shortcuts]');
    await click('.quiet');
    await evaluate('globalThis.simulateRotation()');
    await delay(100);
    assert.equal(store.get().media, wxVideo, 'quiet mode pauses rotation');
    await click('.quiet');
    await evaluate('globalThis.simulateRotation()');
    await eventually(() => store.get().media === wxImage, 'advance the timer to the next image');
    await eventually(async () => (await prop('.picture img', 'naturalWidth')) === 640, 'rotated image decoded');
    await evaluate('globalThis.simulateRotation()');
    await eventually(async () => (await prop('.picture video', 'videoWidth')) === 640, 'timer wraps to video');
    await click('#tab1');
    await click('[data-bg-tab=image]');
    await click('[data-lib=reset]');
    assert.equal(store.get().rotation, 0);
    assert.equal(await prop('.picture video', 'playbackRate'), 1);
    console.log('PASS simulated rotation clock, pause all and sequential wrap');
    console.log('PASS approved WaifuX import, native covers, favorites, recent, random, video adjustments and reset');
    await click('#tab0');
    assert.equal(await prop('.content', 'clientHeight'), await prop('.content', 'scrollHeight'));
    await click('[data-look-tab=more]');
    for (const [theme, tone] of [['paper', 'light'], ['matcha', 'light'], ['daylight', 'light'],
      ['personal', 'dark'], ['clear', 'dark'], ['galaxy', 'dark']]) {
      await click('[data-value=' + theme + ']');
      assert.equal(await evaluate('document.documentElement.dataset.czsTheme'), theme);
      assert.equal(await evaluate('document.documentElement.dataset.czsTone'), tone);
    }
    await click('[data-setting=shadow]');
    assert.notEqual(await css('p', 'text-shadow'), 'none');
    await click('[data-look-tab=zones]');
    for (const [key, selector] of [['sidebarMask', 'aside'], ['chatMask', '.thread-scroll-container'],
      ['headerMask', 'header'], ['inputMask', '[data-composer-surface-variant]'],
      ['bubbleMask', '[data-user-message-bubble]'], ['codeMask', 'pre']]) {
      await click('[data-setting=' + key + ']');
      const opacity = store.get()[key] / 100;
      assert.ok((await css(selector, 'background-color')).includes('/ ' + opacity), key);
    }
    await click('[data-setting=glassBlur]');
    assert.equal(await css('#popup', 'backdrop-filter'), 'blur(' + store.get().glassBlur + 'px)');
    assert.equal(await prop('.content', 'clientHeight'), await prop('.content', 'scrollHeight'));
    await click('[data-look-tab=sets]');
    await click('.look-name');
    await command('Input.insertText', { text: '夜间编程' });
    await click('.save-look button');
    await eventually(async () => (await prop('[data-look=applyLook]', 'textContent')) === '夜间编程', 'saved look');
    const saved = store.get();
    await click('[data-scene=focus]');
    assert.equal(store.get().theme, 'auto');
    assert.equal(store.get().backdrop, 'none');
    assert.equal(store.get().particles, false);
    await click('[data-look=applyLook]');
    assert.deepEqual(store.get(), saved);
    await click('[data-look=deleteLook]');
    assert.equal(studio.snapshot().library.looks.length, 1);
    await click('[data-look=deleteLook]');
    assert.equal(studio.snapshot().library.looks.length, 0);
    assert.ok(existsSync(wxVideo));
    await click('.reset');
    assert.equal(store.get().theme, 'auto');
    assert.equal(store.get().chatMask, 28);
    console.log('PASS extended palettes, shadow, six region masks, glass blur, compound presets and full appearance reset');
    await click('#tab1');
    await click('[data-bg-tab=library]');
    imports = [png, regular];
    await click('[data-lib=files]');
    await eventually(async () => (await prop('.gallery-grid', 'children.length')) === 4, 'multi-file library');
    await click('[data-filter=image]');
    await eventually(async () => (await prop('.gallery-grid', 'children.length')) === 2, 'image filter');
    await click('[data-lib=manage]');
    const folderCount = studio.snapshot().library.folders.length;
    await click('[data-lib=organize]');
    assert.equal(await prop('[data-lib=done]','hidden'),false);
    await typeKey('Escape','Escape','',27);
    assert.equal(await prop('[data-lib=done]','hidden'),true);
    assert.equal(await prop('[data-bg-view=library]','hidden'),false);
    assert.equal(await prop('[data-filter=image]','getAttribute("aria-pressed")'),'true');
    await click('[data-lib=manage]');
    await click('[data-lib=organize]');
    await click('[data-lib=done]');
    assert.equal(await prop('[data-bg-view=library]','hidden'),false);
    await click('[data-lib=manage]');
    console.log('PASS Done and Escape leave organization mode without leaving the filtered library');
    await click('[data-lib=unbind]');
    assert.equal(studio.snapshot().library.folders.length, folderCount);
    await click('[data-lib=unbind]');
    assert.equal(studio.snapshot().library.folders.length, folderCount - 1);
    await click('[data-lib=return]');
    await click('[data-bg-tab=main]');
    const activeBeforeLoss = studio.media().id;
    renameSync(wxVideo, wxVideo + '.offline');
    studio.checkMedia();
    await session.update();
    assert.equal(await prop('.retry', 'hidden'), false);
    assert.equal(await query('.picture video'), 0);
    renameSync(wxVideo + '.offline', wxVideo);
    studio.checkMedia();
    await session.update();
    assert.notEqual(studio.media().id, activeBeforeLoss);
    await eventually(async () => (await prop('.picture video', 'videoWidth')) === 640, 'recover restored media');
    await click('#tab2');
    await click('[data-section=shortcuts]');
    await click('.native-look');
    assert.equal(store.get().backdrop, 'none');
    assert.equal(store.get().media, wxVideo);
    assert.equal(await evaluate('document.documentElement.hasAttribute("data-czs-wall")'), false);
    assert.equal(await evaluate('document.documentElement.hasAttribute("data-czs-theme")'), false);
    await click('#tab1');
    await click('.forget');
    await click('.forget');
    await eventually(() => store.get().media === null, 'clear fixture after recovery');
    console.log('PASS multi-file library, source revocation and automated restoration of temporarily missing media');
    await click('#tab2');
    await click('[data-section=shortcuts]');
    await click('.remount');
    assert.equal(await prop('.remount', 'textContent'), '确认重载？');
    const previousReads = reads;
    await click('.remount');
    await eventually(async () => (await prop('.token-value', 'textContent')) === 'Token', 'remount via tools');
    assert.equal(await evaluate('document.querySelectorAll("#codex-zh-studio").length'), 1);
    assert.equal(await prop('.panel', 'hidden'), false);
    assert.equal(reads, previousReads);
    console.log('PASS explicit panel-only remount, one instance and no automatic token scan');
    writeFileSync(join(dir, 'sessions', 'standard.jsonl'), sample('standard', 'gpt-6.3-astra', 272003));
    writeFileSync(join(dir, 'sessions', 'long.jsonl'), sample('long', 'gpt-6.3-astra', 272004));
    writeFileSync(join(dir, 'sessions', 'review.jsonl'), sample('review', 'codex-auto-review', 301));
    const old = sample('prior', 'gpt-6.3-astra', 900000).split('\n').map(row => {
      const event = JSON.parse(row);
      if (event.timestamp) event.timestamp = new Date(2026, 11, 23, 23, 59, 59).toISOString();
      return JSON.stringify(event);
    });
    writeFileSync(join(dir, 'archived_sessions', 'prior.jsonl'), old.join('\n'));
    for (let pass = 0; pass < 2; pass++) {
      if (pass) await session.refresh(true);
      await click('.token');
      await eventually(async () => await prop('.stat-hero strong', 'textContent') === '1,444,461', 'history retained after mount');
      await click('[data-page="4"]');
      assert.equal(await prop('.price-model', 'value'), 'gpt-6.3-astra');
      assert.equal(await prop('.price-card', 'children.length'), 12);
      assert.equal(await prop('.price-grid', 'hidden'), true);
      assert.match(await prop('.price-subtotal', 'textContent'), /长档 1 次/);
      assert.equal(await prop('.price-total strong', 'textContent'), '约 $6.53');
      assert.equal(await prop('.price-total strong', 'title'), '$6.528316');
      await click('.price-coverage');
      assert.equal(await prop('.price-explain','open'), true);
      assert.match(await prop('.price-lines','textContent'), /gpt-6.3-astra/);
      assert.match(await prop('.price-omit-review','textContent'), /301/);
      assert.match(await prop('.price-omit-noPrice','textContent'), /153/);
      assert.equal(await prop('.price-lines','scrollWidth'), await prop('.price-lines','clientWidth'));
      await click('.price-coverage');
      assert.match(await prop('.price-coverage', 'textContent'), /未计 454 Token/);
      assert.match(await prop('.price-coverage', 'textContent'), /2026-12-24/);
      assert.equal(await prop('.price-card', 'scrollWidth'), await prop('.price-card', 'clientWidth'));
      assert.ok((await box('.price-total')).border[5] <= (await box('.content')).border[5]);
      assert.equal(await prop('.price-scope', 'children.length'), 5);
      assert.equal(await prop('.price-cny', 'textContent'), pass ? '≈ ¥45.70' : '≈ ¥43.79');
      for (const scope of ['today', 'week', 'last30', 'month', 'all']) {
        await click('[data-cost=' + scope + ']');
        assert.equal(await prop('[data-cost=' + scope + ']', 'getAttribute("aria-pressed")'), 'true');
        assert.equal(await prop('.price-total strong', 'title'), '$6.528316');
      }
      await prop('.price-fx summary', 'scrollIntoView({block:"nearest"})');
      await click('.price-fx summary');
      await prop('.fx-apply', 'scrollIntoView({block:"nearest"})');
      if (!pass) {
        await click('.fx-rate');
        await prop('.fx-rate', 'select()');
        await command('Input.insertText', {text: '7'});
        await prop('[data-cost=week]', 'scrollIntoView({block:"nearest"})');
        await click('[data-cost=week]');
        assert.equal(await prop('.fx-rate','value'), '7');
        assert.match(await prop('.price-fx summary','textContent'), /尚未应用/);
        assert.equal(await prop('.price-cny','textContent'), '≈ ¥43.79');
        await prop('.fx-apply', 'scrollIntoView({block:"nearest"})');
        await saveAcrossTabs('.fx-apply', /汇率已保存/);
        await eventually(async () => await prop('.price-cny','textContent') === '≈ ¥45.70', 'apply local CNY');
      } else {
        await click('.fx-reset');
        await eventually(async () => await prop('.price-cny','textContent') === '≈ ¥43.79', 'restore CNY');
      }
    }
    console.log('PASS automatic Standard rates, whole-request long tier, excluded reviewer and remount');
    console.log('PASS period totals, local FX, restore default and no monitoring tab');
    console.log('PASS delayed prices and exchange rates update the visible estimate after switching away and back');
    await session.stop();
    session = null;
    assert.equal(await evaluate('document.querySelectorAll("#codex-zh-studio,[data-czs-style],[data-czs-wall]").length'), 0);
    assert.equal(await evaluate('document.querySelector(".thread-scroll-container").textContent'), 'Do not touch this text.');
    assert.equal(await content('#custom'), 'Preview options');
    assert.equal(await content('#settings'), '  Settings  ');
    assert.equal(await evaluate('document.documentElement.hasAttribute("data-czs-theme")'), false);
    assert.equal(await evaluate('document.documentElement.hasAttribute("data-czs-width")'), false);
    assert.equal(await css('main', '--thread-content-max-width'), '');
    assert.match(await css('[data-app-shell-frame]', 'background-image'), /linear-gradient/);
    assert.equal(await evaluate('getComputedStyle(document.querySelector("[data-app-shell-surface-backing]"), "::before").backgroundColor'), 'rgb(239, 241, 245)');
    assert.equal(await css('body > .macos-window-backdrop', 'background-color'), 'rgb(232, 235, 239)');
    console.log('PASS file removal, full teardown, mock conversation intact');
  } finally {
    try { await session?.stop(); } finally {
      await studio?.close();
      await pipe.end();
    }
  }
}

const work = realpathSync(mkdtempSync('/private/tmp/czs-render-'));
try { await smoke(work); }
finally { rmSync(work, { recursive: true, force: true, maxRetries: 3 }); }
