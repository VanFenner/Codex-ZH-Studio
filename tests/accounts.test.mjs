import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, linkSync, readFileSync, readdirSync, statSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { runInNewContext } from 'node:vm';
import { candidate, workspace } from './fixtures.mjs';
import { createStudio, createSupervisor } from '../src/daemon.mjs';
import { createStore } from '../src/config.mjs';
import { mockLogin, mockAccounts } from './account-fixtures.mjs';
import { createAccounts } from '../src/accounts.mjs';
import { createFileAuth, fileMode } from '../src/account-files.mjs';
import { fail, inspectLogin } from '../src/account-policy.mjs';

const code = name => e => e.code === name;
const switching = id => ({ id, confirm: true, relaunch: true });
const fixture = (t, opts) => mockAccounts(workspace(t), opts);
const noSecret = value => assert.doesNotMatch(JSON.stringify(value),
  /MOCK-|alice|@mock\.invalid|user-bob|team01|fixture\.|id_token|refresh_token|access_token|OPENAI_API_KEY|auth\.json/i);
const wiped = f => { for (const b of f.issued) assert.ok(b.every(x => x === 0), 'temporary input was cleared'); };

test('identity survives refresh but separates different users of a workspace and different workspaces', () => {
  const a = inspectLogin(mockLogin());
  assert.deepEqual(inspectLogin(mockLogin('alice', 'team01', 2)), a);
  assert.notEqual(inspectLogin(mockLogin('alice', 'team02')).identity, a.identity);
  assert.notEqual(inspectLogin(mockLogin('bob')).identity, a.identity);
  assert.equal(a.email, 'a•••@m•••');
  noSecret(a);
});

test('reject invalid, mixed, linked and external login formats without reporting content', () => {
  const sample = JSON.parse(mockLogin());
  for (const input of [null, {}, { ...sample, other_sessions: [] }, { ...sample, other_sessions: [sample] },
    { ...sample, auth_mode: 'apikey' }, { ...sample, OPENAI_API_KEY: 'MOCK-KEY' },
    { ...sample, unexpected: true }, { ...sample, tokens: { ...sample.tokens, account_id: 'wrong' } },
    { ...sample, tokens: { ...sample.tokens, refresh_token: '' } }, { ...sample, tokens: { id_token: 'bad' } }]) {
    assert.throws(() => inspectLogin(Buffer.from(JSON.stringify(input))), code('unsupported'));
  }
  assert.throws(() => inspectLogin(Buffer.from('{MOCK-SECRET')), code('unsupported'));
});

test('file policy refuses unknown or competing stores, config overrides and ambiguous declarations', t => {
  assert.equal(fileMode(' # cli_auth_credentials_store = "keyring"\nmodel = "mock"\n'), true);
  assert.equal(fileMode('cli_auth_credentials_store = "file" # ok\n[features]\ntest=true'), true);
  for (const config of ['cli_auth_credentials_store = "auto"', 'cli_auth_credentials_store="keyring"',
    '"cli_auth_credentials_store" = "ephemeral"', "cli_auth_credentials_store='other'",
    'cli_auth_credentials_store = "file"\ncli_auth_credentials_store = "auto"',
    '"cli_auth_credentials_\\u0073tore" = "keyring"', '[x]\ncli_auth_credentials_store="file"']) {
    assert.equal(fileMode(config), false);
  }
  const f = fixture(t);
  f.active();
  for (const env of [{ CODEX_HOME: '/mock' }, { OPENAI_API_KEY: 'mock' }, { CODEX_API_KEY: 'mock' }]) {
    assert.throws(() => createFileAuth(f.home, { env }).read(), code('storage'));
  }
  const conf = join(f.home, 'config.toml');
  writeFileSync(conf, 'cli_auth_credentials_store = "auto"');
  assert.throws(() => f.auth.read(), code('storage'));
  assert.throws(() => createFileAuth(f.home, { managed: [conf] }).read(), code('storage'));
});

