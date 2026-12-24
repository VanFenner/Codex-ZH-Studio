// The local reader has already classified each deduplicated request.
// A single price for the model's cumulative usage would lose its tiers.
function studioEstimate(models, prices, windowKey = 'all') {
  let usd = 0, covered = 0, missing = 0, pricedModels = 0, saved = 0;
  const omitted = { review: 0, unnamed: 0, noPrice: 0, incomplete: 0 };
  const rows = [];
  for (const model of models) {
    const bucket = windowKey === 'all' ? model : model[windowKey];
    const eligible = bucket?.billingTokens ?? bucket?.total_tokens;
    if (!eligible) continue;
    if (model.excluded || model.model === '未标注') {
      omitted[model.model === '未标注' ? 'unnamed' : 'review'] += eligible;
      missing += eligible;
      continue;
    }
    if (bucket.pricing) {
      const q = bucket.pricing;
      usd += q.usd;
      saved += q.saved ?? 0;
      covered += q.covered;
      missing += eligible - q.covered;
      omitted.incomplete += eligible - q.covered;
      if (q.covered) {
        rows.push({ name: model.model, usd: q.usd, covered: q.covered });
        pricedModels++;
      }
      continue;
    }
    const p = prices.get(model.model), u = bucket.pricedUsage;
    const valid = p && [p.input, p.cache, p.output].every(n => Number.isFinite(n) && n >= 0 && n <= 1e6);
    if (!u?.total_tokens || u.cached_input_tokens > u.input_tokens ||
        u.input_tokens + u.output_tokens !== u.total_tokens) {
      omitted.incomplete += eligible;
      missing += eligible;
      continue;
    }
    omitted.incomplete += eligible - u.total_tokens;
    if (!valid) {
      omitted.noPrice += u.total_tokens;
      missing += eligible;
      continue;
    }
    // Cached input is a subset of input. Reasoning is included in output.
    const subtotal = ((u.input_tokens - u.cached_input_tokens) * p.input +
      u.cached_input_tokens * p.cache + u.output_tokens * p.output) / 1000000;
    usd += subtotal;
    rows.push({ name: model.model, usd: subtotal, covered: u.total_tokens });
    covered += u.total_tokens;
    missing += eligible - u.total_tokens;
    saved += u.cached_input_tokens * (p.input - p.cache) / 1e6;
    pricedModels++;
  }
  return { usd, covered, missing, pricedModels, saved, omitted, rows };
}

function studioBillingStart(report, scope) {
  const first = report.estimate.from;
  const today = report.days.at(-1).date;
  const start = { today, week: report.days[0].date, last30: report.trend[0].date,
    month: today.slice(0, 7) + '-01' }[scope];
  return start && start > first ? start : first;
}

