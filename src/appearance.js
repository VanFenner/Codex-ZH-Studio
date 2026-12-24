// Palette controls are static. Only validated numbers and six-digit colours
// are turned into CSS, and user-defined names always go through textContent.
const studioAppearanceDefaults = {
  theme: 'auto', density: 40, particles: false, pauseOnBlur: true,
  effect: 'glow', clickEffect: 'off', pointerTrail: false, powerMode: 'normal',
  fxSpeed: 100, fxSize: 100, fxOpacity: 100,
  chatWidth: 0, textSize: 0, codeSize: 0, sidebarMask: 52, chatMask: 28, headerMask: 48,
  inputMask: 100, inputMaskExplicit: false, bubbleMask: 90, codeMask: 96, glassBlur: 16, shadow: 0, adaptive: false,
  baseColor: '#172333', textColor: '#eff5f8'
};

const studioEffects = { glow: '微光', sakura: '樱花', stardust: '星尘', snow: '落雪', meteor: '流星' };
const studioPower = { normal: '标准', eco: '低功耗', still: '静帧' };

function studioAppearanceMarkup({ range, toggle, buttons, icon, themes }) {
  const more = { paper: '暖纸张', matcha: '护眼青', daylight: '日光玻璃', galaxy: '星海夜幕', clear: '极致透明', personal: '自定义' };
  return `
    <div class="subnav">
      <div class="segments">
        <button data-look-tab="main">常用</button><button data-look-tab="more">主题</button>
        <button data-look-tab="effects">动效</button>
        <button data-look-tab="zones">分区</button><button data-look-tab="sets">组合</button>
      </div>
      <button class="reset" title="重置外观" aria-label="重置外观">${icon('reset')}</button>
    </div>
    <div data-look-view="main">
      <div class="choices themes">${buttons('theme', themes, 'tile')}</div>
      <hr>
      ${range('chatWidth', '对话宽度', 560, 1440, 20)}
      ${range('textSize', '正文字号', 12, 24)}
      ${range('codeSize', '代码字号', 11, 22)}
      <hr>
      ${toggle('particles', '背景粒子', '启用当前选中的背景效果')}
      <button class="fx-shortcut">动效设置 <span></span>${icon('down')}</button>
      <hr>
      ${toggle('pauseOnBlur', '失焦时暂停', '低功耗和静帧模式下自动暂停，返回标准后恢复原设置')}
    </div>
    <div data-look-view="effects" hidden>
      <div class="fx-choices" role="group" aria-label="背景粒子">
        ${Object.entries({ off: '关闭', ...studioEffects }).map(([key, label]) =>
          '<button data-effect="' + key + '"><i aria-hidden="true"></i>' + label + '</button>').join('')}
      </div>
      <div class="row fx-click"><span>点击效果</span><div class="segments">
        ${buttons('clickEffect', { off: '关闭', ripple: '涟漪', fireworks: '烟花' })}
      </div></div>
      ${toggle('pointerTrail', '光标拖尾', '鼠标移动时留下短暂的星光')}
      ${range('density', '粒子密度', 8, 100)}
      ${range('fxSpeed', '动效速度', 25, 200, 5)}
      ${range('fxSize', '动效大小', 50, 200, 5)}
      ${range('fxOpacity', '不透明度', 10, 100, 5)}
      <div class="row fx-power"><span>功耗模式</span><div class="segments">${buttons('powerMode', studioPower)}</div></div>
      <small class="fx-status" aria-live="polite"></small>
    </div>
    <div data-look-view="more" hidden>
      <div class="choices themes extended">${buttons('theme', more, 'tile')}</div>
      <hr>
      <div class="row colors">
        <label>背景色 <input type="color" data-setting="baseColor"></label>
        <label>文字色 <input type="color" data-setting="textColor"></label>
      </div>
      ${range('shadow', '文字阴影', 0, 100)}
      <small>选色后自动启用自定义主题。建议保持文字与背景的明暗差异。</small>
    </div>
    <div data-look-view="zones" hidden>
      ${range('sidebarMask', '左侧栏', 0, 100)}
      ${range('chatMask', '对话区', 0, 100)}
      ${range('headerMask', '顶栏', 0, 100)}
      ${range('inputMask', '输入框', 30, 100)}
      ${range('bubbleMask', '消息气泡', 0, 100)}
      ${range('codeMask', '代码块', 0, 100)}
      <hr>
      ${range('glassBlur', '玻璃模糊', 0, 40)}
      <small class="zone-help">背景开启时生效。比例越高，底色越实。玻璃模糊随玻璃主题启用。</small>
    </div>
    <div data-look-view="sets" hidden>
      <div class="look-builtins">
        <button data-scene="study"><i class="paper"></i>科研阅读</button>
        <button data-scene="code"><i class="dark"></i>编程</button>
        <button data-scene="relax"><i class="night"></i>休闲</button>
        <button data-scene="focus"><i class="auto"></i>专注</button>
      </div>
      <hr>
      <div class="row save-look">
        <input class="look-name" type="text" autocomplete="off" maxlength="18" aria-label="组合名称" placeholder="组合名称，例如 晚间阅读">
        <button class="accent">保存当前</button>
      </div>
      <div class="saved-looks"></div>
      <small>保存主题、排版、特效与背景。只引用本机素材，不复制原文件。</small>
    </div>`;
}