test('list is metadata only, save deduplicates, rename touches no vault, deleting an archive never signs out', async t => {
  const f = fixture(t), { manager, active, calls, dict, items, file } = f;
  active();
  assert.deepEqual((await manager.run('list')).accounts, []);
  assert.deepEqual(calls, []);
  const first = await manager.run('save', { alias: '工作' });
  const id = first.accounts[0].id;
  assert.equal(first.state.kind, 'saved');
  active('alice', 'team01', 2);
  const updated = await manager.run('save');
  assert.equal(updated.accounts.length, 1);
  assert.equal(updated.accounts[0].id, id);
  assert.ok(items.get(id).equals(mockLogin('alice', 'team01', 2)));
  assert.equal(updated.accounts[0].alias, '工作');
  calls.length = 0;
  const renamed = await manager.run('rename', { id, alias: '工作主号' });
  assert.equal(renamed.accounts[0].alias, '工作主号');
  assert.deepEqual(calls, []);
  const metadata = JSON.parse(readFileSync(join(dict, 'accounts.json')));
  assert.equal(statSync(join(dict, 'accounts.json')).mode & 0o777, 0o600);
  noSecret([metadata, first, renamed, updated]);
  assert.equal('identity' in renamed.accounts[0], false);
  assert.equal(metadata.accounts[0].identity.length, 64);
  assert.deepEqual(readdirSync(dict), ['accounts.json']);
  await assert.rejects(manager.run('remove', { id }), code('confirm'));
  const removed = await manager.run('remove', { id, confirm: true });
  assert.equal(removed.accounts.length, 0);
  assert.equal(removed.state.kind, 'unsaved');
  assert.ok(readFileSync(file).equals(mockLogin('alice', 'team01', 2)));
  assert.equal(items.size, 0);
  wiped(f);
});

test('aliases, unsupported arguments, duplicate aliases and unexpected document fields fail closed', async t => {
  const f = fixture(t);
  const { a, b } = await f.seed();
  for (const alias of ['', 'bad\nname', 'work@example.invalid', '<script>', 'X'.repeat(25), 'sk-EXAMPLE']) {
    await assert.rejects(f.manager.run('rename', { id: a, alias }), code('alias'));
  }
  await assert.rejects(f.manager.run('rename', { id: a, alias: '个人' }), code('duplicate'));
  await assert.rejects(f.manager.run('save', { alias: '工作' }), code('duplicate'));
  await assert.rejects(f.manager.run('switch', { ...switching(b), file: 'any' }), code('invalid'));
  await assert.rejects(f.manager.run('add-new', { confirm: 'true' }), code('confirm'));
  await assert.rejects(f.manager.run('export'), code('invalid'));
  await assert.rejects(f.manager.run('list', { token: 'mock' }), code('invalid'));
  const records = f.index.read();
  records[0].secret = 'MOCK-SECRET';
  writeFileSync(join(f.dict, 'accounts.json'), JSON.stringify({ version: 1, accounts: records }));
  await assert.rejects(f.manager.run('list'), code('metadata'));
  assert.equal(f.calls.includes('quit'), false);
});

test('symlinks, hardlinks, public login files and unsafe metadata are rejected', async t => {
  const f = fixture(t);
  const other = join(f.home, 'sample');
  writeFileSync(other, mockLogin(), { mode: 0o600 });
  for (const make of [symlinkSync, linkSync]) {
    make(other, f.file);
    await assert.rejects(f.manager.run('save'), code('unsafe'));
    unlinkSync(f.file);
  }
  f.active();
  chmodSync(f.file, 0o644);
  await assert.rejects(f.manager.run('save'), code('unsafe'));
  symlinkSync(other, join(f.dict, 'accounts.json'));
  await assert.rejects(f.manager.run('list'), code('metadata'));
  assert.equal(f.items.size, 0);
});

test('locking spans UI and CLI instances, refuses re-entry, releases on completion', async t => {
  const f = fixture(t, { running: true });
  const { a } = await f.seed();
  let signal, resume;
  const started = new Promise(r => { signal = r; });
  const wait = new Promise(r => { resume = r; });
  f.desktop.quit = async () => { signal(); await wait; f.desktop.running = false; };
  const first = f.manager.run('switch', switching(a));
  await started;
  assert.equal(f.manager.isSwitching(), true);
  const second = createAccounts(f.adapters);
  await assert.rejects(f.manager.run('add-new', { confirm: true }), code('busy'));
  await assert.rejects(second.run('save'), code('busy'));
  assert.ok(existsSync(join(f.dict, '.accounts.lock')));
  resume();
  await first;
  assert.equal(f.manager.isSwitching(), false);
  assert.equal(existsSync(join(f.dict, '.accounts.lock')), false);
  assert.equal((await second.run('refresh')).state.id, a);
});

