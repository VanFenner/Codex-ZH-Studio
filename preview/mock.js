(() => {
  const dialog = document.querySelector('dialog');
  for (const id of ['settings', 'options']) document.getElementById(id).onclick = () => dialog.showModal();
  const details = document.getElementById('details');
  details.onclick = () => {
    const table = document.querySelector('table');
    table.hidden = !table.hidden;
    details.setAttribute('aria-expanded', String(!table.hidden));
    details.textContent = table.hidden ? '显示详情' : '隐藏详情';
  };
  function exampleStats() {
    const now = new Date();
    const sample = (n, ratio = 0.61) => {
      const input = Math.round(n * 0.84), output = n - input;
      return { total_tokens: n, input_tokens: input, cached_input_tokens: Math.round(input * ratio),
        cache_write_input_tokens: 0, output_tokens: output, reasoning_output_tokens: Math.round(output * 0.4) };
    };
    const history = [], months = [];
    const lastWeek = [12050, 27000, 34600, 0, 46250, 22050, 42400];
    for (let back = 11; back >= 0; back--) {
      const max = back ? new Date(now.getFullYear(), now.getMonth() - back + 1, 0).getDate() : now.getDate();
      let total = 0, activeDays = 0, month;
      for (let day = 1; day <= max; day++) {
        const d = new Date(now.getFullYear(), now.getMonth() - back, day, 12);
        const date = d.toLocaleDateString('sv-SE');
        const ago = Math.round((new Date(now.getFullYear(), now.getMonth(), now.getDate(), 12) - d) / 86400000);
        const n = ago < 7 ? lastWeek[6 - ago] : (day + back) % 6 ? (day * 9237 + back * 917) % 54121 : 0;
        history.push({ date, ...sample(n) });
        month = date.slice(0, 7);
        total += n;
        if (n) activeDays++;
      }
      months.push({ date: month, ...sample(total), activeDays });
    }
    const sum = rows => sample(rows.reduce((n, d) => n + d.total_tokens, 0));
    const trend = history.slice(-30), days = trend.slice(-7);
    const total = sum(history), week = sum(days), last30 = sum(trend);
    const models = ['gpt-6.3-astra', 'gpt-6.2-sol', '示例模型 C', 'codex-auto-review'].map((model, i) => {
      const part = v => sample(Math.floor(v.total_tokens * [0.48, 0.31, 0.16, 0.05][i]), 0.73 - i * 0.09);
      function bucket(total, period) {
        const usage = part(sum(period.filter(d => d.date >= '2026-12-24')));
        let pricing = null;
        if (i < 2) {
          const input = i ? 2 : 8;
          const short = { input, cache: input / 20, output: input * 5 };
          const long = { input: input * 2, cache: input / 10, output: input * 7.5 };
          const base = (usage.input_tokens - usage.cached_input_tokens) * input + usage.cached_input_tokens * short.cache;
          const output = usage.output_tokens * short.output;
          const ratio = usage.input_tokens > 544000 ? 0.5 : 0;
          const longCost = (base * 2 + output * 1.5) * ratio / 1e6;
          pricing = { id: model, short, long, limit: 272000, covered: usage.total_tokens,
            usd: (base + output) * (1 - ratio) / 1e6 + longCost, longCost, longRequests: Number(ratio > 0),
            saved: usage.cached_input_tokens * (input - short.cache) * (1 + ratio) / 1e6 };
        }
        return { ...part(total), pricing, pricedUsage: usage, billingTokens: usage.total_tokens };
      }
      return { model, ...bucket(total, history), excluded: i === 3, week: bucket(week, days),
        month: bucket(months.at(-1), history.filter(d => d.date.startsWith(months.at(-1).date))),
        today: bucket(days.at(-1), days.slice(-1)), last30: bucket(last30, trend) };
    });
    return {
      total, models, today: days.at(-1), week, last30, trend, days, months, history, cacheHitRate: 0.61,
      activeDays30: trend.filter(d => d.total_tokens).length,
      threads: 68, files: 72, events: 1476, asOf: now.toISOString(), estimate: { from: '2026-12-24', asOf: '模拟数据', fx: { rate: 6.7081, date: '2026-12-23' } },
      quality: { skipped: 0, malformed: 0, oversized: 0, undated: 0, duplicates: 8, inherited: 2,
        noUsage: 0, estimates: 0, deltas: 0, reused: 0 }
    };
  }
  const state = {
    settings: { ...studioAppearanceDefaults, brightness: 100, saturation: 100, speed: 100, rotation: 0,
      theme: 'auto', backdrop: 'tide', fit: 'cover', opacity: 66, blur: 2,
      particles: true, density: 40, pauseOnBlur: true, x: null, y: null,
      chatWidth: 0, textSize: 0, codeSize: 0 },
    file: null, missing: false, preview: true, library: { revision: 0, looks: [], folders: [] },
    mediaSources: ['waifux', 'wallpapers', 'videos', 'covers', 'screensaver']
  };
  let picked;
  const accounts = [
    { id: 'mock-1', alias: '工作空间', email: 'w•••@e•••' },
    { id: 'mock-2', alias: '个人账号', email: 'p•••@e•••' },
    { id: 'mock-3', alias: '研究项目', email: 'r•••@e•••' }
  ];
  let selected = { ...accounts[0] }, serial = 3;
  function account({ op, id, alias, confirm }) {
    const item = accounts.find(a => a.id === id);
    if (['switch', 'add-new', 'remove'].includes(op) && !confirm) return { ok: false, message: '请确认操作' };
    const current = accounts.find(a => a.id === selected.id);
    if ((op === 'rename' && !alias) || (alias && !/^[\p{L}\p{M}\p{N} ()（）_-]{1,24}$/u.test(alias))) {
      return { ok: false, message: '请填写 1–24 个字的本机别名' };
    }
    if (alias && accounts.some(a => a.alias === alias && a.id !== (op === 'rename' ? id : selected.id))) {
      return { ok: false, message: '已有同名档案，请换一个别名' };
    }
    if (op === 'save') {
      if (current) current.alias = alias || current.alias;
      else accounts.push({ ...selected, alias: alias || selected.alias });
    }
    if (op === 'rename' && item) item.alias = alias;
    if (op === 'remove' && item) accounts.splice(accounts.indexOf(item), 1);
    if (op === 'switch' && item) selected = { ...item };
    if (op === 'add-new') {
      if (!current) accounts.push({ ...selected });
      serial++;
      selected = { id: 'mock-' + serial, alias: '新账号 ' + serial, email: 'n•••@e•••' };
    }
    const active = accounts.find(a => a.id === selected.id);
    if (active) selected.alias = active.alias;
    return { ok: true, accounts: accounts.map(a => ({ ...a })),
      state: { kind: active ? 'saved' : 'unsaved', id: active?.id ?? null, email: selected.email },
      notice: op === 'add-new' ? '已模拟登录新账号，点击保存即可存档。' : null };
  }
  // Offline preview retains only File objects explicitly chosen on this page.
  const items = [], looks = new Map();
  let recent = [];
  function select(item) {
    if (picked !== item.file) {
      const previous = items.find(i => i.file === picked);
      if (previous && !previous.direct) forget(previous);
      picked = item.file;
      state.file = { id: crypto.randomUUID(), kind: item.kind, name: picked.name };
    }
    state.settings.backdrop = 'file';
    recent = [item, ...recent.filter(r => r !== item)].slice(0, 30);
  }
  async function choose(source, multiple) {
    const input = document.createElement('input');
    input.type = 'file';
    input.multiple = multiple;
    const images = 'image/png,image/jpeg,image/gif,image/webp';
    const videos = 'video/mp4,video/webm,video/quicktime';
    input.accept = source === 'videos' ? videos : ['wallpapers', 'covers'].includes(source) ? images : images + ',' + videos;
    const files = await new Promise(resolve => {
      input.onchange = () => resolve([...input.files]);
      input.oncancel = () => resolve([]);
      input.click();
    });
    if (!files.length) return false;
    const valid = files.filter(f => /^(image\/(png|jpeg|gif|webp)|video\/(mp4|webm|quicktime))$/.test(f.type));
    if (!valid.length) throw Error('unsupported');
    for (const file of valid) items.push({ file, name: file.name, id: crypto.randomUUID(), direct: true,
      favorite: false, kind: file.type.split('/')[0] });
    if (!multiple) select(items.at(-1));
    return true;
  }
  async function thumb(item) {
    const video = item.kind === 'video';
    const el = document.createElement(video ? 'video' : 'img');
    const url = URL.createObjectURL(item.file);
    try {
      await new Promise((ok, fail) => {
        el[video ? 'onloadeddata' : 'onload'] = ok;
        el.onerror = fail;
        el.muted = true;
        el.src = url;
      });
      const canvas = document.createElement('canvas');
      canvas.width = 224;
      canvas.height = 128;
      canvas.getContext('2d').drawImage(el, 0, 0, 224, 128);
      return canvas.toDataURL('image/jpeg', 0.75).split(',')[1];
    } finally { URL.revokeObjectURL(url); }
  }
  function forget(item) {
    const at = items.indexOf(item);
    if (at >= 0) items.splice(at, 1);
    recent = recent.filter(r => r !== item);
  }
  const link = {
    async send(action, patch) {
      if (action === 'account') return account(patch);
      if (action === 'tokens') return exampleStats();
      if (action === 'doctor') return ['Node.js', '登录守护', '媒体 9225', '调试 9224', '窗口挂载', '配置文件', '素材库', '背景文件']
        .map(name => ({ name, status: 'skip', detail: '离线预览' }));
      if (action === 'patch') Object.assign(state.settings, patch);
      if (action === 'retry' && state.file) state.file.id = crypto.randomUUID();
      if (action === 'forget') {
        forget(items.find(i => i.file === picked));
        picked = state.file = null;
        state.settings.backdrop = 'none';
        state.settings.rotation = 0;
      }
      if (action === 'choose') {
        try { if (!await choose(patch.source, false)) return false; }
        catch { return { error: 'unsupportedMedia' }; }
      }
      if (action === 'library') {
        const { op, id, filter, page, name } = patch;
        const target = items.find(i => id ? i.id === id : i.file === picked);
        const rows = filter === 'recent' ? recent : items.filter(i => filter === 'all' ||
          (filter === 'favorite' ? i.favorite : i.kind === filter));
        if (op === 'page') {
          const pages = Math.max(1, Math.ceil(rows.length / 6)), n = Math.min(page, pages - 1);
          return { pages, page: n, total: rows.length, items: rows.slice(n * 6, n * 6 + 6)
            .map(({ file, ...entry }) => ({ ...entry, current: file === picked && state.settings.backdrop === 'file' })) };
        }
        if (op === 'thumb') return thumb(target);
        if (op === 'files' && !await choose('', true)) return false;
        if (op === 'favorite') target.favorite = patch.value;
        if (op === 'drop') {
          if (target.file === picked) target.direct = false;
          else forget(target);
        }
        if (op === 'select') select(target);
        if (op === 'step') {
          const at = rows.indexOf(target), back = patch.direction === 'previous';
          const others = rows.filter(i => i !== target);
          if (!others.length) throw Error('empty');
          select(patch.direction === 'random' ? others[Math.floor(Math.random() * others.length)] :
            rows[(at < 0 ? back ? rows.length - 1 : 0 : (at + rows.length + (back ? -1 : 1)) % rows.length)]);
        }
        if (op === 'saveLook') {
          if (!/^[\p{L}\p{M}\p{N} ()（）_-]{1,18}$/u.test(name) ||
              [...looks.values()].some(i => i.name === name) || looks.size >= 12) throw Error('name');
          const { x, y, ...settings } = state.settings;
          looks.set(crypto.randomUUID(), { name, settings, picked, file: state.file });
        }
        if (op === 'applyLook') {
          const look = looks.get(id);
          Object.assign(state.settings, look.settings);
          if (look.settings.backdrop === 'file' && look.picked !== picked) {
            const previous = items.find(i => i.file === picked);
            if (previous && !previous.direct) forget(previous);
            state.file = look.file;
            picked = look.picked;
          }
        }
        if (op === 'deleteLook') looks.delete(id);
      }
      state.library = { revision: state.library.revision + 1, folders: [],
        looks: [...looks].map(([id, entry]) => ({ id, name: entry.name })),
        favorite: !!items.find(i => i.file === picked)?.favorite };
      return state;
    },
    source: async () => URL.createObjectURL(picked),
    close: () => { picked = null; items.length = 0; looks.clear(); recent = []; }
  };
  const preview = mountStudio(state, link, { localLinks: true });
  window.addEventListener('pagehide', event => { if (!event.persisted) preview.destroy(); });
})();