function mountStudioAppearance({ shell, listen, signal, change, library, notify }) {
  const pane = shell.querySelector('#pane0');
  const $ = selector => pane.querySelector(selector);
  const scenes = {
    study: { theme: 'paper', backdrop: 'none', textSize: 17, chatWidth: 860 },
    code: { theme: 'dark', backdrop: 'none', chatWidth: 1120, codeSize: 15 },
    relax: { theme: 'galaxy', backdrop: 'night', particles: true, effect: 'stardust', opacity: 80, blur: 1 },
    focus: { theme: 'auto', backdrop: 'none', chatWidth: 780, textSize: 16 }
  };
  let current = 'main', pending, timer, last = '';
  function cancel() {
    clearTimeout(timer);
    if (pending) pending.textContent = '移除';
    pending = null;
  }
  function show(next) {
    cancel();
    current = next;
    for (const view of pane.querySelectorAll('[data-look-view]')) view.hidden = view.dataset.lookView !== current;
    for (const b of pane.querySelectorAll('[data-look-tab]')) b.setAttribute('aria-pressed', String(b.dataset.lookTab === current));
    if (!pane.hidden) shell.querySelector('.content').scrollTop = 0;
  }
  function update(looks = []) {
    const stamp = JSON.stringify(looks);
    if (last === stamp) return;
    last = stamp;
    cancel();
    const list = $('.saved-looks');
    list.replaceChildren();
    for (const item of looks) {
      const line = document.createElement('div');
      const use = document.createElement('button'), remove = document.createElement('button');
      use.textContent = item.name;
      use.title = '应用 ' + item.name;
      use.dataset.look = 'applyLook';
      remove.textContent = '移除';
      remove.setAttribute('aria-label', '移除组合 ' + item.name);
      remove.dataset.look = 'deleteLook';
      use.dataset.id = remove.dataset.id = item.id;
      line.append(use, remove);
      list.append(line);
    }
  }
  listen(pane, 'click', async e => {
    const b = e.target.closest('button');
    if (!e.isTrusted || !b || b.disabled || signal.aborted) return;
    if (b !== pending) cancel();
    if (b.dataset.lookTab) return show(b.dataset.lookTab);
    if (b.matches('.fx-shortcut')) return show('effects');
    if (b.dataset.effect) {
      return change(b.dataset.effect === 'off' ? { particles: false } : { effect: b.dataset.effect, particles: true });
    }
    if (b.dataset.scene) {
      const { powerMode, ...defaults } = studioAppearanceDefaults;
      change({ ...defaults, brightness: 100, saturation: 100, fit: 'cover', speed: 100,
        opacity: 64, blur: 2, rotation: 0, ...scenes[b.dataset.scene] });
      return;
    }
    if (b.matches('.save-look button')) {
      const field = $('.look-name'), name = field.value.trim();
      if (!name) { field.focus(); return notify('请先输入组合名称', true); }
      if (await library({ op: 'saveLook', name })) { field.value = ''; notify('已保存组合'); }
      return;
    }
    if (!b.dataset.look) return;
    if (b.dataset.look === 'deleteLook' && !pending) {
      pending = b;
      b.textContent = '确认移除？';
      timer = setTimeout(cancel, 4000);
      return;
    }
    cancel();
    if (await library({ op: b.dataset.look, id: b.dataset.id })) {
      notify(b.dataset.look === 'applyLook' ? '已应用组合' : '已移除组合');
    }
  });
  listen(pane, 'keydown', e => {
    if (e.isComposing || e.keyCode === 229) { e.stopPropagation(); return; }
    if (e.key === 'Escape' && (pending || current !== 'main')) {
      e.stopPropagation();
      if (pending) cancel(); else show('main');
    }
  });
  signal.addEventListener('abort', cancel, { once: true });
  show('main');
  function effects(opt, quiet, reduced) {
    const name = opt.particles ? studioEffects[opt.effect] : '粒子关';
    const mode = studioPower[opt.powerMode];
    $('.fx-shortcut span').textContent = name + ' · ' + mode;
    for (const b of pane.querySelectorAll('[data-effect]')) {
      b.setAttribute('aria-pressed', String(b.dataset.effect === (opt.particles ? opt.effect : 'off')));
    }
    $('.fx-status').textContent = quiet ? '已暂停，可在「效率」中恢复动态效果' :
      opt.powerMode === 'still' ? '视频停帧，粒子、鼠标效果和轮换暂停' :
      reduced ? '系统已开启减少动态效果，粒子和鼠标特效暂停' :
      opt.powerMode === 'eco' ? '最高 15 帧/秒，失焦或闲置 15 秒暂停视频' : '点击工作区空白处体验，输入框和按钮除外';
  }
  return { update, effects, reset: () => show('main') };
}

