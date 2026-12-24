function studioMaintenanceMarkup(icons) {
  return `
    <div class="manage-home">
      <div class="maintenance-row">
        <button class="outline doctor-open">${icons('check')}插件自检</button>
        <button class="outline remount">${icons('reset')}重载面板</button>
      </div>
      <div class="maintenance-row">
        <button class="outline export-config">${icons('down')}导出配置</button>
        <button class="outline import-config">${icons('upload')}导入配置</button>
      </div>
      <small class="manage-hint">配置仅含界面偏好和组合名称，不含媒体路径、账号和用量。</small>
      <hr>
      <button class="outline quiet">${icons('pause')}暂停所有动态效果</button>
      <button class="outline relocate">${icons('reset')}重置悬浮栏位置</button>
      <button class="outline native-look">${icons('screen')}恢复原生外观，保留素材</button>
    </div>
    <div class="doctor-view" hidden>
      <div class="row manage-head"><button class="manage-back">‹ 返回</button>
        <strong>插件自检</strong><button class="doctor-run">重查</button></div>
      <div class="doctor-rows" aria-live="polite"></div>
      <small class="doctor-note"></small>
    </div>
    <div class="import-view" hidden>
      <h2>确认导入配置</h2>
      <div class="import-detail"></div>
      <small>保留本机同名组合和素材。文件壁纸不随配置迁移，导入后使用原生底色，定时轮换关闭。</small>
      <div class="maintenance-row">
        <button class="outline cancel-import">取消</button>
        <button class="accent apply-import">应用配置</button>
      </div>
    </div>`;
}

