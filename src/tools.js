function mountStudioTools({ shell, icons, listen, link, signal, initial, notify, flush, update, inspect }) {
  const pane = shell.querySelector('#pane2');
  const $ = selector => pane.querySelector(selector);
  const all = selector => [...pane.querySelectorAll(selector)];
  const button = (key, text) => '<button data-section="' + key + '">' + text + '</button>';
  const make = (name, className, text) => {
    const el = document.createElement(name);
    if (className) el.className = className;
    if (text != null) el.textContent = text;
    return el;
  };
  pane.innerHTML = `
    <div class="tool-head segments">
      ${button('usage', '用量统计')}${button('shortcuts', '快捷操作')}
    </div>
    <div data-view="usage">
      <div class="row stats-head"><span>本机 Token</span>
        <small class="updated"></small><button class="export-csv" disabled title="将当前汇总另存为 CSV">CSV</button><button class="refresh" title="重新读取本机用量" aria-label="刷新统计">${icons('reset')}</button>
      </div>
      <div class="stats-empty"><strong>按需读取本机用量</strong>
        <small>统计活动和归档会话，不上传记录。</small>
        <button class="read-tokens accent">读取统计</button>
      </div>
      <div class="stats-result" hidden>
        <div class="stats-pages">
          <button data-page="0">总计</button><button data-page="1">趋势</button><button data-page="3">月历</button>
          <button data-page="2">模型</button><button data-page="4">估算</button>
        </div>
        <div class="stats-body"></div>
        <details class="method"><summary>统计口径与去重</summary><small></small></details>
      </div>
    </div>
    <div data-view="shortcuts" hidden>
      ${studioMaintenanceMarkup(icons)}
    </div>`;

  let section = 'usage', report, page = 0, loading = false, stale = false, dayTimer;
  const count = n => n.toLocaleString('en-US');
  const compact = n => new Intl.NumberFormat('en', { notation: 'compact', maximumFractionDigits: 1 }).format(n);
  const display = n => n >= 1e10 ? compact(n) : count(n);
  const dock = shell.querySelector('.token-value');
  const views = createUsageViews({ make, count, compact, stat, notify, link, preview: initial.preview });
  const maintenance = mountStudioMaintenance({ shell, listen, link, signal, initial, notify, flush, update, inspect,
    report: () => !loading && report, make });
  function showReadState() {
    const status = $('.updated');
    const stamp = report && new Date(report.asOf).toLocaleTimeString('zh-CN', {
      hour: '2-digit', minute: '2-digit', hourCycle: 'h23'
    });
    status.textContent = loading ? '正在读取…' : stale ? (stamp ? stamp + ' 旧数据' : '读取失败') :
      initial.preview ? '模拟数据' : stamp ? stamp + ' 更新' : '日期已变更';
    status.classList.toggle('stale', stale);
    dock.classList.toggle('stale', stale && !!report);
    dock.textContent = report ? compact(report.today.total_tokens) : 'Token';
    dock.parentElement.title = report ? (stale ? '刷新失败 · ' + stamp + ' 快照 · ' : '') +
      '今日 ' + count(report.today.total_tokens) + ' Token · 点击刷新' : '读取本机 Token 统计';
    dock.parentElement.setAttribute('aria-label', dock.parentElement.title);
    $('.export-csv').title = stale && report ? '导出上次成功读取的快照 · ' + stamp : '将当前汇总另存为 CSV';
  }
  function syncDay() {
    clearTimeout(dayTimer);
    if (!report || signal.aborted) return;
    const now = new Date(Date.now());
    if (new Date(report.asOf).toDateString() !== now.toDateString()) {
      // Expire yesterday's number without silently reading session files.
      report = undefined;
      views.reset();
      maintenance.sync();
      stale = false;
      showReadState();
      $('.stats-result').hidden = true;
      $('.stats-empty').hidden = false;
      $('.stats-body').replaceChildren();
      $('.method small').textContent = '';
      return;
    }
    const midnight = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1);
    dayTimer = setTimeout(syncDay, midnight - now + 100);
  }
  listen(window, 'focus', syncDay);
  listen(document, 'visibilitychange', syncDay);
  function stat(parent, title, n) {
    const col = make('div', 'stat');
    col.append(make('small', '', title), make('strong', '', typeof n === 'string' ? n : display(n)));
    col.title = typeof n === 'string' ? n : count(n);
    parent.append(col);
  }
  function draw() {
    const body = $('.stats-body');
    body.replaceChildren();
    all('[data-page]').forEach(b => b.setAttribute('aria-pressed', String(Number(b.dataset.page) === page)));
    if (!report) return;
    const { total, quality, files } = report;
    $('.stats-empty').hidden = true;
    $('.stats-result').hidden = false;
    views.draw(page, body, report, draw);
    const warnings = quality.skipped + quality.oversized + quality.malformed + quality.undated;
    $('.method summary').textContent = warnings ? '有 ' + warnings + ' 项读取提示 · 查看口径' : '统计口径与去重';
    $('.method').classList.toggle('problem', warnings > 0);
    $('.method small').textContent = [
      files + ' 个文件，复用 ' + quality.reused + ' 个，增量解析 ' + (quality.appended || 0) + ' 个。按本机日期汇总，非账单。',
      '缓存命中率为缓存输入除以总输入。日均按含今天的 30 个自然日计算。热力图深浅按当月峰值缩放。',
      '费用从 ' + report.estimate.from + ' 本机零点起算，历史 Token 总量保留。按 OpenAI 标准 API 价估算，含缓存的单次输入超过 272,000 时，支持长档的模型整次按长档计费。' +
      '自动审核与未匹配且未设价的模型不计。分档不明的差值、明细不全或冲突的记录不计。' +
      '不含额外缓存写入费、工具费、加速费和折扣。',
      '优先取单次用量。缓存与推理不重复加总。缓存写入 ' + count(total.cache_write_input_tokens) + '。',
      '排除重复 ' + quality.duplicates + '、继承 ' + quality.inherited + '、估算 ' + quality.estimates +
        '。差值补计 ' + quality.deltas + '，缺少用量 ' + quality.noUsage + '。',
      '跳过文件或目录 ' + quality.skipped + '、损坏记录 ' + quality.malformed +
        '、过长行 ' + quality.oversized + '。未定日期 ' + quality.undated + ' 条仅计入总计与排行。'
    ].join(' ');
  }
  async function read() {
    if (loading || signal.aborted) return;
    loading = true;
    maintenance.sync();
    $('.refresh').disabled = $('.read-tokens').disabled = true;
    showReadState();
    try {
      const data = await link.send('tokens', {});
      if (signal.aborted) return;
      report = data;
      stale = false;
      draw();
      syncDay();
    } catch {
      if (signal.aborted) return;
      stale = true;
      notify('统计未完成，请稍后重试', true);
    } finally {
      loading = false;
      if (!signal.aborted) showReadState();
      maintenance.sync();
      $('.refresh').disabled = $('.read-tokens').disabled = false;
    }
  }

  function show(name = section, fetch = false) {
    if (section !== name) {
      maintenance.cancel();
      shell.querySelector('.content').scrollTop = 0;
    }
    section = name;
    for (const b of all('[data-section]')) b.setAttribute('aria-pressed', String(b.dataset.section === section));
    for (const view of all('[data-view]')) view.hidden = view.dataset.view !== section;
    if (fetch && name === 'usage') void read();
  }
  listen(pane, 'click', e => {
    const b = e.target.closest('button');
    if (!e.isTrusted || !b || b.disabled || signal.aborted) return;
    if (b.dataset.section) return show(b.dataset.section);
    if (b.dataset.page) {
      page = Number(b.dataset.page);
      $('.method').open = false;
      shell.querySelector('.content').scrollTop = 0;
      return draw();
    }
    if (b.matches('.refresh,.read-tokens')) return read();
  });
  show();
  return {
    show,
    hide: maintenance.cancel,
    destroy() { clearTimeout(dayTimer); views.destroy(); }
  };
}
