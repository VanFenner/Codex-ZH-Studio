function galleryMarkup({ range, toggle, icon }) {
  return `
    <div class="gallery-pane" data-bg-view="library" hidden>
      <div class="gallery-actions">
        <button data-lib="waifux" title="导入 WaifuX 已知目录，仅扫描每个目录的第一层">${icon('folder')}WaifuX</button>
        <button data-lib="files">＋ 文件</button><button data-lib="folder">＋ 文件夹</button>
        <button data-lib="manage" aria-label="管理来源" title="管理来源">${icon('sliders')}</button>
      </div>
      <button class="gallery-done" data-lib="done" hidden>完成整理</button>
      <div class="gallery-filters">
        <button data-filter="all">全部</button><button data-filter="image">图片</button>
        <button data-filter="video">视频</button><button data-filter="favorite">收藏</button>
        <button data-filter="recent">最近</button>
        <button data-lib="reload" title="重新扫描已绑定目录" aria-label="刷新素材库">${icon('reset')}</button>
      </div>
      <div class="gallery-grid"></div>
      <div class="gallery-pager">
        <button data-lib="back" aria-label="上一页">‹</button><small aria-live="polite"></small>
        <button data-lib="forward" aria-label="下一页">›</button>
      </div>
      <div class="gallery-play">
        <button data-step="previous">上一张</button><button data-step="random">${icon('spark')}随机</button><button data-step="next">下一张</button>
      </div>
    </div>
    <div data-bg-view="manage" hidden>
      <div class="row gallery-manage"><strong>素材来源</strong><button data-lib="return">返回素材库</button></div>
      <div class="gallery-folders"></div>
      <small>绑定只读取目录的第一层。解除绑定或移出素材库不会删除原件，当前背景和已保存组合仍可单独引用原文件。</small>
      <button class="outline" data-lib="organize">管理本页单独添加的文件</button>
    </div>
    <div data-bg-view="image" hidden>
      <div class="row tune-title"><strong>画面调节</strong><button data-lib="reset">恢复默认</button></div>
      ${range('brightness', '亮度', 0, 150)}
      ${range('saturation', '饱和度', 0, 150)}
      ${range('speed', '视频速度', 50, 200, 5)}
      ${toggle('adaptive', '自动增强可读性', '根据壁纸明暗适度增加界面遮罩')}
      <hr>
      <div class="row tune-title"><strong>定时轮换</strong><small>分钟</small></div>
      <div class="segments rotate-choices">
        <button data-minutes="0">关闭</button><button data-minutes="5">5</button>
        <button data-minutes="15">15</button><button data-minutes="30">30</button><button data-minutes="60">60</button>
      </div>
      <small class="hint">仅本地壁纸在前台轮换。浏览素材库、管理来源或暂停动效时暂停。</small>
    </div>`;
}