function createUsageViews({ make, count, compact, stat, notify, link, preview }) {
  let period = 7, month, scope = 'all', priceScope = 'all', chosenModel;
  // Drafts belong to one explicitly read snapshot. They never affect totals
  // until saved and aren't retained across refresh, midnight or remount.
  const edits = new WeakMap();
  const percent = n => n == null ? '—' : (100 * n).toFixed(1) + '%';
  const ratio = item => item.input_tokens && item.cached_input_tokens <= item.input_tokens ?
    item.cached_input_tokens / item.input_tokens : null;
  function press(parent, cls, label, handler) {
    const b = make('button', cls, label);
    b.addEventListener('click', e => { if (e.isTrusted && !b.disabled) handler(b); });
    parent.append(b);
    return b;
  }

  function totals(body, report) {
    const { total, threads, events, cacheHitRate } = report;
    const hero = make('div', 'stat-hero');
    hero.append(make('strong', '', count(total.total_tokens)),
      make('small', '', count(threads) + ' 个会话 · ' + count(events) + ' 条用量记录'));
    const grid = make('div', 'stat-grid');
    stat(grid, '输入', total.input_tokens);
    stat(grid, '输出', total.output_tokens);
    stat(grid, '其中缓存输入', total.cached_input_tokens);
    stat(grid, '其中推理输出', total.reasoning_output_tokens);
    stat(grid, '非缓存输入', cacheHitRate == null && total.cached_input_tokens ? '—' : total.input_tokens - total.cached_input_tokens);
    stat(grid, '缓存命中率', percent(cacheHitRate));
    body.append(hero, grid);
  }

  function trend(body, report, redraw) {
    const grid = make('div', 'stat-grid trends');
    stat(grid, '今天', report.today.total_tokens);
    stat(grid, '近 7 天', report.week.total_tokens);
    stat(grid, '近 30 天', report.last30.total_tokens);
    stat(grid, '30 天日均', Math.round(report.last30.total_tokens / 30));
    const row = make('div', 'row trend-switch');
    const detail = make('small', '', '近 30 天活跃 ' + report.activeDays30 + ' 天');
    const tabs = make('div', 'segments');
    for (const n of [7, 30]) {
      const b = press(tabs, '', n + ' 天', () => { period = n; redraw(); });
      b.setAttribute('aria-pressed', String(n === period));
      b.dataset.period = n;
    }
    row.append(detail, tabs);
    const days = period === 7 ? report.days : report.trend;
    const chart = make('div', 'week-chart' + (period === 30 ? ' thirty' : ''));
    const peak = Math.max(1, ...days.map(day => day.total_tokens));
    for (const d of days) {
      const value = d.total_tokens, date = d.date.slice(5).replace('-', '/');
      const select = () => { detail.textContent = date + ' · ' + count(value); };
      const col = press(chart, 'day', '', select);
      col.title = d.date + ' · ' + count(value) + ' Token';
      col.setAttribute('aria-label', col.title);
      col.addEventListener('focus', select);
      col.addEventListener('pointerenter', select);
      const bar = make('i');
      bar.style.height = (value ? 3 + (period === 30 ? 50 : 33) * value / peak : 2) + 'px';
      if (period === 7) col.append(make('span', '', compact(value)), bar, make('small', '', date));
      else col.append(bar);
    }
    body.append(grid, row, chart);
    if (period === 30) {
      const labels = make('div', 'row timespan');
      labels.append(make('small', '', days[0].date.slice(5)), make('small', '', days.at(-1).date.slice(5)));
      body.append(labels);
    }
  }

  function calendar(body, report, redraw) {
    const months = report.months;
    let i = months.findIndex(item => item.date === month);
    if (i < 0) i = months.length - 1;
    const current = months[i];
    const days = report.history.filter(d => d.date.startsWith(current.date));
    const jump = n => { month = months[i + n].date; redraw(); };
    const row = make('div', 'row month-nav');
    const back = press(row, 'month-prev', '‹', () => jump(-1));
    back.disabled = i === 0;
    back.setAttribute('aria-label', '上月');
    const title = make('strong', '', current.date.replace('-', ' / ') + ' · ' + compact(current.total_tokens));
    title.title = count(current.total_tokens) + ' Token';
    row.append(title);
    const next = press(row, 'month-next', '›', () => jump(1));
    next.disabled = i === months.length - 1;
    next.setAttribute('aria-label', '下月');
    const map = make('div', 'month-map');
    for (const weekday of '一二三四五六日') map.append(make('small', '', weekday));
    const first = new Date(days[0].date + 'T12:00:00').getDay();
    const max = Math.max(1, ...days.map(day => day.total_tokens));
    const summary = make('small', 'month-summary', '活跃 ' + current.activeDays + ' 天 · 点击日期查看用量');
    summary.setAttribute('aria-live', 'polite');
    for (const [j, day] of days.entries()) {
      const v = day.total_tokens;
      const cell = press(map, 'heat', Number(day.date.slice(-2)).toString(), () => {
        for (const b of map.children) b.removeAttribute('aria-pressed');
        cell.setAttribute('aria-pressed', 'true');
        summary.textContent = day.date.slice(5) + ' · ' + count(v) + ' Token · 缓存 ' + percent(ratio(day));
      });
      if (!j) cell.style.gridColumnStart = String((first + 6) % 7 + 1);
      if (v) cell.style.setProperty('--heat', (14 + 42 * Math.sqrt(v / max)) + '%');
      cell.title = day.date + ' · ' + count(v) + ' Token';
      cell.setAttribute('aria-label', cell.title);
      if (day.date === report.trend.at(-1).date) cell.setAttribute('aria-current', 'date');
    }
    body.append(row, map, summary);
  }

  function rankings(body, report, redraw) {
    const tabs = make('div', 'segments model-scope');
    for (const [id, label] of Object.entries({ all: '累计', today: '今天', week: '7 天', last30: '30 天', month: '本月' })) {
      const b = press(tabs, '', label, () => { scope = id; redraw(); });
      b.dataset.scope = id;
      b.setAttribute('aria-pressed', String(id === scope));
    }
    const rows = report.models.map(model => ({ name: model.model, data: scope === 'all' ? model : model[scope] }))
      .filter(item => item.data?.total_tokens).sort((a, b) => b.data.total_tokens - a.data.total_tokens);
    const total = rows.reduce((sum, r) => sum + r.data.total_tokens, 0);
    const list = make('div', 'rank');
    for (const { name, data: item } of rows) {
      const details = make('details', 'rank-item');
      const head = make('summary');
      const label = make('span', '', name);
      label.title = name;
      const bar = make('i');
      bar.style.width = Math.max(1, item.total_tokens * 100 / total) + '%';
      head.append(label, make('strong', '', count(item.total_tokens)), bar);
      const breakdown = make('small', '', '占比 ' + percent(item.total_tokens / total) +
        ' · 输入 ' + count(item.input_tokens) + ' · 输出 ' + count(item.output_tokens) +
        ' · 缓存命中 ' + percent(ratio(item)) + ' · 推理 ' + count(item.reasoning_output_tokens));
      details.append(head, breakdown);
      list.append(details);
    }
    if (!rows.length) list.append(make('small', '', '这个时间段没有模型记录'));
    body.append(tabs, list);
  }

  function estimate(body, report) {
    if (!edits.has(report)) edits.set(report, { prices: new Map() });
    const draft = edits.get(report);
    const models = report.models.filter(m => m.model !== '未标注' && m.pricedUsage?.total_tokens);
    const labels = { all: '累计', today: '今天', week: '7 天', last30: '30 天', month: '本月' };
    const tabs = make('div', 'segments price-scope');
    const select = make('select', 'price-model');
    select.setAttribute('aria-label', '设置模型单价');
    for (const m of models) select.append(make('option', '', m.model));
    if (models.some(m => m.model === chosenModel)) select.value = chosenModel;
    else if (models.length) select.value = (models.find(m => m.pricing) || models[0]).model;
    const card = make('div', 'price-card');
    const sub = make('small', 'price-subtotal');
    const dollars = (value, full = false) => value > 0 && value < 0.000001 ? '< $0.000001' :
      '$' + value.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: full || value < 1 ? 6 : 2 });
    const controls = make('div', 'price-grid');
    const fields = {};
    for (const [key, caption] of Object.entries({ input: '非缓存输入', cache: '缓存输入', output: '输出' })) {
      const label = make('label', '', caption);
      const input = make('input', 'price-' + key);
      input.type = 'text';
      input.inputMode = 'decimal';
      input.spellcheck = false;
      input.autocomplete = 'off';
      input.maxLength = 14;
      input.placeholder = '未设置';
      fields[key] = input;
      label.append(input);
      controls.append(label);
    }
    const buttons = make('div', 'row price-actions');
    const note = make('small', 'price-note');
    const bill = make('div', 'price-total');
    const summary = make('strong');
    const explanation = make('details', 'price-explain');
    const coverage = make('summary', 'price-coverage');
    const lines = make('div', 'price-lines');
    explanation.append(coverage, lines);
    const cny = make('span', 'price-cny');
    const saving = make('small', 'price-saving');
    const money = make('div', 'price-money');
    const yuan = n => '¥' + n.toLocaleString('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    const reference = report.estimate.fx;
    const fx = make('details', 'price-fx');
    const fxTitle = make('summary');
    const fxRow = make('div', 'row');
    const value = make('input', 'fx-rate');
    value.setAttribute('aria-label', '每美元兑换人民币');
    value.inputMode = 'decimal';
    value.maxLength = 10;
    value.autocomplete = 'off';
    value.addEventListener('input', () => {
      draft.fx = value.value;
      fxTitle.textContent = '汇率 · 尚未应用';
    });
    controls.addEventListener('input', () => {
      draft.prices.set(select.value, Object.fromEntries(Object.entries(fields).map(([k, el]) => [k, el.value])));
      note.textContent = '自定义统一价 · 美元 / 百万 Token · 未保存';
    });
    fxRow.append(value);
    fx.append(fxTitle, fxRow);
    bill.setAttribute('aria-live', 'polite');
    money.append(summary, cny);
    bill.append(money, saving, explanation);
    function line(name, amount, cls = '') {
      const row = make('div', 'price-line ' + cls);
      const label = make('span', '', name);
      label.title = name;
      row.append(label, make('span', '', amount));
      lines.append(row);
      return row;
    }
    function calculate() {
      const prices = new Map(models.filter(m => m.customPrice).map(m => [m.model, m.customPrice]));
      const rate = report.usdCny ?? reference.rate;
      const result = studioEstimate(report.models, prices, priceScope);
      const total = result.covered + result.missing;
      const since = studioBillingStart(report, priceScope);
      summary.textContent = !result.pricedModels ? '尚未估算' : '约 ' + dollars(result.usd);
      summary.title = result.pricedModels ? dollars(result.usd, true) : '';
      cny.textContent = result.pricedModels ? '≈ ' + yuan(result.usd * rate) : '';
      saving.textContent = result.pricedModels ? (result.saved < 0 ? '缓存多支出 ' : '缓存节省 ') +
        dollars(Math.abs(result.saved)) + ' ≈ ' + yuan(Math.abs(result.saved) * rate) : total ? '当前范围缺少可用价格或用量明细' : '该时段暂无用量';
      saving.title = result.pricedModels ? dollars(Math.abs(result.saved), true) : '';
      coverage.textContent = since + ' 起 · 覆盖 ' + percent(total ? result.covered / total : null) +
        ' · 未计 ' + compact(result.missing) + ' Token';
      coverage.title = '计入 ' + result.pricedModels + ' 个模型 · 已计 ' + count(result.covered) + ' · 未计 ' + count(result.missing) + ' Token';
      coverage.setAttribute('aria-label', '展开费用明细和未计原因，' + coverage.textContent);
      lines.replaceChildren();
      line('已计 Token', count(result.covered), 'price-line-head');
      for (const item of result.rows.sort((a, b) => b.usd - a.usd)) {
        const row = line(item.name, dollars(item.usd) + ' · ' + yuan(item.usd * rate));
        row.title = count(item.covered) + ' Token · ' + dollars(item.usd, true);
      }
      line('未计 Token', count(result.missing), 'price-line-head');
      for (const [key, title] of Object.entries({ review: '自动审核', unnamed: '模型未标注',
        noPrice: '尚未设置单价', incomplete: '明细或分档信息不足' })) {
        if (result.omitted[key]) line(title, count(result.omitted[key]), 'price-omit-' + key);
      }
      fxTitle.textContent = draft.fx != null ? '汇率 · 尚未应用' :
        '汇率 ' + rate + ' · ' + (report.usdCny ? '自定义' : reference.date + ' 中间价');
      value.value = draft.fx ?? String(rate);
    }
    const selected = () => models.find(m => m.model === select.value);
    function fill() {
      if (!models.length) return calculate();
      chosenModel = select.value;
      const m = selected(), bucket = priceScope === 'all' ? m : m[priceScope], q = bucket.pricing;
      const values = draft.prices.get(chosenModel) ?? m.customPrice;
      card.replaceChildren();
      controls.hidden = buttons.hidden = !!q || !!m.excluded;
      card.hidden = !q;
      sub.hidden = !q;
      for (const [k, el] of Object.entries(fields)) el.value = values?.[k] ?? '';
      if (q) {
        note.textContent = '标准 API · 美元 / 百万 Token · ' + report.estimate.asOf;
        const cell = text => card.append(make('span', '', text));
        ['档位', '非缓存输入', '缓存输入', '输出'].forEach(cell);
        for (const [label, p] of [[q.long ? '短' : '统一', q.short], ['长', q.long]]) {
          if (!p) continue;
          cell(label);
          for (const n of [p.input, p.cache, p.output]) cell(n === null ? '—' : String(n));
        }
        const tier = q.long ? ' · 长档 ' + count(q.longRequests) + ' 次' : '';
        sub.textContent = (q.covered ? '本模型 ' + dollars(q.usd) : bucket.billingTokens ? '本模型未计价' : '本模型暂无用量') + tier;
        sub.title = q.long ? '单次输入含缓存超过 ' + count(q.limit) + ' 时整次按长档计费，长档共 ' +
          dollars(q.longCost) : '全部请求按统一单价计算';
      } else if (m.excluded) {
        note.textContent = '内部自动审核 · 未计入费用';
      } else {
        note.textContent = report.priceError ? '本地单价文件不可用，已停用编辑' :
          '自定义统一价 · 美元 / 百万 Token' +
            (draft.prices.has(chosenModel) ? ' · 未保存' : preview ? ' · 模拟' : '');
        for (const b of buttons.children) b.disabled = !!report.priceError;
      }
      calculate();
    }
    for (const [id, title] of Object.entries(labels)) {
      const b = press(tabs, '', title, () => {
        if (select.disabled || (value.disabled && !report.priceError)) return;
        priceScope = id;
        for (const item of tabs.children) item.setAttribute('aria-pressed', String(item.dataset.cost === id));
        fill();
      });
      b.dataset.cost = id;
      b.setAttribute('aria-pressed', String(priceScope === id));
    }
    // A tab change replaces the editor, but not the snapshot it belongs to.
    // Reconcile only the newest editor of this report, even after a round trip.
    draft.sync = (refresh = false) => {
      if (!body.contains(select) || !body.isConnected) return false;
      if (refresh) fill();
      select.disabled = !!draft.busy;
      for (const field of [...buttons.children, ...Object.values(fields), ...fxRow.children]) {
        field.disabled = !!draft.busy || !!report.priceError;
      }
      if (refresh) fx.open = false;
      return true;
    };
    async function saveFx(rate) {
      if (value.disabled || select.disabled || report.priceError) return;
      if (rate !== null && (!/^(?:\d{1,3}(?:\.\d{1,6})?|\.\d{1,6})$/.test(rate) || Number(rate) <= 0 || Number(rate) > 100)) {
        return notify('请填写大于 0 且不超过 100 的汇率，最多 6 位小数', true);
      }
      const usdCny = rate === null ? null : Number(rate);
      draft.busy = true;
      draft.sync();
      try {
        if (!preview) await link.send('price', { asOf: report.asOf, usdCny });
        report.usdCny = usdCny;
        delete draft.fx;
        if (draft.sync(true)) {
          notify(preview ? '仅在模拟页面生效' : rate === null ? '已恢复参考汇率' : '本机汇率已保存');
        }
      } catch { if (draft.sync()) notify('未能保存汇率，请刷新统计后重试', true); }
      finally { draft.busy = false; draft.sync(); }
    }
    press(fxRow, 'fx-reset', '恢复参考价', () => saveFx(null));
    press(fxRow, 'fx-apply', '应用汇率', () => saveFx(value.value.trim()));
    async function save(rates) {
      const m = selected();
      if (m.pricing || m.excluded || report.priceError || select.disabled || value.disabled) return;
      draft.busy = true;
      draft.sync();
      try {
        if (!preview) await link.send('price', { index: report.models.indexOf(m), asOf: report.asOf, rates });
        m.customPrice = rates;
        draft.prices.delete(m.model);
        if (draft.sync(true)) notify(preview ? '仅在模拟页面生效' : rates ? '本机单价已保存' : '已清除本机单价');
      } catch {
        if (draft.sync()) notify('未能保存单价，请刷新统计后重试', true);
      } finally {
        draft.busy = false;
        draft.sync();
      }
    }
    press(buttons, 'price-clear', '清除此模型', () => save(null));
    press(buttons, 'price-use accent', '保存并应用', () => {
      const values = {};
      for (const [key, el] of Object.entries(fields)) {
        const raw = el.value.trim();
        if (!/^(?:\d{1,7}(?:\.\d{1,6})?|\.\d{1,6})$/.test(raw) || Number(raw) > 1e6) {
          el.focus();
          return notify('请完整填写三项非负单价，最多 6 位小数', true);
        }
        values[key] = Number(raw);
      }
      void save(values);
    });
    select.addEventListener('change', fill);
    fill();
    body.append(tabs, bill);
    if (models.length) {
      body.append(select, note, card, sub, controls, buttons, fx);
      draft.sync();
    } else explanation.open = true;
  }

  return {
    draw(page, body, report, redraw) {
      const view = [totals, trend, rankings, calendar, estimate][page];
      if (view) view(body, report, redraw);
    },
    reset() { month = undefined; scope = priceScope = 'all'; },
    destroy() { chosenModel = undefined; }
  };
}
