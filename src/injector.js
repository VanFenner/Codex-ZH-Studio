// After sleep a throttled timer may run before the first supervisor scan.
// Allow one grace period per heartbeat, never an indefinite extension.
function createStudioHeartbeat(now = () => performance.now()) {
  let lastBeat = now(), lastCheck = lastBeat, graceUntil = 0;
  return {
    beat() { lastBeat = lastCheck = now(); graceUntil = 0; },
    expired() {
      const time = now();
      if (!graceUntil && time - lastCheck > 15000) graceUntil = time + 15000;
      lastCheck = time;
      return time - lastBeat > 32000 && time > graceUntil;
    }
  };
}

// Standalone renderer. Undo all presentation overrides on teardown.
function mountStudio(initial, link, sheets, restored) {
  'use strict';
  const controller = new AbortController();
  const { signal } = controller;
  const listen = (node, event, handler, options = {}) =>
    node.addEventListener(event, handler, { ...options, signal });
  const el = (name, cls) => {
    const node = document.createElement(name);
    if (cls) node.className = cls;
    return node;
  };
  const root = document.documentElement;
  // A dropped debugger can leave the previous isolated world alive.
  document.querySelector('#codex-zh-studio[data-czs-owned]')?.dispatchEvent(new Event('czs-unmount'));
  const original = ['data-czs-wall', 'data-czs-glass', 'data-czs-theme', 'data-czs-tone',
    'data-czs-width', 'data-czs-size', 'data-czs-code', 'data-czs-shadow'].map(k => [k, root.getAttribute(k)]);
  const sheet = name => {
    if (!initial.preview || !sheets.localLinks) {
      const tag = el('style');
      tag.textContent = sheets[name];
      return tag;
    }
    const tag = el('link');
    tag.rel = 'stylesheet';
    tag.href = '../src/' + name + '.css';
    listen(tag, 'load', () => place());
    return tag;
  };
  const style = sheet('surface');
  style.setAttribute('data-czs-style', '');
  const dimensions = el('style');
  dimensions.setAttribute('data-czs-style', '');
  const host = el('div');
  host.id = 'codex-zh-studio';
  host.setAttribute('data-czs-owned', '');
  // Capture-phase desktop handlers see the host of the closed shadow tree.
  // Mark that host so printable keys stay in Studio's focused text field.
  host.setAttribute('data-codex-character-input-boundary', 'true');
  host.setAttribute('data-prevent-composer-focus-restoration', 'true');
  host.setAttribute('data-codex-shortcut-capture', 'true');
  host.setAttribute('data-codex-escape-boundary', 'true');
  const shadow = host.attachShadow({ mode: initial.preview ? 'open' : 'closed' });
  const skin = sheet('panel');
  const shell = el('div', 'studio');
  const paths = {
    mark: '<path d="M3 16 11 3h7L10 16z" fill="currentColor" stroke="none"/><path d="m11 21 6-10h5l-6 10z" fill="currentColor" opacity=".6" stroke="none"/>',
    close: '<path d="m6 6 12 12M6 18 18 6"/>',
    edit: '<path d="m15 5 4 4M4 20l5-1L20 8a2.8 2.8 0 0 0-4-4L5 15z"/>',
    grip: '<path stroke-width="3" d="M9 5h.01M15 5h.01M9 12h.01M15 12h.01M9 19h.01M15 19h.01"/>',
    user: '<circle cx="12" cy="7.5" r="3.5"/><path d="M4.5 20v-1a6 6 0 0 1 6-6h3a6 6 0 0 1 6 6v1"/>',
    check: '<path d="m5 12 4 4L19 6"/>',
    spark: '<path d="M11 3c1.5 6 3 7.5 9 9-6 1-7.5 3-9 9-1-6-3-8-9-9 6-1.5 8-3 9-9ZM19 2v5m-2.5-2.5h5"/>',
    upload: '<path d="M12 15V3m0 0L7 8m5-5 5 5M4 14v4a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-4"/>',
    folder: '<path d="M3 6a2 2 0 0 1 2-2h5l2 3h7a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2zM3 10h18"/>',
    film: '<rect x="3" y="5" width="18" height="14" rx="3"/><path d="m10 9 5 3-5 3z"/>',
    layers: '<path d="m3 8 9-5 9 5-9 5zM3 12l9 5 9-5M3 16l9 5 9-5"/>',
    screen: '<rect x="3" y="4" width="18" height="13" rx="2"/><path d="M8 21h8m-4-4v4"/>',
    down: '<path d="m6 9 6 6 6-6"/>',
    pause: '<path stroke-width="3" d="M8 5v14m8-14v14"/>',
    play: '<path d="m7 4 12 8-12 8Z"/>',
    sliders: '<path d="M3 7h5m4 0h9M3 17h9m4 0h5"/><circle cx="10" cy="7" r="2.5"/><circle cx="14" cy="17" r="2.5"/>',
    lock: '<rect x="5" y="10" width="14" height="11" rx="3"/><path d="M8 10V7a4 4 0 0 1 8 0v3m-4 7v-3"/>',
    media: '<rect x="3" y="4" width="18" height="16" rx="3"/><circle cx="9" cy="10" r="2"/><path d="m21 15-5-4-9 9"/>',
    bars: '<path d="M5 19v-6m7 6V5m7 14V9" stroke-width="2.5"/>',
    reset: '<path d="M4 10a8 8 0 1 1 1 7M4 4v6h6"/>',
    clear: '<path d="M4 20 20 4"/><circle cx="12" cy="12" r="9"/>'
  };
  const icon = name => '<svg width="16" height="16" viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round">' + paths[name] + '</svg>';
  const range = (key, title, min, max, step = 1) => `
    <label class="range"><span>${title}</span><input type="range" aria-label="${title}" min="${min}" max="${max}" step="${step}" data-setting="${key}"><output></output></label>`;
  const toggle = (key, label, helper) => `
    <label class="row toggle" title="${helper}"><span>${label}</span><input type="checkbox" role="switch" data-setting="${key}"></label>`;
  const tabs = ['外观', '背景', '效率', '账号'];
  const themes = { auto: '跟随', light: '浅色', dark: '深色', glass: '毛玻璃' };
  const presets = { none: '关闭', tide: '潮汐', peach: '晨曦', night: '星夜' };
  const sourceTile = (key, symbol, name, folder) =>
    '<button data-source="' + key + '">' + icon(symbol) + '<span>' + name + '<small>' + folder + '</small></span></button>';
  const buttons = (key, labels, cls = '') => Object.entries(labels).map(([k, name]) =>
    '<button data-key="' + key + '" data-value="' + k + '" class="' + cls + '" aria-label="' + name + '">' +
    (cls ? '<i class="' + k + '">' + (k === 'none' ? icon('clear') : '') + '</i>' : '') + name + '</button>').join('');
  // Static strings only. Paths, file names and error messages never enter HTML.
  shell.innerHTML = `
    <div class="world" aria-hidden="true"><div class="picture"></div><canvas class="ambient-fx" width="0" height="0" hidden></canvas></div>
    <canvas class="cursor-fx" aria-hidden="true" width="0" height="0" hidden></canvas>
    <div class="dock">
      <span class="grip" title="拖动位置">${icon('grip')}</span>
      <button class="token" title="读取本机 Token 统计" aria-label="读取本机 Token 统计">${icon('bars')}<span class="token-value">Token</span></button>
      <b></b><button class="gear" aria-label="控制中心" aria-expanded="false" title="控制中心">${icon('sliders')}</button>
    </div>
    <section class="panel" role="dialog" aria-label="Codex ZH Studio 控制中心" hidden>
      <header class="drag">
        <span class="brand">${icon('mark')}<strong>Studio</strong><em>ZH</em></span>
        <button class="profile" data-goto="3">${icon('user')}<span>本机账号</span></button>
        <button class="close" title="收起" aria-label="收起控制中心">${icon('close')}</button>
      </header>
      <nav role="tablist">${tabs.map((t, i) =>
        '<button id="tab' + i + '" role="tab" aria-controls="pane' + i + '" data-tab="' + i + '">' + t + '</button>').join('')}</nav>
      <div class="content">
        <div class="pane" role="tabpanel" aria-labelledby="tab0" id="pane0">
          ${studioAppearanceMarkup({ range, toggle, buttons, icon, themes })}
        </div>
        <div class="pane" role="tabpanel" aria-labelledby="tab1" id="pane1">
          <div class="subnav segments">
            <button data-bg-tab="main">常用</button><button data-bg-tab="library">素材库</button>
            <button data-bg-tab="image">画面</button>
          </div>
          <div data-bg-view="main">
          <div class="scene">
            <div class="preview"></div>
            <div class="shade"></div>
            <div class="caption"><small></small><strong></strong></div>
            <button class="pause" aria-label="暂停视频" hidden>${icon('pause')}</button>
            <button class="choose">${icon('upload')}选择文件<span hidden>${icon('down')}</span></button>
          </div>
          <div class="file-locations" id="file-locations" role="group" aria-label="背景文件位置" hidden>
            <div class="row"><strong>WaifuX</strong><button data-source="waifux">${icon('folder')}打开根目录</button></div>
            <div class="location-grid">
              ${sourceTile('wallpapers', 'media', '壁纸图片', 'Wallpapers')}
              ${sourceTile('videos', 'film', '动态视频', 'Media')}
              ${sourceTile('covers', 'layers', '封面图片', 'Covers')}
              ${sourceTile('screensaver', 'screen', '屏保素材', 'ScreenSaverMedia')}
            </div>
            <button class="other-location" data-source="">${icon('folder')}其他位置…</button>
          </div>
          <div class="background-settings">
            <div class="choices swatches">${buttons('backdrop', presets, 'tile')}</div>
            <div class="stored" hidden>
              <button class="filename">${icon('media')}<span></span></button>
              <button class="retry" hidden>重试</button>
              <button class="favorite-current" data-lib="favorite" aria-label="收藏当前文件">☆</button>
              <button class="forget">移除</button>
            </div>
            <hr>
            ${range('opacity', '不透明度', 0, 100)}
            ${range('blur', '背景模糊', 0, 24)}
            <div class="row fit"><span>画面适配</span><div class="segments">${buttons('fit', { cover: '铺满', contain: '完整', fill: '拉伸' })}</div></div>
          </div>
          </div>
          ${galleryMarkup({ range, toggle, icon })}
        </div>
        <div class="pane" role="tabpanel" aria-labelledby="tab2" id="pane2">
        </div>
        <div class="pane" role="tabpanel" aria-labelledby="tab3" id="pane3"></div>
      </div>
      <footer><span class="led"></span><span role="status" aria-live="polite"></span><span class="end">v0.3</span></footer>
    </section>`;
  shadow.append(skin, shell);
  document.head.append(style, dimensions);
  document.body.append(host);
  const $ = sel => shell.querySelector(sel);
  const all = sel => [...shell.querySelectorAll(sel)];
  const panel = $('.panel'), dock = $('.dock'), picture = $('.picture'), canvas = $('canvas');
  const choose = $('.choose'), locations = $('.file-locations'), forget = $('.forget');
  const locationButtons = all('[data-source]');
  function showLocations(open) {
    locations.hidden = !open;
    $('.background-settings').hidden = open;
    if (choose.hasAttribute('aria-controls')) choose.setAttribute('aria-expanded', String(open));
  }
  function setLocations(sources = []) {
    const available = sources.includes('waifux');
    for (const b of locationButtons) b.hidden = !!b.dataset.source && !sources.includes(b.dataset.source);
    choose.querySelector('span').hidden = !available;
    if (available) {
      choose.setAttribute('aria-controls', locations.id);
      choose.setAttribute('aria-expanded', String(!locations.hidden));
    } else {
      choose.removeAttribute('aria-controls');
      choose.removeAttribute('aria-expanded');
      showLocations(false);
    }
  }
  setLocations(initial.mediaSources);
  const dark = matchMedia('(prefers-color-scheme: dark)');
  const reduced = matchMedia('(prefers-reduced-motion: reduce)');
  let settings = { ...initial.settings }, file = initial.file, missing = initial.missing;
  let tab = restored?.tab ?? 1, quiet = restored?.quiet ?? false, paused = false;
  let currentKey, media, sourceUrl, sourceLife, saveTimer, pending = {}, inFlight;
  let confirmed = { ...initial.settings }, revision = initial.revision ?? 0;
  let noteTimer, confirmTimer, dragging, manualPanel, failed = false;
  const heartbeat = createStudioHeartbeat();
  const tools = mountStudioTools({ shell, icons: icon, listen, link, signal, initial, notify: message,
    flush, update, inspect: inspectSurface });
  const accounts = mountStudioAccounts({ shell, icon, listen, link, signal, notify: message, preview: initial.preview });
  const status = $('[role=status]');
  let libraryBusy = false, saving, luma, retryTimer;
  const appearance = mountStudioAppearance({ shell, listen, signal, change, library, notify: message });
  const effects = mountStudioEffects({ host, shell, canvas, cursor: $('.cursor-fx'), listen, signal, reduced, playback: move });
  const gallery = mountStudioGallery({ shell, listen, link, signal, library, notify: message, change,
    showLocations, preview: initial.preview,
    canRotate: () => effects.canPlay() && !paused && document.hasFocus() && !choose.disabled && !libraryBusy });
  appearance.update(initial.library?.looks);
  gallery.update(initial);
  function message(value = '', error = false, permanent = false) {
    clearTimeout(noteTimer);
    status.textContent = value || (initial.preview ? '离线预览 · 仅在本页生效' : '本机运行');
    $('footer').classList.toggle('warning', error);
    if (value && !permanent) noteTimer = setTimeout(() => message(), 3200);
  }
  function inspectSurface() {
    const check = (status, detail) => ({ name: '窗口画面', status, detail });
    if (!host.isConnected || !style.isConnected || !dimensions.isConnected) return check('fail', '面板或样式已失效');
    if (settings.backdrop === 'none') return check('skip', '未开启壁纸');
    if (settings.backdrop === 'file') {
      if (missing || failed || media?.error) return check('fail', '请在背景页重试');
      if (!media || !(media.videoWidth || media.naturalWidth)) return check('warn', '等待解码');
    }
    if (!settings.opacity) return check('warn', '壁纸不透明度为 0');
    const layer = document.querySelector('#root [data-app-shell-surface-backing]');
    if (layer) {
      const before = getComputedStyle(layer, '::before');
      if (before.content !== 'none' && (before.backgroundImage !== 'none' ||
          before.backgroundColor !== 'rgba(0, 0, 0, 0)')) return check('warn', '可能有遮挡');
    }
    return check('ok', '图层已就绪');
  }
  function place() {
    const pad = 12, w = dock.offsetWidth, h = dock.offsetHeight;
    const sx = Math.max(0, innerWidth - 2 * pad - w), sy = Math.max(0, innerHeight - 2 * pad - h);
    const left = pad + (settings.x === null ? Math.min(8, sx) : sx * settings.x);
    const top = pad + (settings.y === null ? Math.max(0, sy - 52) : sy * settings.y);
    dock.style.left = Math.round(left) + 'px';
    dock.style.top = Math.round(top) + 'px';
    if (!panel.hidden) {
      const x = manualPanel?.left ?? left + (left > sx / 2 ? w - panel.offsetWidth : 0);
      const y = manualPanel?.top ?? (top >= panel.offsetHeight + 20 ? top - panel.offsetHeight - 10 : top + h + 10);
      panel.style.left = Math.round(Math.max(pad, Math.min(x, innerWidth - pad - panel.offsetWidth))) + 'px';
      panel.style.top = Math.round(Math.max(pad, Math.min(y, innerHeight - pad - panel.offsetHeight))) + 'px';
    }
  }
  function show(next) {
    showLocations(false);
    const opening = panel.hidden && next !== null;
    panel.hidden = next === null;
    accounts.show(next === 3, opening);
    if (next !== 2) tools.hide();
    if (next !== 0) appearance.reset();
    if (next !== 1) gallery.reset();
    $('.gear').setAttribute('aria-expanded', String(!panel.hidden));
    if (!panel.hidden) {
      tab = next;
      all('[role=tab]').forEach((b, i) => {
        b.setAttribute('aria-selected', String(i === tab));
        b.tabIndex = i === tab ? 0 : -1;
      });
      all('.pane').forEach((p, i) => { p.hidden = i !== tab; });
      $('.content').scrollTop = 0;
      place();
    }
  }

  function reconcile() {
    settings = { ...confirmed, ...inFlight, ...pending };
    render();
  }
  function flush() {
    clearTimeout(saveTimer);
    saveTimer = null;
    if (signal.aborted) return false;
    if (inFlight) return saving;
    if (!Object.keys(pending).length) return true;
    inFlight = pending;
    pending = {};
    saving = savePatch();
    return saving;
  }
  async function savePatch() {
    let result;
    try { result = await link.send('patch', inFlight); }
    catch { /* Restore the latest confirmed snapshot below. */ }
    if (signal.aborted) return;
    // A running pre-upgrade daemon acknowledges with a boolean.
    if (result === true) Object.assign(confirmed, inFlight);
    inFlight = null;
    if (!result?.settings || !update(result)) reconcile();
    if (result?.error === 'settingsChanged') {
      message('配置已变化，本次未写入，请重新检查设置', true);
      result = null;
    } else if (!result) message('设置未能保存', true);
    const next = saveTimer ? true : await flush();
    return !!result && next;
  }
  async function library(payload) {
    if (libraryBusy || signal.aborted) return false;
    libraryBusy = true;
    try {
      if (!await flush() || signal.aborted) return false;
      const result = await link.send('library', payload);
      if (result?.error === 'settingsChanged') {
        message('配置或素材库已变化，请刷新后重试', true);
        return false;
      }
      if (!result || signal.aborted) return false;
      return update(result);
    } catch {
      const reason = { saveLook: '请用不重复的短名称，最多 12 组', applyLook: '组合素材不可用，请检查文件',
        step: '本分类没有其他可用素材', select: '素材不可用，请刷新列表', files: '请选择支持的图片或视频',
        folder: '无法绑定目录，请检查权限', waifux: 'WaifuX 目录不可用' };
      if (!signal.aborted) message(reason[payload.op] || '操作未完成，请刷新后重试', true);
      return false;
    } finally { libraryBusy = false; }
  }
  function change(patch, later = false) {
    Object.assign(settings, patch);
    Object.assign(pending, patch);
    render();
    if (later) {
      clearTimeout(saveTimer);
      saveTimer = setTimeout(flush, 160);
    } else flush();
  }
  function move() {
    if (media?.tagName === 'VIDEO') {
      if (media.playbackRate !== settings.speed / 100) media.playbackRate = settings.speed / 100;
      if (!paused && effects.canPlay() && media.src && !failed) {
        if (media.paused) media.play().catch(err => {
          if (err.name === 'NotAllowedError' && !signal.aborted) {
            paused = true;
            pauseButton();
            message('请点击播放按钮启动视频');
          }
        });
      } else media.pause();
    }
  }

  function clearSource() {
    clearTimeout(retryTimer);
    sourceLife?.abort();
    if (media) {
      if (media.tagName === 'VIDEO') media.pause();
      media.removeAttribute('src');
      if (media.tagName === 'VIDEO') media.load();
      media.remove();
      media = null;
    }
    $('.preview').style.removeProperty('background-image');
    $('.preview').replaceChildren();
    if (sourceUrl) { URL.revokeObjectURL(sourceUrl); sourceUrl = null; }
  }
  function pauseButton() {
    const b = $('.pause');
    b.hidden = media?.tagName !== 'VIDEO';
    const still = settings.powerMode === 'still';
    b.disabled = still;
    b.innerHTML = icon(still ? 'media' : paused || quiet ? 'play' : 'pause');
    b.title = still ? '静帧模式，可在外观 → 动效中切换' : paused || quiet ? '播放视频' : '暂停视频';
    b.setAttribute('aria-label', b.title);
  }
  function sample(target, video) {
    const w = video ? target.videoWidth : target.naturalWidth;
    const h = video ? target.videoHeight : target.naturalHeight;
    if (!w || !h) return;
    try {
      const poster = el('canvas');
      poster.width = 480;
      poster.height = Math.min(960, Math.max(1, Math.round(480 * h / w)));
      const ctx = poster.getContext('2d');
      ctx.drawImage(target, 0, 0, poster.width, poster.height);
      if (video) $('.preview').replaceChildren(poster);
      const tiny = el('canvas');
      tiny.width = tiny.height = 16;
      const sampler = tiny.getContext('2d');
      sampler.drawImage(poster, 0, 0, 16, 16);
      const pixels = sampler.getImageData(0, 0, 16, 16).data;
      let sum = 0;
      for (let i = 0; i < pixels.length; i += 4) {
        sum += 0.21 * pixels[i] + 0.72 * pixels[i+1] + 0.07 * pixels[i+2];
      }
      luma = sum / (256 * 255);
      if (settings.adaptive) render();
    } catch { /* frame sampling is optional */ }
  }
  async function loadFile(forceFile = false, retried = false) {
    clearSource();
    failed = false;
    const info = file;
    const video = info.kind === 'video';
    const target = el(video ? 'video' : 'img');
    const life = sourceLife = new AbortController();
    const fail = () => {
      if (life.signal.aborted) return;
      failed = true;
      clearSource();
      render();
      message('无法播放，请换用 H.264、WebM 或图片', true, true);
      if (!retried) retryTimer = setTimeout(() => {
        if (!signal.aborted && failed && file?.id === info.id && settings.backdrop === 'file') {
          message();
          void loadFile(true, true);
          render();
        }
      }, 3000);
    };
    const fallback = () => {
      if (!life.signal.aborted) void loadFile(true, retried);
    };
    if (video) {
      target.muted = true;
      target.defaultMuted = true;
      target.loop = true;
      target.playsInline = true;
      target.disablePictureInPicture = true;
    } else target.alt = '';
    media = target;
    picture.append(target);
    pauseButton();
    try {
      const url = await link.source(target, info, life.signal, forceFile, fallback);
      if (life.signal.aborted) { URL.revokeObjectURL(url); return; }
      sourceUrl = url;
      target.addEventListener('error', fail, { signal: life.signal });
      target.addEventListener(video ? 'loadeddata' : 'load', () => sample(target, video),
        { signal: life.signal, once: true });
      target.src = url;
      if (!video) $('.preview').style.backgroundImage = 'url("' + url + '")';
      move();
    } catch { fail(); }
  }

  const sizing = { chatWidth: ['width', 800], textSize: ['size', 15], codeSize: ['code', 13] };
  function render() {
    const opt = settings;
    const theme = root.dataset.theme;
    const systemDark = theme === 'light' || theme === 'dark' ? theme === 'dark' : dark.matches;
    const key = opt.backdrop === 'file' ? file?.id ?? 'none' : opt.backdrop;
    if (currentKey !== key) luma = undefined;
    const palette = studioPalette(opt, systemDark, luma);
    shell.dataset.mode = palette.mode;
    const ambient = effects.update(opt, quiet);
    appearance.effects(opt, quiet, reduced.matches);
    shell.toggleAttribute('data-glass', palette.glass);
    if (opt.theme === 'auto') root.removeAttribute('data-czs-theme');
    else root.dataset.czsTheme = opt.theme;
    root.dataset.czsTone = palette.tone;
    root.toggleAttribute('data-czs-shadow', !!opt.shadow);
    let vars = palette.variables;
    for (const [key, [suffix]] of Object.entries(sizing)) {
      const n = opt[key];
      root.toggleAttribute('data-czs-' + suffix, Number.isInteger(n) && n > 0);
      if (Number.isInteger(n) && n > 0) vars += '--czs-' + suffix + ':' + n + 'px;';
    }
    const css = vars ? ':root{' + vars + '}' : '';
    if (dimensions.textContent !== css) dimensions.textContent = css;
    const visual = key === 'none' ? 'none' : opt.backdrop;
    if (currentKey !== key) {
      currentKey = key;
      clearSource();
      failed = false;
      paused = false;
      message();
      if (visual === 'file') void loadFile();
    }
    if (ambient || (visual !== 'none' && !failed)) root.dataset.czsWall = 'on';
    else root.removeAttribute('data-czs-wall');
    root.toggleAttribute('data-czs-glass', palette.glass);
    shell.dataset.bg = visual;
    picture.style.opacity = String(opt.opacity / 100);
    const filters = [opt.brightness === 100 ? '' : 'brightness(' + opt.brightness + '%)',
      opt.saturation === 100 ? '' : 'saturate(' + opt.saturation + '%)'].filter(Boolean);
    $('.preview').style.filter = filters.join(' ');
    if (opt.blur) filters.push('blur(' + opt.blur + 'px)');
    picture.style.filter = filters.join(' ');
    picture.style.inset = '-' + opt.blur * 2 + 'px';
    picture.style.setProperty('--fit', opt.fit);
    $('.caption small').textContent = visual === 'file' ? (file.kind === 'video' ? '本地视频' : '本地图片') : '当前背景';
    $('.caption strong').textContent = visual === 'file' ? file.name : visual === 'none' ? '原生背景' : presets[visual];
    $('.stored').hidden = !file && !missing;
    $('.filename span').textContent = file?.name ?? '文件暂不可用';
    $('.filename').disabled = !file && !missing;
    $('.retry').hidden = !missing && !failed;
    $('.filename').title = file?.name ?? '';
    if (missing && opt.backdrop === 'file') message('文件不可用，恢复后会自动重载', true, true);
    gallery.render(opt, file);
    pauseButton();
    all('[data-key]').forEach(b => b.setAttribute('aria-pressed', String(opt[b.dataset.key] === b.dataset.value)));
    all('[data-setting]').forEach(input => {
      const key = input.dataset.setting;
      const val = key === 'inputMask' ? palette.inputMask : opt[key];
      if (input.type === 'checkbox') {
        const forced = key === 'pauseOnBlur' && opt.powerMode !== 'normal';
        input.disabled = forced;
        input.checked = forced || val;
      }
      else if (input.type === 'color') input.value = val;
      else {
        const native = Object.hasOwn(sizing, key) && val === 0;
        input.value = native ? sizing[key][1] : val;
        input.style.setProperty('--pct', (input.value - input.min) * 100 / (input.max - input.min) + '%');
        const unit = key === 'density' ? '' : key === 'blur' || key === 'glassBlur' || Object.hasOwn(sizing, key) ? 'px' : '%';
        input.nextElementSibling.textContent = native ? '原生' : key === 'speed' ? (val / 100).toFixed(2) + '×' : val + unit;
        const noFx = !opt.particles && !opt.pointerTrail && opt.clickEffect === 'off';
        input.disabled = (key === 'density' && !opt.particles) || (key.startsWith('fx') && noFx);
      }
    });
    $('.quiet').innerHTML = icon(quiet ? 'play' : 'pause') + (quiet ? '恢复动态效果' : '暂停所有动态效果');
    move();
    if (!dragging) place();
  }
  function update(data) {
    if (signal.aborted || !data?.settings || (data.revision ?? 0) < revision) return false;
    revision = data.revision ?? 0;
    confirmed = { ...data.settings };
    file = data.file;
    if (missing && !data.missing) message();
    missing = data.missing;
    setLocations(data.mediaSources);
    gallery.update(data);
    appearance.update(data.library?.looks);
    reconcile();
    return true;
  }
  listen(shell, 'input', e => {
    if (!e.isTrusted) return;
    const input = e.target;
    if (input.dataset.setting === 'inputMask') return change({ inputMask: Number(input.value), inputMaskExplicit: true }, true);
    if (input.type === 'color' && input.dataset.setting) return change({ theme: 'personal', [input.dataset.setting]: input.value }, true);
    if (input.dataset.setting) change({ [input.dataset.setting]: input.type === 'range' ? Number(input.value) : input.checked }, input.type === 'range');
  });
  listen(shell, 'change', () => flush());
  listen(shell, 'click', async e => {
    const b = e.target.closest('button');
    if (!b || !e.isTrusted || b.disabled) return;
    e.stopPropagation();
    if (b.matches('.token')) { show(2); tools.show('usage', true); return; }
    if (b.dataset.goto) return show(Number(b.dataset.goto));
    if (b.dataset.tab) return show(Number(b.dataset.tab));
    if (b.dataset.key) return change({ [b.dataset.key]: b.dataset.value });
    if (b.matches('.gear')) return show(panel.hidden ? tab : null);
    if (b.matches('.close')) { show(null); $('.gear').focus(); return; }
    if (b.matches('.reset')) return change(studioAppearanceDefaults);
    if (b.matches('.native-look')) {
      change({ ...studioAppearanceDefaults, backdrop: 'none', rotation: 0, brightness: 100,
        saturation: 100, speed: 100, opacity: 64, fit: 'cover', blur: 2 });
      return;
    }
    if (b.matches('.relocate')) { manualPanel = null; return change({ x: null, y: null }); }
    if (b.matches('.quiet')) { quiet = !quiet; return render(); }
    if (b.matches('.pause')) { paused = quiet ? false : !paused; quiet = false; return render(); }
    if (b.matches('.retry') || (b.matches('.filename') && (failed || missing))) {
      clearTimeout(retryTimer);
      b.disabled = true;
      try {
        const result = await link.send('retry', {});
        if (result?.error === 'settingsChanged') message('配置已变化，请检查当前选择后重试', true);
        else update(result);
      }
      catch { if (!signal.aborted) message('仍无法读取，请检查原文件', true); }
      finally { b.disabled = false; }
      return;
    }
    if (b.matches('.filename')) return change({ backdrop: 'file' });
    if (b === choose && choose.hasAttribute('aria-controls')) {
      showLocations(locations.hidden);
      if (initial.preview && !locations.hidden) message('预览仅筛选类型，桌面端可定位目录');
      $('.content').scrollTop = 0;
      return;
    }
    if (!b.matches('.choose, .forget, [data-source]')) return;
    if (b.matches('.forget') && b.textContent !== '确认移除') {
      b.textContent = '确认移除';
      clearTimeout(confirmTimer);
      confirmTimer = setTimeout(() => { b.textContent = '移除'; }, 3000);
      return;
    }
    const remove = b === forget;
    const source = b.dataset.source;
    showLocations(false);
    choose.disabled = forget.disabled = true;
    if (remove) b.textContent = '移除';
    try {
      const result = await link.send(remove ? 'forget' : 'choose', source ? { source } : {});
      if (result?.error === 'settingsChanged') message('配置已变化，请检查当前选择后重试', true);
      else if (result?.error === 'unsupportedMedia') message('文件格式不支持，请选择常用图片、MP4 或 WebM', true);
      else if (result?.error === 'folderUnavailable') message('目录不可用，请改用「其他位置」', true);
      else if (result) update(result);
    } catch {
      message(remove ? '未能清除选择' : '未能选择背景，请检查文件或目录后重试', true);
    } finally { choose.disabled = forget.disabled = false; }
  });
  listen(shell, 'keydown', e => {
    e.stopPropagation();
    if (e.key === 'Escape' && !locations.hidden) {
      showLocations(false);
      choose.focus({ preventScroll: true });
      return;
    }
    if (e.key === 'Escape' && !panel.hidden) { show(null); $('.gear').focus(); }
    if (e.target.matches('[role=tab]') && ['ArrowLeft', 'ArrowRight'].includes(e.key)) {
      e.preventDefault();
      show((tab + (e.key === 'ArrowRight' ? 1 : tabs.length - 1)) % tabs.length);
      $('#tab' + tab).focus();
    }
  });

  for (const handle of [$('.grip'), $('.drag')]) {
    listen(handle, 'pointerdown', e => {
      if (!e.isTrusted || e.button !== 0 || e.target.closest('button')) return;
      e.preventDefault();
      const node = handle.closest('.dock') || panel;
      const rect = node.getBoundingClientRect();
      dragging = { node, dx: e.clientX - rect.x, dy: e.clientY - rect.y };
      handle.setPointerCapture(e.pointerId);
    });
    listen(handle, 'pointermove', e => {
      if (!dragging || !handle.hasPointerCapture(e.pointerId)) return;
      const { node, dx, dy } = dragging;
      node.style.left = Math.max(8, Math.min(e.clientX - dx, innerWidth - node.offsetWidth - 8)) + 'px';
      node.style.top = Math.max(8, Math.min(e.clientY - dy, innerHeight - node.offsetHeight - 8)) + 'px';
    });
    listen(handle, 'lostpointercapture', () => {
      if (dragging?.node === dock) {
        manualPanel = null;
        const rect = dock.getBoundingClientRect();
        const fraction = (value, span) => Math.max(0, Math.min(1, (value - 12) / Math.max(1, span - 24)));
        dragging = null;
        change({ x: fraction(rect.x, innerWidth - rect.width), y: fraction(rect.y, innerHeight - rect.height) });
      } else if (dragging?.node === panel) {
        const { left, top } = panel.getBoundingClientRect();
        manualPanel = { left, top };
      }
      dragging = null;
    });
  }
  listen(window, 'resize', place);
  listen(dark, 'change', () => render());
  listen(reduced, 'change', () => render());
  const observer = new MutationObserver(() => render());
  observer.observe(root, { attributes: true, attributeFilter: ['data-theme'] });
  message();
  render();
  show(restored?.open || (!restored && initial.preview) ? tab : null);

  const watchdog = initial.preview ? null : setInterval(() => {
    if (heartbeat.expired()) api.destroy();
  }, 10000);
  const api = {
    update, input: link.input, receive: link.receive,
    alive() {
      heartbeat.beat();
      return host.isConnected && style.isConnected && dimensions.isConnected && !signal.aborted;
    },
    destroy() {
      const saved = { open: !panel.hidden, tab, quiet };
      if (signal.aborted) return saved;
      controller.abort();
      clearInterval(watchdog);
      clearTimeout(noteTimer);
      clearTimeout(confirmTimer);
      clearTimeout(saveTimer);
      observer.disconnect();
      tools.destroy();
      clearSource();
      link.close();
      host.remove();
      style.remove();
      dimensions.remove();
      for (const [name, value] of original) {
        if (value === null) root.removeAttribute(name);
        else root.setAttribute(name, value);
      }
      return saved;
    }
  };
  listen(host, 'czs-unmount', () => api.destroy());
  return api;
}