function mountStudioGallery({ shell, listen, link, signal, library, notify, change, showLocations, canRotate, preview }) {
  const pane = shell.querySelector('#pane1');
  const $ = selector => pane.querySelector(selector);
  const grid = $('.gallery-grid'), folders = $('.gallery-folders');
  const make = (tag, cls, text) => {
    const e = document.createElement(tag);
    e.className = cls;
    if (text) e.textContent = text;
    return e;
  };
  let meta = {}, view = 'main', filter = 'all', page = 0, serial = 0, organizing = false;
  let rotateTimer, rotateKey, confirmation, timer, redraw;
  const urls = [];
  let readers = [Promise.resolve(), Promise.resolve()];
  function free() {
    ++serial;
    clearTimeout(redraw);
    for (const url of urls.splice(0)) URL.revokeObjectURL(url);
    grid.replaceChildren();
  }
  function disarm() {
    clearTimeout(timer);
    if (confirmation) confirmation.button.replaceChildren(...confirmation.children);
    confirmation = undefined;
  }
  function confirm(b) {
    const same = confirmation?.button === b && Date.now() < confirmation.until;
    disarm();
    if (same) return true;
    confirmation = { button: b, children: [...b.childNodes], until: Date.now() + 4000 };
    b.textContent = b.dataset.lib === 'waifux' ? '确认导入？' : '确认？';
    timer = setTimeout(disarm, 4000);
    return false;
  }
  async function loadCovers(jobs, generation) {
    while (jobs.length && generation === serial && !signal.aborted) {
      const { button, id } = jobs.shift();
      try {
        const jpeg = await link.send('library', { op: 'thumb', id });
        if (!jpeg || generation !== serial || signal.aborted || !button.isConnected) continue;
        const bytes = Uint8Array.from(atob(jpeg), c => c.charCodeAt(0));
        const url = URL.createObjectURL(new Blob([bytes], { type: 'image/jpeg' }));
        urls.push(url);
        const image = make('img', 'gallery-thumb');
        image.alt = '';
        image.src = url;
        button.prepend(image);
      } catch { /* a fallback tile keeps the original selectable */ }
    }
  }
  function tile(item, jobs) {
    const cell = make('div', 'gallery-cell');
    const choose = make('button', 'gallery-pick');
    choose.dataset.lib = 'select';
    choose.dataset.id = item.id;
    choose.title = item.name;
    choose.setAttribute('aria-label', '使用 ' + item.name);
    choose.setAttribute('aria-pressed', String(item.current));
    choose.append(make('span', 'gallery-format', item.kind === 'video' ? '▶' : '图片'));
    cell.append(choose);
    const caption = make('small', 'gallery-name', item.name);
    caption.title = item.name;
    cell.append(caption);
    if (!organizing || item.direct) {
      const star = make('button', 'gallery-star', organizing ? '移出' : item.favorite ? '★' : '☆');
      star.dataset.lib = organizing ? 'drop' : 'favorite';
      star.dataset.id = item.id;
      star.setAttribute('aria-label', (organizing ? '移出 ' : item.favorite ? '取消收藏 ' : '收藏 ') + item.name);
      star.setAttribute('aria-pressed', String(!organizing && item.favorite));
      cell.append(star);
    }
    jobs.push({ button: choose, id: item.id });
    return cell;
  }
  async function pageView(rescan = false) {
    if (view !== 'library' || signal.aborted) return;
    free();
    const generation = serial;
    const meter = $('.gallery-pager small');
    meter.textContent = '正在读取…';
    for (const b of pane.querySelectorAll('[data-filter]')) b.setAttribute('aria-pressed', String(filter === b.dataset.filter));
    try {
      const result = await link.send('library', { op: 'page', filter, page, rescan });
      if (signal.aborted || generation !== serial) return;
      page = result.page;
      $('[data-lib=back]').disabled = page <= 0;
      $('[data-lib=forward]').disabled = page + 1 >= result.pages;
      meter.textContent = result.total + ' 项 · ' + (page + 1) + ' / ' + result.pages;
      const jobs = [];
      for (const item of result.items) grid.append(tile(item, jobs));
      if (!jobs.length) {
        const hint = filter === 'all' ? (preview ? '选择本地文件，预览仅在本页生效' :
          '点击 WaifuX 导入素材，或添加文件和文件夹。仅浏览所选目录的第一层。') : '这一分类暂无素材';
        grid.append(make('small', 'gallery-empty', hint));
      }
      if (result.skipped || result.truncated) notify(result.truncated ? '已达到扫描上限' : '部分来源不可用，请重新绑定', true);
      else if (organizing) notify('点「移出」取消单独添加，原件保留');
      // Bound both native decoders and isolated-world requests.
      readers = readers.map(previous => previous.then(() => loadCovers(jobs, generation)));
    } catch {
      if (generation === serial) meter.textContent = meta.damaged ? '素材库配置异常，已保留原文件' : '素材库未能载入，请刷新';
    }
  }
  function show(next, arrange = false) {
    disarm();
    free();
    showLocations(false);
    view = next;
    organizing = arrange;
    $('.gallery-actions').hidden = organizing;
    $('[data-lib=done]').hidden = !organizing;
    for (const section of pane.querySelectorAll('[data-bg-view]')) section.hidden = section.dataset.bgView !== view;
    for (const b of pane.querySelectorAll('[data-bg-tab]')) {
      b.setAttribute('aria-pressed', String(b.dataset.bgTab === (view === 'manage' ? 'library' : view)));
    }
    if (!pane.hidden) shell.querySelector('.content').scrollTop = 0;
    if (view === 'library') {
      void pageView();
      if (organizing) $('[data-lib=done]').focus({preventScroll:true});
    }
  }
  function finishOrganizing() {
    show('library');
    $('[data-lib=manage]').focus({preventScroll:true});
  }
  function update(state) {
    const old = meta;
    meta = state.library || {};
    const waifu = $('[data-lib=waifux]');
    waifu.hidden = preview || !state.mediaSources?.includes('waifux');
    $('[data-lib=folder]').hidden = !!preview;
    $('[data-lib=files]').title = '一次选择多个文件';
    $('.favorite-current').setAttribute('aria-pressed', String(!!meta.favorite));
    $('.favorite-current').textContent = meta.favorite ? '★' : '☆';
    $('.favorite-current').title = meta.favorite ? '取消收藏' : '收藏当前文件';
    if (old.revision !== meta.revision) {
      folders.replaceChildren();
      for (const f of meta.folders || []) {
        const line = make('div', 'row');
        const b = make('button', '', '解绑');
        b.dataset.lib = 'unbind';
        b.dataset.id = f.id;
        const text = make('span', '', f.name);
        text.title = f.name;
        line.append(text, b);
        folders.append(line);
      }
      if (!folders.children.length) folders.append(make('small', '', '尚未绑定文件夹'));
      if (view === 'library') {
        clearTimeout(redraw);
        redraw = setTimeout(() => void pageView(), 30);
      }
    }
  }
  function render(opt, file) {
    $('.favorite-current').hidden = !file;
    for (const b of pane.querySelectorAll('[data-minutes]')) b.setAttribute('aria-pressed', String(opt.rotation === Number(b.dataset.minutes)));
    const key = [opt.rotation, opt.backdrop, file?.id].join('/');
    if (key === rotateKey) return;
    rotateKey = key;
    clearInterval(rotateTimer);
    if (!opt.rotation || opt.backdrop !== 'file' || !file) return;
    rotateTimer = setInterval(() => {
      if (key === rotateKey && !signal.aborted && canRotate() && (view === 'main' || view === 'image')) {
        void library({ op: 'step', direction: 'next', filter: 'all' });
      }
    }, opt.rotation * 60000);
  }
  listen(pane, 'click', async e => {
    const b = e.target.closest('button');
    if (!e.isTrusted || !b || b.disabled || signal.aborted) return;
    if (confirmation?.button !== b) disarm();
    const { bgTab, filter: nextFilter, lib: op, id, minutes, step } = b.dataset;
    if (bgTab) return show(bgTab);
    if (nextFilter) {
      filter = nextFilter; page = 0;
      return void pageView();
    }
    if (minutes !== undefined) {
      change({ rotation: Number(minutes) });
      if (minutes !== '0') notify('每 ' + minutes + ' 分钟轮换，仅在前台使用本地壁纸时生效');
      return;
    }
    if (step) return void library({ op: 'step', direction: step, filter });
    if (!op) return;
    if (op === 'back' || op === 'forward') { page += op === 'back' ? -1 : 1; return void pageView(); }
    if (op === 'manage') return show('manage');
    if (op === 'return') return show('library');
    if (op === 'organize') return show('library', true);
    if (op === 'done') return finishOrganizing();
    if (op === 'reload') return void pageView(true);
    if (op === 'reset') return change({ brightness: 100, saturation: 100, speed: 100, adaptive: false, rotation: 0 });
    if ((op === 'unbind' || op === 'drop') && !confirm(b)) return;
    const payload = id ? { op, id } : { op };
    if (op === 'favorite') payload.value = b.getAttribute('aria-pressed') !== 'true';
    if (['files', 'folder', 'waifux'].includes(op)) {
      if (op === 'waifux' && !confirm(b)) return;
      filter = 'all';
      page = 0;
      organizing = false;
    }
    if (await library(payload)) {
      if (op === 'drop' && organizing) $('[data-lib=done]').focus({preventScroll:true});
      if (op === 'select') notify('背景已切换');
      if (op === 'favorite') notify(payload.value ? '已加入收藏' : '已取消收藏');
      if (op === 'waifux') notify('已绑定 WaifuX，仅读取第一层');
    }
  });
  listen(pane, 'keydown', e => {
    if (e.key === 'Escape' && (confirmation || view !== 'main')) {
      e.stopPropagation();
      if (organizing) finishOrganizing();
      else if (confirmation) disarm();
      else show(view === 'manage' ? 'library' : 'main');
    }
  });
  signal.addEventListener('abort', () => { free(); disarm(); clearInterval(rotateTimer); }, { once: true });
  show('main');
  return { update, render, reset: () => show('main') };
}