test('silent availability probe is followed by explicit authorization only on a user refresh', async t => {
  const f = fixture(t);
  await f.seed();
  const modes = [];
  f.vault.probe = async (_id, mode) => { modes.push(mode); fail('vaultLocked'); };
  await f.manager.run('list');
  assert.deepEqual(modes, []);
  await assert.rejects(f.manager.run('refresh'), code('vaultLocked'));
  assert.deepEqual(modes, [false, true]);
  assert.equal((await f.manager.run('list')).state.kind, 'locked');
  wiped(f);
});

test('a changed active file invalidates the label on list without reading a login or keychain item', async t => {
  const f = fixture(t);
  const { b } = await f.seed();
  assert.equal((await f.manager.run('list')).state.id, b);
  f.active('new-user');
  f.calls.length = 0;
  const result = await f.manager.run('list');
  assert.equal(result.state.kind, 'unknown');
  assert.equal(result.state.id, null);
  assert.deepEqual(f.calls, []);
});

test('verified current backup precedes normal quit, guarded replacement and opt-in relaunch', async t => {
  const f = fixture(t, { running: true });
  const { a, b } = await f.seed();
  f.active('bob', 'team01', 2);
  const result = await f.manager.run('switch', switching(a));
  assert.equal(result.state.id, a);
  assert.equal(result.state.kind, 'selected');
  noSecret(result);
  assert.ok(f.items.get(b).equals(mockLogin('bob', 'team01', 2)));
  assert.ok(readFileSync(f.file).equals(mockLogin()));
  assert.deepEqual(f.calls.filter(v => !['read', 'current'].includes(v)),
    ['get-true', 'update', 'get-true', 'get-true', 'quit', 'replace', 'launch']);
  assert.deepEqual(readdirSync(f.home), ['auth.json']);
  for (const name of readdirSync(f.dict)) noSecret(readFileSync(join(f.dict, name), 'utf8'));
  wiped(f);
});

test('add-new clears only the active slot after archiving, signed-out switch restores without launching', async t => {
  const f = fixture(t);
  f.active();
  const another = await f.manager.run('add-new', { confirm: true });
  assert.equal(another.state.kind, 'signedOut');
  assert.equal(existsSync(f.file), false);
  assert.equal(f.items.size, 1);
  const id = another.accounts[0].id;
  await f.manager.run('switch', { id, confirm: true });
  assert.ok(readFileSync(f.file).equals(mockLogin()));
  assert.ok(!f.calls.includes('quit') && !f.calls.includes('launch'));
  wiped(f);
});

test('running apps require explicit relaunch, switching to same user only saves', async t => {
  const f = fixture(t, { running: true });
  const { a, b } = await f.seed();
  await assert.rejects(f.manager.run('switch', { id: a, confirm: true }), code('running'));
  assert.deepEqual(f.calls, ['current']);
  await f.manager.run('switch', switching(b));
  assert.equal(f.calls.includes('quit'), false);
  assert.equal(f.calls.includes('replace'), false);
});

test('failed backup, wrong destination, declined quit and abandoned contexts never replace an active slot', async t => {
  for (const scenario of ['backup', 'target', 'quit', 'cancelled', 'missing']) {
    const f = fixture(t, { running: true });
    const { a } = await f.seed();
    if (scenario === 'backup') {
      f.active('bob', 'team01', 7);
      f.vault.write = async () => fail('vault');
    }
    if (scenario === 'target') f.items.set(a, mockLogin('mallory'));
    if (scenario === 'missing') f.items.delete(a);
    if (scenario === 'quit') f.desktop.quit = async () => fail('quit');
    const before = readFileSync(f.file);
    let checks = 0;
    await assert.rejects(f.manager.run('switch', switching(a),
      () => scenario !== 'cancelled' || ++checks < 3),
      code({ backup: 'vault', target: 'mismatch', quit: 'quit', cancelled: 'cancelled', missing: 'vaultMissing' }[scenario]));
    assert.ok(readFileSync(f.file).equals(before));
    assert.equal(f.calls.some(s => ['replace', 'launch', 'quit'].includes(s)), false);
    assert.equal(f.manager.isSwitching(), false);
    wiped(f);
  }
});