// No canvas ever samples the desktop. At most one tiny frame is taken
// from the selected wallpaper itself to set the optional readability mask.
function studioPalette(opt, systemDark, luma) {
  const theme = opt.theme;
  const glass = ['glass', 'daylight', 'galaxy', 'clear'].includes(theme);
  const light = theme === 'auto' ? !systemDark : theme === 'personal' ?
    parseInt(opt.baseColor.slice(1, 3), 16) * 0.21 + parseInt(opt.baseColor.slice(3, 5), 16) * 0.72 +
      parseInt(opt.baseColor.slice(5, 7), 16) * 0.07 > 140 : ['light', 'paper', 'matcha', 'daylight'].includes(theme);
  const tone = light ? 'light' : 'dark';
  const lum = opt.backdrop === 'file' ? luma : ({ tide: 0.55, peach: 0.72, night: 0.22 })[opt.backdrop];
  const level = Math.min(1, (lum ?? 0.5) * opt.brightness / 100);
  const extra = opt.adaptive && lum != null ? Math.round(38 * (light ? 1 - level : level) * opt.opacity / 100) : 0;
  const mask = n => Math.min(100, Math.round(n * (theme === 'clear' ? 0.4 : 1)) + extra) + '%';
  // Legacy defaults serialized 100 even when the slider was never touched.
  // Explicit input masks are absolute; neither luma nor Clear rescales them.
  const inputMask = glass && opt.inputMask === 100 && !opt.inputMaskExplicit ?
    (theme === 'clear' ? 40 : 82) : opt.inputMask;
  const safeColor = s => /^#[0-9a-f]{6}$/i.test(s) ? s : 'Canvas';
  const variables = [
    '--czs-side-mask:' + mask(opt.sidebarMask), '--czs-chat-mask:' + mask(opt.chatMask),
    '--czs-top-mask:' + mask(opt.headerMask),
    '--czs-input-bg:' + (inputMask === 100 ? 'var(--czs-raised, var(--app-color-background-surface, Canvas))' :
      'color-mix(in srgb,var(--czs-raised,var(--app-color-background-surface, Canvas)) ' + inputMask + '%,transparent)'),
    '--czs-bubble-mask:' + mask(opt.bubbleMask), '--czs-code-mask:' + mask(opt.codeMask),
    '--czs-glass-blur:' + opt.glassBlur + 'px',
    '--czs-shadow:' + (opt.shadow ? '0 1px 4px rgba(' + (light ? '255,255,255,' : '0,0,0,') + opt.shadow / 100 + ')' : 'none'),
    '--czs-personal-base:' + safeColor(opt.baseColor), '--czs-personal-text:' + safeColor(opt.textColor)
  ].join(';') + ';';
  return { tone, glass, inputMask, mode: light ? 'light' : glass ? 'glass' : 'dark', variables };
}
