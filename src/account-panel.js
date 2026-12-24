// Display only masked account metadata. Opening Studio never requests a login refresh.
function mountStudioAccounts({ shell, icon, listen, signal, link, notify, preview }) {
  const pane = shell.querySelector('#pane3');
  const profile = shell.querySelector('.profile');
  const content = shell.querySelector('.content');
  const $ = selector => pane.querySelector(selector);
  const make = (name, cls, text) => {
    const el = document.createElement(name);
    if (cls) el.className = cls;
    if (text != null) el.textContent = text;
    return el;
  };
  const button = (op, text, id, label, symbol) => {
    const el = make('button', 'acct-' + op, text);
    el.dataset.account = op;
    if (id) el.dataset.id = id;
    if (symbol) el.innerHTML = icon(symbol);
    el.title = label;
    el.setAttribute('aria-label', label);
    return el;
  };
  function field(cls, label, placeholder) {
    const input = make('input', cls);
    input.type = 'text';
    input.maxLength = 24;
    input.autocomplete = 'off';
    input.spellcheck = false;
    input.placeholder = placeholder;
    input.setAttribute('aria-label', label);
    return input;
  }
  pane.innerHTML = '<div class="acct-alert" aria-live="polite" hidden></div>' +
    '<div class="acct-current"><i>' + icon('user') +
    '</i><div><strong></strong><small></small></div><button class="acct-refresh" data-account="refresh" ' +
    'title="核对本机文件登录和钥匙串存档" aria-label="刷新当前登录">' + icon('reset') + '刷新</button></div>' +
    '<div class="acct-actions"><button class="acct-save accent" data-account="save" ' +
    'title="读取本机登录，保存到钥匙串。留空沿用别名或自动命名">保存 / 更新当前</button>' +
    '<button class="acct-add-new" data-account="add-new" title="备份当前登录，重启后登录新号">＋ 登录新号</button></div>' +
    '<div class="acct-heading"><strong>已保存账号</strong><small></small></div>' +
    '<div class="acct-list"></div><small class="acct-privacy">' + icon('lock') + '<span aria-live="polite"></span></small>';
  const alias = field('acct-alias', '当前账号别名（可选）', '输入别名（可选，留空沿用或自动命名）');
  $('.acct-actions').before(alias);
  const alert = $('.acct-alert'), list = $('.acct-list'), hint = $('.acct-privacy span');
  const privacy = preview ? '模拟账号 · 所有操作仅在此页生效' : '钥匙串存档 · 切换前自动备份并重启';
  hint.textContent = privacy;
  const labels = {
    unknown: '尚未核对登录', saved: '已存档', unsaved: '尚未存档', signedOut: '等待登录',
    selected: '待核对', remembered: '上次核对', missing: '需重新存档', locked: '待授权'
  };
  const actions = { save: '存档已更新', rename: '已重命名', remove: '已移除本地档案', refresh: '已核对本机登录' };
  const progress = {
    list: '', refresh: '正在核对本机登录…', save: '正在保存，请留意钥匙串授权…',
    rename: '正在更新别名…', remove: '正在移除存档…',
    switch: '正在备份并切换账号，请留意授权提示…', 'add-new': '正在备份并准备登录新号…'
  };
  let state = { kind: 'unknown', id: null }, records = [], editing, pending, notice;
  let busy = false, visible = false;
  const record = id => records.find(a => a.id === id);
  const canRemove = () => ['saved', 'unsaved', 'signedOut', 'missing'].includes(state.kind);
  const privacyHint = () => !preview && records.length && !canRemove() ?
    '刷新核对当前登录后，可移除其他存档' : privacy;
  function note(message, error = false) {
    alert.textContent = message || '';
    alert.classList.toggle('problem', error);
    alert.hidden = !message;
  }
  function render() {
    const current = record(state.id);
    const label = labels[state.kind] || labels.unknown;
    const headline = current?.alias || state.email || label;
    const subtitle = current ? [current.email || state.email, label].filter(Boolean).join(' · ') :
      state.email ? label : state.kind === 'signedOut' ? '请使用官方登录页' : '点击刷新核对当前登录';
    profile.dataset.kind = state.kind;
    profile.querySelector('span').textContent = current?.alias || (
      state.kind === 'unknown' ? (preview ? '模拟账号' : '本机账号') : label);
    profile.title = '账号 · ' + headline + (current ? ' · ' + label : '');
    if (!pending) hint.textContent = privacyHint();
    $('.acct-current').dataset.kind = state.kind;
    $('.acct-current strong').textContent = headline;
    $('.acct-current strong').title = headline;
    $('.acct-current small').textContent = subtitle;
    $('.acct-heading small').textContent = records.length + ' 个';
    list.replaceChildren();
    if (!records.length) list.append(make('small', 'acct-empty', '还没有存档，登录后可直接保存。'));
    for (const a of records) {
      const row = make('div', 'acct-row');
      const chosen = a.id === state.id;
      if (chosen) row.dataset.selected = 'true';
      if (editing === a.id) {
        const input = field('acct-rename-input', '重命名 ' + a.alias, '输入新别名');
        input.value = a.alias;
        row.append(input, button('apply', '保存', a.id, '保存别名'), button('cancel', '取消', a.id, '取消改名'));
      } else {
        const info = make('div', 'acct-info');
        const name = make('strong', '', a.alias);
        name.title = a.alias;
        info.append(name, make('small', '', a.email || '本地账号'));
        row.append(make('i', 'acct-dot'), info);
        if (chosen) row.append(make('span', 'acct-badge', state.kind === 'saved' ? '当前' : label));
        else row.append(button('switch', '切换', a.id, '切换到 ' + a.alias));
        row.append(button('rename', '', a.id, '编辑 ' + a.alias, 'edit'));
        if (!chosen && canRemove()) row.append(button('remove', '', a.id, '移除存档 ' + a.alias, 'close'));
      }
      list.append(row);
    }
  }
  function edit(id) {
    const prior = editing;
    editing = id;
    note('');
    render();
    if (id) {
      const input = $('.acct-rename-input');
      input.focus();
      input.select();
    } else {
      [...list.querySelectorAll('.acct-rename')].find(b => b.dataset.id === prior)?.focus();
    }
  }

  // A confirmation belongs to one live button, operation and archive only.
  // Also check the deadline synchronously in case a suspended timer ran late.
  function disarm() {
    if (!pending) return;
    const { control, children, title, label, timer } = pending;
    pending = null;
    clearTimeout(timer);
    control.classList.remove('acct-confirm');
    control.replaceChildren(...children);
    control.title = title;
    if (label) control.setAttribute('aria-label', label);
    else control.removeAttribute('aria-label');
    hint.textContent = privacyHint();
  }
  function confirm(control, op, id) {
    const now = Date.now();
    const accepted = pending?.control === control && pending.op === op && pending.id === id &&
      now >= pending.start && now - pending.start < 4000;
    disarm();
    if (accepted) return true;
    const remove = op === 'remove';
    const caption = remove ? '移除？' : op === 'switch' ? '确认重启？' : '确认退出并登新号？';
    const detail = remove ? '仅移除本机存档，当前登录不变' : '请先结束任务并关闭相关 CLI、IDE';
    pending = { control, op, id, start: now, children: [...control.childNodes], title: control.title,
      label: control.getAttribute('aria-label'), timer: setTimeout(disarm, 4000) };
    control.textContent = caption;
    control.classList.add('acct-confirm');
    control.title = preview ? '仅模拟本次操作' : detail;
    control.setAttribute('aria-label', id ? caption + ' ' + record(id).alias : caption);
    hint.textContent = preview ? '4 秒内再次点击确认模拟操作' : '4 秒内确认 · ' + detail;
    return false;
  }
  function working(on) {
    busy = on;
    pane.setAttribute('aria-busy', String(on));
    for (const control of pane.querySelectorAll('button,input')) control.disabled = on;
  }
  async function perform(op, args = {}) {
    if (busy || signal.aborted) return;
    disarm();
    working(true);
    note(progress[op]);
    try {
      const result = await link.send('account', { op, ...args });
      if (signal.aborted) return;
      if (!result.ok) {
        if (['vaultLocked', 'verifyFirst'].includes(result.code) || op === 'refresh') {
          state = result.code === 'vaultLocked' ? { ...state, kind: 'locked' } : { kind: 'unknown' };
          editing = null;
          render();
        }
        note(result.message || '本次操作未完成', true);
        if (visible) content.scrollTop = 0;
        return;
      }
      state = result.state;
      records = result.accounts;
      editing = null;
      if (['save', 'switch', 'add-new'].includes(op)) alias.value = '';
      render();
      // A metadata-only header update can consume a one-shot backend notice.
      // Keep it until the account tab is actually shown.
      if (result.notice) notice = { message: result.notice, problem: result.problem === true };
      if (visible && notice) {
        note(notice.message, notice.problem);
        notice = null;
      } else note('');
      if (actions[op]) notify(actions[op]);
    } catch {
      if (!signal.aborted) note('未收到处理结果，请刷新并核对当前登录。', true);
    } finally {
      working(false);
      if (visible && !signal.aborted && alert.classList.contains('problem')) {
        if (op === 'rename') $('.acct-rename-input')?.focus();
        if (op === 'save') alias.focus();
      }
    }
  }
  function applyRename() {
    if (editing && record(editing)) void perform('rename', { id: editing, alias: $('.acct-rename-input').value.trim() });
  }
  listen(pane, 'click', e => {
    if (!e.isTrusted || busy || signal.aborted || !visible) return;
    const control = e.target.closest('button[data-account]');
    if (pending?.control !== control) disarm();
    if (!control || control.disabled) return;
    const { account: op, id } = control.dataset;
    if (op === 'refresh') return void perform('refresh');
    if (op === 'save') {
      const value = alias.value.trim();
      return void perform('save', value ? { alias: value } : {});
    }
    if (op === 'rename' && record(id)) return edit(id);
    if (op === 'cancel') return edit(null);
    if (op === 'apply' && id === editing) return applyRename();
    if (!['switch', 'remove', 'add-new'].includes(op)) return;
    if (op === 'remove' && !canRemove()) return;
    if (op !== 'add-new' && (!record(id) || id === state.id)) return;
    if (!confirm(control, op, id)) return;
    const args = { confirm: true };
    if (op !== 'add-new') args.id = id;
    if (op !== 'remove') args.relaunch = true;
    void perform(op, args);
  });
  listen(pane, 'keydown', e => {
    if (e.isComposing || e.keyCode === 229) { e.stopPropagation(); return; }
    if (e.key === 'Escape') {
      if (pending) disarm();
      else if (editing && !busy) edit(null);
      else if (e.target === alias && alias.value && !busy) alias.value = '';
      else return;
      e.stopPropagation();
    } else if (e.key === 'Enter' && e.target.matches('.acct-rename-input')) {
      e.preventDefault();
      if (e.isTrusted && !e.repeat && !busy && visible) applyRename();
    } else if (e.repeat && e.key === 'Enter' && e.target.matches('button')) e.preventDefault();
  });
  listen(pane, 'focusin', e => { if (pending && e.target !== pending.control) disarm(); });
  listen(window, 'pointerdown', e => {
    if (pending && e.target !== shell.getRootNode().host) disarm();
  }, { capture: true });
  listen(window, 'blur', disarm);
  listen(document, 'visibilitychange', disarm);
  signal.addEventListener('abort', disarm, { once: true });
  render();
  return {
    show(next, opening) {
      visible = next;
      disarm();
      if (!visible) alias.value = '';
      if (busy) return;
      if (editing) { editing = null; render(); }
      note('');
      if (visible || opening) void perform('list');
    }
  };
}