test('failure before or after writing/clearing restores previous credentials and reopens once', async t => {
  for (const op of ['switch', 'add-new']) for (const after of [true, false]) {
    const f = fixture(t, { running: true });
    const { a } = await f.seed();
    const replace = f.auth.replace;
    let first = true;
    f.auth.replace = (old, next) => {
      if (!first) return replace(old, next);
      first = false;
      if (after) replace(old, next);
      throw Error('MOCK-SECRET write');
    };
    const args = op === 'switch' ? switching(a) : { confirm: true, relaunch: true };
    await assert.rejects(f.manager.run(op, args), code('write'));
    assert.ok(readFileSync(f.file).equals(mockLogin('bob')));
    assert.equal(f.calls.filter(v => v === 'launch').length, 1);
    assert.equal(f.desktop.running, true);
    wiped(f);
  }
});

test('incorrect Keychain read-back restores the old slot and prevents any quit or replacement', async t => {
  const f = fixture(t, { running: true });
  const { a, b } = await f.seed();
  f.active('bob', 'team01', 8);
  const get = f.vault.get;
  let reads = 0;
  f.vault.get = async (id, allow) => {
    if (id === b && ++reads === 2) {
      const wrong = mockLogin('unrelated');
      f.issued.push(wrong);
      return wrong;
    }
    return get(id, allow);
  };
  await assert.rejects(f.manager.run('switch', switching(a)), code('vault'));
  assert.ok(f.items.get(b).equals(mockLogin('bob')));
  assert.ok(readFileSync(f.file).equals(mockLogin('bob', 'team01', 8)));
  assert.equal(f.calls.filter(v => v === 'update').length, 2);
  assert.ok(!f.calls.some(v => ['quit', 'replace', 'launch'].includes(v)));
  wiped(f);
});

test('recovery does not overwrite a newer third-party login or touch a restarted application', async t => {
  for (const running of [false, true]) {
    const f = fixture(t, { running: true });
    const { a } = await f.seed();
    const replace = f.auth.replace;
    let attempts = 0;
    f.auth.replace = (old, target) => {
      attempts++;
      replace(old, target);
      f.active('third-party');
      f.desktop.running = running;
      throw Error('simulated late failure');
    };
    await assert.rejects(f.manager.run('switch', switching(a)), code('recovery'));
    assert.ok(readFileSync(f.file).equals(mockLogin('third-party')));
    assert.equal(attempts, 1);
    assert.ok(!f.calls.includes('launch'));
    assert.equal(f.manager.isSwitching(), false);
    assert.equal(existsSync(join(f.dict, '.accounts.lock')), false);
    wiped(f);
  }
});

test('conditional replacement discards the staged file on conflict and installs private active files', t => {
  const f = fixture(t);
  f.active('bob');
  assert.throws(() => f.auth.replace(mockLogin('old'), mockLogin()), code('changed'));
  assert.deepEqual(readdirSync(f.home), ['auth.json']);
  assert.ok(readFileSync(f.file).equals(mockLogin('bob')));
  f.auth.replace(mockLogin('bob'), mockLogin());
  assert.equal(statSync(f.file).mode & 0o777, 0o600);
  assert.deepEqual(readdirSync(f.home), ['auth.json']);
  assert.ok(readFileSync(f.file).equals(mockLogin()));
});

test('launch failure reverts before retry, unknown concurrent edits survive', async t => {
  const f = fixture(t, { running: true });
  const { a } = await f.seed();
  let launches = 0;
  f.desktop.launch = async () => { if (!launches++) fail('launch'); f.desktop.running = true; };
  await assert.rejects(f.manager.run('switch', switching(a)), code('launch'));
  assert.equal(launches, 2);
  assert.ok(readFileSync(f.file).equals(mockLogin('bob')));
  f.desktop.quit = async () => { f.desktop.running = false; f.active('carol'); };
  await assert.rejects(f.manager.run('switch', switching(a)), code('changed'));
  assert.ok(readFileSync(f.file).equals(mockLogin('carol')));
  assert.equal(launches, 3);
  wiped(f);
});

