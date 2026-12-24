import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { runInNewContext } from 'node:vm';
import { chmodSync, existsSync, linkSync, mkdirSync, readFileSync, realpathSync, statSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { workspace, mockVideo } from './fixtures.mjs';
import { DEFAULTS, createStore } from '../src/config.mjs';
import { createStudio } from '../src/daemon.mjs';
import { createLibrary } from '../src/library.mjs';
import { createTokenReader, usageCSV } from '../src/tokens.mjs';
import { diagnose } from '../src/diagnostics.mjs';
import { createTransfer, portableBundle, importPlan, TRANSFER_DIALOG, transferDialog } from '../src/transfer.mjs';

function rig(t) {
  const root = realpathSync(workspace(t)), store = createStore(join(root, 'dict'));
  const bundle = join(root, '我的主题.czs.json'), csv = join(root, '统计.csv');
  const state = { path: bundle, live: true, dialogs: 0, now: 1000, reads: 0 };
  const dialog = async () => { state.dialogs++; return state.path; };
  const tokens = { read() { state.reads++; return createTokenReader({ home: root }).read(); } };
  const opts = { store, tokens, service: () => ({ close() {} }), transferPicker: dialog };
  const studio = createStudio(opts);
  t.after(() => studio.close());
  const send = (op, extra) => studio.action('transfer', { op, ...extra }, () => state.live);
  const apply = ticket => send('apply', { ticket, confirm: true });
  const fixture = () => writeFileSync(bundle, JSON.stringify(portableBundle({ ...DEFAULTS, theme: 'paper' },
    [{ name: '阅读', settings: { theme: 'matcha' } }])), { mode: 0o600 });
  return { root, store, state, studio, bundle, csv, dialog, send, apply, fixture };
}

test('portable settings use a schema and never include paths, login, native ids or media names', async t => {
  const f = rig(t);
  const path = mockVideo(f.root, 'mock-private.mp4');
  f.store.save({ theme: 'glass', backdrop: 'file', rotation: 5, effect: 'sakura', x: 0.3 }, path);
  f.studio.reload();
  await f.studio.action('library', { op: 'saveLook', name: '工作室' });
  assert.deepEqual(await f.send('export'), { saved: true });
  assert.equal(statSync(f.bundle).mode & 0o777, 0o600);
  const text = readFileSync(f.bundle, 'utf8');
  assert.ok(!text.includes(f.root));
  assert.doesNotMatch(text, /mock-private|accounts|auth\.json|identity|token|folders|recent|favorites|"id"|"media"/i);
  const data = JSON.parse(text);
  assert.equal(data.settings.theme, 'glass');
  assert.equal(data.looks[0].name, '工作室');
  assert.equal(data.looks[0].settings.x, undefined);
  assert.deepEqual(await f.send('export'), { error: 'exists' });
  assert.equal(readFileSync(f.bundle, 'utf8'), text);
  await f.studio.action('patch', { theme: 'light', x: 0.7 });
  const preview = await f.send('preview');
  assert.equal(preview.skipped, 1);
  assert.equal(preview.detached, 1);
  assert.equal(f.store.get().theme, 'light');
  assert.equal((await f.send('apply', { ticket: preview.ticket })).error, 'invalid');
  assert.equal((await f.apply('forged')).error, 'invalid');
  const applied = await f.apply(preview.ticket);
  assert.equal(applied.settings.theme, 'glass');
  assert.equal(applied.settings.x, 0.3);
  assert.equal(applied.settings.rotation, 0);
  assert.equal(applied.settings.backdrop, 'none');
  assert.equal(f.store.get().media, path);
  assert.equal(applied.library.looks.length, 1);
  assert.equal((await f.apply(preview.ticket)).error, 'invalid');
  assert.equal(f.state.reads, 0);
});

test('new looks merge without overwriting existing presets, including capacity limits', async t => {
  const f = rig(t);
  f.fixture();
  const plan = await f.send('preview');
  assert.equal(plan.additions, 1);
  assert.equal((await f.apply(plan.ticket)).library.looks[0].name, '阅读');
  assert.equal(createStore(f.store.dir).get().theme, 'paper');
  const again = await f.send('preview');
  assert.equal(again.additions, 0);
  assert.equal(again.skipped, 1);
  const looks = Array.from({ length: 12 }, (_, i) => ({ name: '名' + i }));
  const data = JSON.parse(readFileSync(f.bundle));
  assert.equal(importPlan(data, f.store.get(), looks).added.length, 0);
});

test('newer settings, cancelled or expired dialogs, detached sessions and changed files invalidate imports', async t => {
  for (const reason of ['cancel', 'expired', 'offline', 'patch', 'disk', 'library']) {
    const f = rig(t);
    f.fixture();
    const lib = createLibrary({ store: f.store, locations: () => ({}) });
    const transfers = createTransfer({ store: f.store, library: lib, dialog: f.dialog, now: () => f.state.now });
    const signal = new AbortController().signal;
    const run = payload => transfers.run(payload, { active: () => f.state.live, signal });
    const { ticket } = await run({ op: 'preview' });
    const apply = () => transfers.run({ op: 'apply', confirm: true, ticket }, { active: () => true, signal });
    if (reason === 'cancel') {
      assert.equal(await run({ op: 'cancel', ticket }), false);
      await assert.rejects(apply);
      continue;
    }
    if (reason === 'expired') f.state.now += 120001;
    if (reason === 'offline') f.state.live = false;
    if (reason === 'patch') f.store.save({ theme: 'dark' });
    if (reason === 'disk') createStore(f.store.dir).save({ theme: 'matcha' });
    if (reason === 'library') lib.mergeLooks(importPlan(JSON.parse(readFileSync(f.bundle)), f.store.get(), []).added);
    assert.deepEqual(await apply(), { error: 'stale' });
    assert.notEqual(createStore(f.store.dir).get().theme, 'paper');
  }
});

test('bad inputs cannot grant paths or add executable settings, and import never replaces invalid files', async t => {
  const f = rig(t);
  f.fixture();
  const sample = JSON.parse(readFileSync(f.bundle));
  for (const data of [null, [], { ...sample, version: 2 }, { ...sample, auth: 'mock' },
    { ...sample, settings: { media: '/private/secret' } },
    { ...sample, settings: { theme: 'invalid' } }, { ...sample, settings: { brightness: -1 } },
    { ...sample, settings: { textColor: 'url(file:private)' } }, { ...sample, settings: {} },
    { ...sample, looks: [{ name: 'abc', settings: { x: 0 } }] },
    { ...sample, looks: [{ name: '../x', settings: { theme: 'glass' } }] },
    { ...sample, looks: [{ name: 'abc', settings: { theme: 'glass' }, media: 'private' }] },
    { ...sample, looks: [...sample.looks, ...sample.looks] },
    JSON.parse('{"format":"codex-zh-studio.preferences","version":1,"settings":{"__proto__":{}},"looks":[]}')]) {
    writeFileSync(f.bundle, JSON.stringify(data));
    assert.equal((await f.send('preview')).error, 'invalid');
  }
  assert.equal(existsSync(join(f.store.dir, 'config.json')), false);
  assert.equal(existsSync(join(f.store.dir, 'library.json')), false);
  assert.equal((await f.send('export', { path: f.csv })).error, 'invalid');
  assert.equal(existsSync(f.csv), false);
});

test('import filters special files, unsafe permissions, links, hidden trees and oversized input', async t => {
  for (const kind of ['suffix', 'symlink', 'hardlink', 'permissions', 'large', 'hidden']) {
    const f = rig(t);
    f.fixture();
    const target = join(f.root, 'indirect.czs.json');
    if (kind === 'suffix') f.state.path = join(f.root, 'auth.json');
    if (kind === 'symlink') { symlinkSync(f.bundle, target); f.state.path = target; }
    if (kind === 'hardlink') linkSync(f.bundle, target);
    if (kind === 'permissions') chmodSync(f.bundle, 0o666);
    if (kind === 'large') writeFileSync(f.bundle, 'a'.repeat(65537));
    if (kind === 'hidden') {
      mkdirSync(join(f.root, '.codex'));
      f.state.path = join(f.root, '.codex', 'test.czs.json');
      writeFileSync(f.state.path, readFileSync(f.bundle));
    }
    const result = await f.send('preview');
    assert.ok(result.error);
    assert.ok(!JSON.stringify(result).includes(f.root));
    assert.equal(f.store.get().theme, 'auto');
  }
});

test('failure saving current preferences compensates imported looks and keeps the former selection', async t => {
  const f = rig(t);
  f.fixture();
  await f.studio.action('library', { op: 'saveLook', name: '旧组合' });
  const { ticket } = await f.send('preview');
  f.store.save = () => { throw Error('mock-private'); };
  assert.deepEqual(await f.apply(ticket), { error: 'save' });
  assert.deepEqual(f.studio.snapshot().library.looks.map(l => l.name), ['旧组合']);
  assert.equal(f.store.get().theme, 'auto');
  assert.deepEqual(JSON.parse(readFileSync(join(f.store.dir, 'library.json'))).looks.map(p => p.name), ['旧组合']);
});

test('native transfer dialog uses fixed argument kinds, cancels cleanly and never receives config contents', async t => {
  const f = rig(t);
  f.state.path = '';
  assert.equal(await f.send('preview'), false);
  assert.equal(await f.send('export'), false);
  for (const op of ['csv', 'export', 'preview']) {
    assert.equal(await transferDialog(op, undefined, async (bin, args) => {
      assert.equal(bin, '/usr/bin/osascript');
      assert.deepEqual(args.slice(0, 5), ['-l', 'JavaScript', '-e', TRANSFER_DIALOG, op]);
      assert.match(args.at(-1), op === 'csv' ? /\.csv$/ : /\.czs\.json$/);
      return { stdout: '\n' };
    }), '');
  }
  await assert.rejects(transferDialog('save-as', null, () => assert.fail('unexpected dialog')));
  if (process.platform === 'darwin') {
    const mock = TRANSFER_DIALOG.replace('Application.currentApplication()', '({activate(){},chooseFile(){return "in"},chooseFileName(o){return o.defaultName}})');
    assert.ok(!mock.includes('Application.currentApplication'));
    for (const op of ['preview', 'export']) {
      const out = execFileSync('/usr/bin/osascript', ['-l', 'JavaScript', '-e', mock, op, 'out.czs.json'],
        { cwd: f.root, env: { HOME: f.root, TMPDIR: f.root }, encoding: 'utf8' }).trim();
      assert.equal(out, op === 'preview' ? 'in' : 'out.czs.json');
    }
  }
});

test('CSV exports only the user-requested aggregate, rejects stale or injected data and escapes formulas', async t => {
  const f = rig(t);
  f.state.path = f.csv;
  assert.equal((await f.send('csv', { asOf: 'no' })).error, 'refresh');
  assert.equal(f.state.dialogs, 0);
  assert.equal(f.state.reads, 0);
  const report = await f.studio.action('tokens', {});
  assert.equal((await f.send('csv', { asOf: 'stale' })).error, 'refresh');
  assert.equal((await f.send('csv', { asOf: report.asOf, text: 'private' })).error, 'invalid');
  assert.equal((await f.send('csv', { asOf: report.asOf })).saved, true);
  assert.equal(f.state.reads, 1);
  assert.equal(statSync(f.csv).mode & 0o777, 0o600);
  const text = readFileSync(f.csv, 'utf8');
  assert.ok(text.startsWith('\ufeff'));
  assert.match(text, /近30天/);
  assert.ok(!text.includes(f.root));
  const fake = usageCSV({ ...report, models: [{ ...report.total, model: '=SUM(1,2)"x' }] });
  assert.ok(fake.includes('"\u0027=SUM(1,2)""x"'));
});

function mocks() {
  return {
    pid: 100, agent: async () => ({ pid: '100', ready: true, loaded: true, auto: true }),
    owner: async () => '777', mounts: async () => ({ candidates: 2, mounted: 2, unavailable: 0 }),
    running: async ({ expectedPid }) => expectedPid === 100, config: () => ({ backdrop: 'file', media: 'mock' }),
    library: () => true, writable: () => true, fileOK: () => true
  };
}

test('legacy imports with a serialized 100% input mask restore theme defaults while explicit solid round-trips', t => {
  workspace(t);
  const state = { ...DEFAULTS, theme:'glass', inputMask:100, inputMaskExplicit:true };
  const bundle = portableBundle(state, []);
  assert.equal(importPlan(bundle,state,[]).settings.inputMaskExplicit,true);
  delete bundle.settings.inputMaskExplicit;
  assert.equal(importPlan(bundle,state,[]).settings.inputMaskExplicit,false);
});
test('doctor verifies identity and aggregates only fixed, safe status fields', async t => {
  const f = rig(t);
  const good = await diagnose(mocks());
  assert.ok(good.every(row => row.status === 'ok'));
  const bad = () => { throw Error('mock-private /file'); };
  const rows = await diagnose({ ...mocks(), owner: bad, running: bad, agent: bad, library: bad,
    config: bad, mounts() { assert.fail('must not inspect untrusted targets'); } });
  assert.equal(rows.find(r => r.name === '窗口挂载').status, 'skip');
  assert.equal(rows.filter(r => r.status === 'fail').length, 5);
  assert.doesNotMatch(JSON.stringify(rows), /mock-private|\/file/);
  const warning = await diagnose({ ...mocks(), owner: () => null, running: () => false, writable: () => false, fileOK: bad });
  assert.ok(warning.filter(r => r.status === 'warn').length >= 4);
  let count = 0;
  const mock = createStudio({ store: f.store, tokens: { read() { assert.fail('token scan'); } },
    service: () => ({ close() {} }), diagnose: () => { count++; return good; } });
  await assert.rejects(mock.action('doctor', { path: 'external' }));
  assert.deepEqual(await Promise.all([mock.action('doctor', {}), mock.action('doctor', {})]), [good, good]);
  assert.equal(count, 1);
  await mock.close();
});

test('equivalent cost bills uncached input, cached input and output once and never assigns a default price', () => {
  const estimate = runInNewContext(readFileSync(new URL('../src/insights.js', import.meta.url), 'utf8') + '\nstudioEstimate');
  const pricedUsage = { total_tokens: 1500000, input_tokens: 1000000, cached_input_tokens: 400000,
    cache_write_input_tokens: 100000, output_tokens: 500000, reasoning_output_tokens: 300000 };
  const models = [{ model: 'demo-a', total_tokens: 1600000, pricedUsage },
    { model: 'demo-b', total_tokens: 1500000, pricedUsage }, { model: '未标注', total_tokens: 1500000, pricedUsage }];
  const prices = new Map();
  assert.equal(estimate(models, prices).missing, 4600000);
  const rates = { input: 2, cache: 0.5, output: 4 };
  prices.set('demo-a', rates);
  prices.set('未标注', rates);
  const result = estimate(models, prices);
  assert.equal(result.pricedModels, 1);
  assert.equal(result.usd, 3.4);
  assert.equal(result.covered, 1500000);
  assert.equal(result.missing, 3100000);
  for (const value of [-1, Infinity, NaN, '2', 1e9]) {
    prices.set('demo-b', { ...rates, input: value });
    assert.equal(estimate(models, prices).usd, 3.4);
  }
  prices.set('demo-b', { input: 0, cache: 0, output: 0 });
  assert.equal(estimate(models, prices).pricedModels, 2);
});

test('preview approvals and CSV snapshots belong to their initiating mount only', async t => {
  const f = rig(t);
  f.fixture();
  const a = {}, b = {};
  const run = (source, payload) => f.studio.action('transfer', payload, () => true, source);
  const { ticket } = await run(a, { op: 'preview' });
  assert.equal((await run(b, { op: 'apply', ticket, confirm: true })).error, 'invalid');
  assert.equal(f.store.get().theme, 'auto');
  await run(b, { op: 'preview' });
  assert.equal((await run(a, { op: 'apply', ticket, confirm: true })).settings.theme, 'paper');
  f.state.path = f.csv;
  const data = await f.studio.action('tokens', {}, () => true, a);
  assert.equal((await run(b, { op: 'csv', asOf: data.asOf })).error, 'refresh');
  assert.equal(existsSync(f.csv), false);
  assert.equal((await run(a, { op: 'csv', asOf: data.asOf })).saved, true);
  assert.equal(f.state.reads, 1);
});

test('a disconnected native picker cannot write after cancellation or overlap another native action', async t => {
  const f = rig(t);
  const picker = Promise.withResolvers();
  const studio = createStudio({ store: f.store, service: () => ({ close() {} }), transferPicker: () => picker.promise });
  t.after(() => studio.close());
  const request = studio.action('transfer', { op: 'export' }, () => f.state.live);
  await assert.rejects(studio.action('transfer', { op: 'preview' }), /busy/);
  await assert.rejects(studio.action('choose', {}), /busy/);
  f.state.live = false;
  picker.resolve(f.bundle);
  assert.equal(await request, false);
  assert.equal(existsSync(f.bundle), false);
});

test('filtered estimates use dated custom counts and add the correct signed cache saving', t => {
  workspace(t);
  const estimate = runInNewContext(readFileSync(new URL('../src/insights.js', import.meta.url), 'utf8') + '\nstudioEstimate');
  const totals = {total_tokens:520000, input_tokens:500000, cached_input_tokens:400000, output_tokens:20000};
  const m = [{ model:'local', total_tokens: 900000, today:{...totals, pricedUsage:totals} },
    {model:'any', excluded:true, today:{total_tokens:20}}];
  const r=estimate(m, new Map([['local',{input:4,cache:1,output:10}]]), 'today');
  assert.equal(r.usd,1);
  assert.equal(r.saved,1.2);
  assert.equal(r.missing,20);
  assert.equal(r.covered,520000);
  assert.equal(estimate(m,new Map([['local',{input:1,cache:4,output:10}]]),'today').saved, -1.2);
});

test('billing breakdown reconciles exclusions and does not attribute pre-cutoff tokens to missing prices', t => {
  workspace(t);
  const code = readFileSync(new URL('../src/insights.js',import.meta.url),'utf8');
  const estimate = runInNewContext(code + '\nstudioEstimate');
  const rows = [
    { model:'codex-auto-review', excluded:true, billingTokens:21, total_tokens:210 },
    { model:'未标注', excluded:true, billingTokens:11 },
    { model:'other', billingTokens:75, pricedUsage:{total_tokens:70, input_tokens:65, output_tokens:5, cached_input_tokens:11} },
    { model:'official', billingTokens:96, pricing:{usd:0.2, saved:0.04, covered:89} },
    { model:'local', total_tokens:600, billingTokens:0 }
  ];
  const r=estimate(rows,new Map());
  assert.deepEqual({...r.omitted},{review:21, unnamed:11, noPrice:70, incomplete:12});
  assert.equal(Object.values(r.omitted).reduce((a,b)=>a+b,0),r.missing);
  const manual = estimate(rows,new Map([['other',{input:2,cache:1,output:3}]]));
  assert.equal(manual.rows.length,2);
  assert.equal(manual.omitted.noPrice,0);
  assert.equal(manual.missing,44);
  assert.equal(manual.covered+manual.missing,203);
  assert.equal(manual.usd,manual.rows.reduce((s,m)=>s+m.usd,0));
});
test('each billing range shows its effective start without crossing the local cutoff', t => {
  workspace(t);
  const start=runInNewContext(readFileSync(new URL('../src/insights.js',import.meta.url),'utf8')+'\nstudioBillingStart');
  const report={estimate:{from:'2026-12-24'},days:[{date:'2027-01-03'},{date:'2027-01-09'}],trend:[{date:'2026-12-11'}]};
  assert.equal(start(report,'all'),'2026-12-24');
  assert.equal(start(report,'today'),'2027-01-09');
  assert.equal(start(report,'last30'),'2026-12-24');
  assert.equal(start(report,'month'),'2027-01-01');
  assert.equal(start(report,'week'),'2027-01-03');
});

test('doctor reports every fixed lock without reading it, following links or deleting it', async t => {
  const dir = workspace(t);
  for (const name of ['.config.json.write.tmp', '.library.json.write.tmp', '.prices.json.write.tmp', '.accounts.lock']) {
    writeFileSync(join(dir,name),'private mock contents');
  }
  const issues = (await diagnose({...mocks(), lockDirectory:dir})).filter(row => row.name.endsWith('锁'));
  assert.equal(issues.length,4);
  for(const row of issues) {
    assert.equal(row.status,'warn');
    assert.match(row.detail,/重查|确认/);
    assert.doesNotMatch(JSON.stringify(row),/private|\/|mock/);
  }
  assert.ok(existsSync(join(dir,'.accounts.lock')));
  unlinkSync(join(dir,'.accounts.lock'));
  symlinkSync(join(dir,'missing'),join(dir,'.accounts.lock'));
  assert.equal((await diagnose({...mocks(),lockDirectory:dir})).filter(row=>row.status==='warn').length,4);
});

test('doctor distinguishes a changed Node from foreign processes and rejects readable invalid backgrounds', async t => {
  const dir=workspace(t);
  const rows=await diagnose({...mocks(),agent:async()=>({loaded:true,ready:false,pid:'100',nodeMismatch:true})});
  for (const row of rows.filter(r=>['登录守护','媒体 9225'].includes(r.name))) {
    assert.equal(row.status,'fail');
    assert.match(row.detail,/Node.*重启/);
  }
  for(const name of ['bad.mp4','bad.bin','ok.mp4']) {
    const media=mockVideo(dir,name);
    if(name==='bad.mp4') writeFileSync(media,Buffer.alloc(30));
    const result=await diagnose({...mocks(),fileOK:undefined,config:()=>({backdrop:'file',media})});
    assert.equal(result.find(r=>r.name==='背景文件').status,name==='ok.mp4'?'ok':'warn');
  }
});