function mountStudioMaintenance({ shell, listen, link, signal, initial, notify, flush, update, inspect, report, make }) {
  const pane = shell.querySelector('#pane2');
  const $ = selector => pane.querySelector(selector);
  const buttons = ['.import-config', '.export-config', '.apply-import', '.cancel-import', '.remount', '.doctor-run', '.doctor-open'];
  const preview = !!initial.preview;
  const reloadLabel = [...$('.remount').childNodes];
  const errors = { stale: '配置已变化或超时，请重新导入', exists: '文件已存在，请换一个文件名',
    refresh: '统计已过期，请先刷新用量',
    suffix: '请保留 .czs.json 或 .csv 后缀', rollback: '保存失败，请核对原配置和组合',
    save: '保存失败，已保留原配置', invalid: '无法处理文件，请检查格式和权限' };
  let plan, timer, armed, busy = false, generation = 0, detail = 'home';
  if (preview) $('.manage-hint').textContent = '离线模拟 · 文件读写及重载功能仅在桌面插件中提供。';
  function enable(on) {
    busy = !on;
    for (const key of buttons) $(key).disabled = busy || (preview && !key.startsWith('.doctor'));
    $('.export-csv').disabled = busy || preview || !report();
  }
  function view(next) {
    detail = next;
    $('.manage-home').hidden = next !== 'home';
    $('.doctor-view').hidden = next !== 'doctor';
    $('.import-view').hidden = next !== 'import';
    shell.querySelector('.content').scrollTop = 0;
  }
  function disarm() {
    clearTimeout(armed);
    armed = undefined;
    $('.remount').replaceChildren(...reloadLabel);
  }
  function cancel() {
    ++generation;
    disarm();
    clearTimeout(timer);
    if (plan && !signal.aborted) {
      void link.send('transfer', { op: 'cancel', ticket: plan.ticket }).catch(() => {});
    }
    plan = undefined;
    view('home');
  }
  async function check() {
    const id = ++generation;
    view('doctor');
    const list = $('.doctor-rows'), note = $('.doctor-note');
    list.replaceChildren(make('small', '', '正在核实本机状态…'));
    note.textContent = '';
    enable(false);
    try {
      const data = await link.send('doctor', {});
      if (id !== generation || signal.aborted) return;
      const rows = [...data, inspect()];
      list.replaceChildren();
      for (const row of rows) {
        const line = make('div', 'doctor-line');
        line.dataset.result = row.status;
        line.append(make('i'), make('span', '', row.name), make('small', '', row.detail));
        list.append(line);
      }
      const issues = rows.filter(r => ['warn', 'fail'].includes(r.status)).length;
      note.textContent = preview ? '离线示例，未访问本机服务' : issues ?
        issues + ' 项需留意 · 未自动修改服务' : '检查完成 · 未读取登录或会话内容';
    } catch {
      if (id === generation) list.replaceChildren(make('small', '', '自检未完成，请在项目目录运行 node cli.mjs doctor'));
    } finally { if (!signal.aborted) enable(true); }
  }
  async function transfer(op) {
    if (preview || busy) return;
    const id = generation;
    const request = { op };
    if (op === 'apply') {
      if (!plan) return;
      request.ticket = plan.ticket;
      request.confirm = true;
      clearTimeout(timer);
      plan = undefined;
    }
    if (op === 'csv') {
      if (!report()) return;
      request.asOf = report().asOf;
    }
    enable(false);
    try {
      if (!await flush() || signal.aborted || id !== generation) return;
      const result = await link.send('transfer', request);
      if (signal.aborted || !result) return;
      if (id !== generation && op === 'preview') {
        if (result.ticket) void link.send('transfer', { op: 'cancel', ticket: result.ticket }).catch(() => {});
        return;
      }
      if (result.error) return notify(errors[result.error] || errors.invalid, true);
      if (op === 'preview') {
        plan = result;
        const names = { auto: '跟随', light: '浅色', dark: '深色', glass: '毛玻璃', paper: '暖纸张',
          matcha: '护眼青', daylight: '日光玻璃', galaxy: '星海夜幕', clear: '极致透明', personal: '自定义' };
        const summary = $('.import-detail');
        summary.replaceChildren();
        for (const [label, value] of [['目标主题', names[plan.theme]], ['将改变的设置', plan.changed + ' 项'],
          ['新增组合', plan.additions + ' 组'], ['同名或超限跳过', plan.skipped + ' 组'], ['未迁移的文件壁纸', plan.detached + ' 项']]) {
          const line = make('div', 'row');
          line.append(make('span', '', label), make('strong', '', value));
          summary.append(line);
        }
        view('import');
        timer = setTimeout(() => { cancel(); notify(errors.stale, true); }, 120000);
      } else if (op === 'apply') {
        update(result);
        notify('已导入外观设置和组合');
      } else notify(op === 'csv' ? 'CSV 汇总已保存' : '配置已导出');
    } catch { if (!signal.aborted) notify('操作未完成，请检查文件或连接', true); }
    finally {
      if (!signal.aborted) {
        if (op === 'apply') view('home');
        enable(true);
      }
    }
  }
  listen(pane, 'click', async e => {
    const b = e.target.closest('button');
    if (!e.isTrusted || !b || b.disabled || busy || signal.aborted) return;
    if (!b.matches('.remount') && armed) disarm();
    if (b.matches('.doctor-open,.doctor-run')) return void check();
    if (b.matches('.manage-back,.cancel-import')) return cancel();
    if (b.matches('.import-config')) return void transfer('preview');
    if (b.matches('.apply-import')) return void transfer('apply');
    if (b.matches('.export-config')) return void transfer('export');
    if (b.matches('.export-csv')) return void transfer('csv');
    if (b.matches('.remount')) {
      if (!armed) {
        b.textContent = '确认重载？';
        armed = setTimeout(disarm, 4000);
        notify('仅重载本窗口，清除临时统计，保留已保存单价');
        return;
      }
      disarm();
      enable(false);
      try {
        if (!await flush() || signal.aborted) return;
        await link.send('remount', { confirm: true });
      } catch { if (!signal.aborted) notify('请等待其他操作完成后再试', true); }
      finally { if (!signal.aborted) enable(true); }
    }
  });
  listen(pane, 'keydown', e => {
    if (e.key === 'Escape' && (detail !== 'home' || armed)) {
      e.stopPropagation();
      cancel();
    }
  });
  signal.addEventListener('abort', () => { clearTimeout(timer); clearTimeout(armed); }, { once: true });
  enable(true);
  return { cancel, sync() { enable(!busy); } };
}