test('metadata write failure compensates new, updated and removed keychain entries', async t => {
  const f = fixture(t);
  f.active();
  const write = f.index.write;
  f.index.write = () => { throw Error('MOCK-SECRET disk full'); };
  await assert.rejects(f.manager.run('save'), code('metadata'));
  assert.equal(f.items.size, 0);
  f.index.write = write;
  const { a, b } = await f.seed();
  f.index.write = () => fail('metadata');
  f.active('bob', 'team01', 5);
  await assert.rejects(f.manager.run('save'), code('metadata'));
  assert.ok(f.items.get(b).equals(mockLogin('bob')));
  await assert.rejects(f.manager.run('remove', { id: a, confirm: true }), code('metadata'));
  assert.ok(f.items.get(a).equals(mockLogin('alice')));
  wiped(f);
});

test('supervisor keeps ticking through keychain UI and pauses only for the desktop transition', async t => {
  for (const cancel of [false, true]) {
    const f = fixture(t, { running: true });
    const { a } = await f.seed();
    const prompt = Promise.withResolvers(), entered = Promise.withResolvers();
    const get = f.vault.get;
    f.vault.get = async (id, allow) => {
      if (id === a) {
        entered.resolve();
        await prompt.promise;
        if (cancel) fail('vaultLocked');
      }
      return get(id, allow);
    };
    const studio = createStudio({ accounts: f.manager, store: createStore(f.dict), service: () => ({ close() {} }) });
    let beats = 0;
    const supervisor = createSupervisor(studio, {
      owner: async () => '101', list: async () => [candidate()],
      connect: () => ({ connect() {}, isOpen: () => true }),
      session: client => ({ client, installed: true, start() {}, refresh() { beats++; }, stop() {} })
    });
    t.after(async () => { await supervisor.close(); await studio.close(); });
    await supervisor.tick();
    const quit = f.desktop.quit;
    let duringQuit;
    f.desktop.quit = async () => {
      await supervisor.tick();
      duringQuit = beats;
      await quit();
    };
    const pending = f.manager.run('switch', switching(a));
    await entered.promise;
    await assert.rejects(f.manager.run('save'), code('busy'));
    for (let i = 0; i < 17; ++i) await supervisor.tick(); // 59.5 s at the production cadence
    assert.equal(beats, 17);
    prompt.resolve();
    if (cancel) {
      await assert.rejects(pending, code('vaultLocked'));
      assert.ok(!f.calls.includes('quit'));
    } else {
      await pending;
      assert.equal(duringQuit, 17);
    }
    await supervisor.tick();
    assert.equal(beats, 18);
    wiped(f);
  }
});

test('watchdog grants one bounded wake-up grace period but still cleans up a lost connection', t => {
  workspace(t);
  const source = readFileSync(new URL('../src/injector.js', import.meta.url), 'utf8');
  const create = runInNewContext(source + '\ncreateStudioHeartbeat');
  let now = 0;
  const clock = create(() => now);
  for (now = 10000; now <= 30000; now += 10000) assert.equal(clock.expired(), false);
  assert.equal(clock.expired(), true);
  clock.beat();
  now += 3600000;
  assert.equal(clock.expired(), false);
  now += 3500;
  clock.beat();
  now += 10000;
  assert.equal(clock.expired(), false);
  now += 120000;
  assert.equal(clock.expired(), false);
  now += 60000;
  assert.equal(clock.expired(), true);
});

test('list consumes success and sanitized failure notices exactly once and retains a locked identity', async t => {
  const f = fixture(t, { running: true });
  const { a, b } = await f.seed();
  await f.manager.run('switch', switching(a));
  const selected = await f.manager.run('list');
  assert.match(selected.notice, /已选择/);
  assert.equal(selected.problem, false);
  assert.equal((await f.manager.run('list')).notice, null);
  f.vault.get = async () => fail('vaultLocked');
  await assert.rejects(f.manager.run('switch', switching(b)), code('vaultLocked'));
  const locked = await f.manager.run('list');
  assert.equal(locked.problem, true);
  assert.match(locked.notice, /钥匙串/);
  assert.deepEqual(locked.state, { id: a, email: selected.state.email, kind: 'locked' });
  const again = await f.manager.run('list');
  assert.equal(again.notice, null);
  assert.equal(again.problem, false);
  noSecret([selected, locked, again]);
  wiped(f);
});

test('a busy CDP port prevents changes after quit or rolls back a late launch conflict without retry', async t => {
  for (const stage of ['quit', 'launch']) {
    const f = fixture(t, { running: true });
    const { a } = await f.seed();
    f.desktop[stage] = async () => { f.calls.push(stage); f.desktop.running = false; fail('cdpBusy'); };
    await assert.rejects(f.manager.run('switch', switching(a)), code('cdpBusy'));
    assert.equal(f.calls.filter(k => k === 'launch').length, stage === 'launch' ? 1 : 0);
    assert.equal(f.calls.filter(k => k === 'replace').length, stage === 'launch' ? 2 : 0);
    assert.ok(readFileSync(f.file).equals(mockLogin('bob')));
    const report = await f.manager.run('list');
    assert.equal(report.problem, true);
    assert.match(report.notice, /9224/);
    wiped(f);
  }
});

test('file mode ignores trailing comments and unrelated quoted table keys without relaxing root policy', t => {
  const f = fixture(t);
  const config = [
    'model = "mock#model" # cli_auth_credentials_store = "keyring"',
    "prompt = 'quoted # text' # cli_auth_credentials_store",
    'cli_auth_credentials_store = "file" # cli_auth_credentials_store',
    '[projects]',
    '"C:\\\\mock\\\\repo" = { trust_level = "trusted" }',
    '"escaped\\"#key" = "value" # cli_auth_credentials_store'
  ].join('\n');
  assert.equal(fileMode(config), true);
  f.active();
  writeFileSync(join(f.home, 'config.toml'), config);
  const bytes = f.auth.read();
  assert.ok(bytes.equals(mockLogin()));
  bytes.fill(0);
  for (const invalid of [
    'cli_auth_credentials_store = "keyring" # cli_auth_credentials_store = "file"',
    'cli_auth_credentials_store = "file#ignored"',
    '"cli_auth_credentials_\\u0073tore" = "keyring" # unrelated',
    'model = "mock" # [projects]\n"cli_auth_credentials_\\u0073tore" = "keyring"',
    'prompt = """\n[projects]\n"""\n"cli_auth_credentials_\\u0073tore" = "auto"',
    'examples = [\n["nested"]\n]\n"cli_auth_credentials_\\u0073tore" = "auto"',
    '[projects]\ncli_auth_credentials_store = "file"'
  ]) assert.equal(fileMode(invalid), false);
  wiped(f);
});

test('a fresh service restores a display-only hint without reading the login and drops it on file changes', async t => {
  const f = fixture(t);
  const { a, b } = await f.seed();
  const restart = () => createAccounts(f.adapters);
  const fresh = restart();
  assert.deepEqual((await fresh.run('list')).state, { kind: 'remembered', id: b, email: 'b•••@m•••' });
  assert.equal((await fresh.run('list')).state.kind, 'remembered');
  assert.deepEqual(f.calls, []);
  const data = JSON.parse(readFileSync(join(f.dict, 'accounts.json')));
  assert.deepEqual(Object.keys(data.lastKnown).sort(), ['id', 'stamp']);
  assert.equal(data.lastKnown.id, b);
  assert.match(data.lastKnown.stamp, /^[a-f0-9]{64}$/);
  noSecret(data);
  f.active('alice');
  assert.equal((await fresh.run('list')).state.kind, 'unknown');
  assert.deepEqual(f.calls, []);
  assert.equal((await fresh.run('refresh')).state.id, a);
  assert.equal((await restart().run('list')).state.id, a);
  await fresh.run('switch', { id: b, confirm: true });
  assert.equal((await restart().run('list')).state.id, b);
  await fresh.run('add-new', { confirm: true });
  assert.equal((await restart().run('list')).state.id, null);
  assert.equal(JSON.parse(readFileSync(join(f.dict, 'accounts.json'))).lastKnown, undefined);
  wiped(f);
});

test('panel removal requires fresh state and rejects a login change during keychain authorization', async t => {
  const f = fixture(t);
  const { a, b } = await f.seed();
  const manager = createAccounts(f.adapters);
  const remove = id => manager.run('remove', { id, confirm: true }, () => true, { panel: true });
  await assert.rejects(remove(a), code('verifyFirst'));
  assert.deepEqual(f.calls, []);
  await manager.run('refresh');
  await assert.rejects(remove(b), code('verifyFirst'));
  const get = f.vault.get;
  f.vault.get = async (...args) => { f.active('alice'); return get(...args); };
  await assert.rejects(remove(a), code('verifyFirst'));
  assert.equal(f.items.size, 2);
  assert.equal(f.calls.includes('remove'), false);
  await assert.rejects(remove(b), code('verifyFirst'));
  wiped(f);
});

test('a stale or malformed hint cannot grant access and legacy metadata stays readable', async t => {
  const f = fixture(t);
  const { b } = await f.seed();
  const path = join(f.dict, 'accounts.json');
  const data = JSON.parse(readFileSync(path));
  const fresh = createAccounts(f.adapters);
  const legacy = { version: 1, accounts: data.accounts };
  writeFileSync(path, JSON.stringify(legacy));
  assert.equal((await fresh.run('list')).state.kind, 'unknown');
  for (const lastKnown of [{ id: b }, { ...data.lastKnown, extra: true }, { id: 'invalid', stamp: '1'.repeat(64) }]) {
    writeFileSync(path, JSON.stringify({ ...legacy, lastKnown }));
    await assert.rejects(fresh.run('list'), code('metadata'));
  }
  writeFileSync(path, JSON.stringify(data));
  chmodSync(f.file, 0o644);
  assert.equal((await fresh.run('list')).state.kind, 'unknown');
  assert.deepEqual(f.calls, []);
});

test('a login change during vault removal restores the slot instead of publishing the change', async t => {
  const f = fixture(t);
  const { a } = await f.seed();
  const remove = f.vault.remove;
  f.vault.remove = async id => { await remove(id); f.active('alice'); };
  await assert.rejects(f.manager.run('remove', { id: a, confirm: true }, () => true, { panel: true }), code('verifyFirst'));
  assert.equal(f.items.size, 2);
  assert.ok(f.items.get(a).equals(mockLogin()));
  assert.equal(f.index.read().length, 2);
  wiped(f);
});

test('signature preflight precedes login access and is repeated before a switch commits', async t => {
  for (const running of [false,true]) for (const rejectAt of [1,2]) {
    const f = fixture(t, {running});
    const { a } = await f.seed();
    const before = readFileSync(f.file);
    let checks=0;
    f.desktop.verify = async () => { if (++checks === rejectAt) fail('app'); };
    await assert.rejects(f.manager.run('switch', switching(a)), code('app'));
    assert.equal(checks, rejectAt);
    assert.ok(!f.calls.includes('replace') && !f.calls.includes('clear'));
    assert.ok(before.equals(readFileSync(f.file)));
    if (rejectAt === 1) assert.deepEqual(f.calls, ['current']);
    wiped(f);
  }
});

test('credential-store text in unrelated values is ignored without admitting a second store key', t => {
  workspace(t);
  for (const text of [
    'notes = "cli_auth_credentials_store"',
    "notes = 'cli_auth_credentials_store = keyring'",
    'example = """cli_auth_credentials_store = "auto"\n"""',
    'cli_auth_credentials_store = "file"\ncomment = "cli_auth_credentials_store # literal"',
    'other_cli_auth_credentials_store = true',
    '[projects]\nnotes = "cli_auth_credentials_store"'
  ]) assert.equal(fileMode(text),true);
  for (const text of [
    'notes = "cli_auth_credentials_store"\ncli_auth_credentials_store = "keyring"',
    '[cli_auth_credentials_store]', 'cli_auth_credentials_store.more = "file"', '"cli_auth_credentials_store" = "auto"',
    'cli_auth_credentials_store = "file"\ncli_auth_credentials_store = "file"'
  ]) assert.equal(fileMode(text),false);
});
