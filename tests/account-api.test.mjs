import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { createServer, request } from 'node:http';
import { readFileSync } from 'node:fs';
import { mockAccounts, mockLogin } from './account-fixtures.mjs';
import { workspace } from './fixtures.mjs';
import { mediaHandler, createMediaService } from '../src/media.mjs';
import { parseAccountCommand, accountCommand } from '../cli.mjs';
import { parseAction } from '../src/session.mjs';

async function fixture(t) {
  const dir = workspace(t);
  const f = mockAccounts(dir, { running: true });
  const socketPath = join(dir, 'accounts.sock');
  const server = createServer(mediaHandler({ bearer: 'test-auth', accounts: f.manager, current: () => null }));
  await new Promise((resolve, reject) => server.once('error', reject).listen(socketPath, resolve));
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  function send(op, args, overrides = {}) {
    const data = typeof args === 'string' ? args : args === undefined ? '' : JSON.stringify(args);
    return new Promise((resolve, reject) => {
      const req = request({
        socketPath, agent: false, method: overrides.method ?? (args === undefined ? 'GET' : 'POST'),
        path: '/accounts/' + op, headers: { host: '127.0.0.1:9225', authorization: 'Bearer test-auth',
          'content-type': 'application/json', 'content-length': Buffer.byteLength(data), ...overrides.headers }
      }, res => {
        let raw = '';
        res.setEncoding('utf8');
        res.on('data', part => { raw += part; });
        res.on('end', () => resolve({ code: res.statusCode, raw, data: raw && JSON.parse(raw), headers: res.headers }));
      });
      req.on('error', reject);
      req.end(data);
    });
  }
  return { ...f, send };
}

test('metadata endpoint requires host, authorization, method, media type, size and exact schema', async t => {
  const { send, calls } = await fixture(t);
  for (const headers of [{ origin: 'null' }, { host: 'localhost:9225' }, { authorization: 'Bearer wrong' }]) {
    assert.equal((await send('list', undefined, { headers })).code, 403);
  }
  assert.equal((await send('list', {})).code, 405);
  assert.equal((await send('save')).code, 405);
  for (const op of ['login', 'dump', '../switch', 'list?view=secret']) assert.equal((await send(op)).code, 404);
  assert.equal((await send('save', {}, { headers: { 'content-type': 'text/plain' } })).code, 400);
  for (const args of ['{bad', 'x'.repeat(2050), [], null, { path: 'mock' }, { access_token: 'mock' }]) {
    assert.equal((await send('save', args)).code, 400);
  }
  assert.equal((await send('add-new', { relaunch: true })).code, 400);
  assert.equal((await send('switch', { id: 'mock', confirm: true })).code, 400);
  const list = await send('list');
  assert.equal(list.code, 200);
  assert.deepEqual(list.data.accounts, []);
  assert.equal(list.headers['cache-control'], 'no-store');
  assert.equal(list.headers['access-control-allow-origin'], undefined);
  assert.equal(calls.length, 0);
});

test('account HTTP actions only return safe display fields, no raw errors or storage identifiers', async t => {
  const f = await fixture(t);
  f.active();
  const data = await f.send('save', { alias: '办公' });
  const id = data.data.accounts[0].id;
  assert.equal(data.code, 200);
  const rename = await f.send('rename', { id, alias: '主账号' });
  const refreshed = await f.send('refresh', {});
  assert.equal(refreshed.data.accounts[0].alias, '主账号');
  const signup = await f.send('add-new', { confirm: true, relaunch: true });
  assert.equal(signup.data.state.kind, 'signedOut');
  const changed = await f.send('switch', { id, confirm: true, relaunch: true });
  assert.equal(changed.data.state.id, id);
  f.vault.get = async () => { throw Error('MOCK-SECRET ' + f.file); };
  const error = await f.send('remove', { id, confirm: true });
  assert.equal(error.data.ok, false);
  for (const response of [data, rename, refreshed, signup, changed, error]) {
    assert.doesNotMatch(response.raw, /MOCK-|auth\.json|identity|alice|user-|token|fixture\.|mock\.invalid/i);
  }
});

test('an account switch holds a shared lock and rejects overlapping add-new or switch with 409', async t => {
  const f = await fixture(t);
  const { a } = await f.seed();
  const args = { id: a, relaunch: true, confirm: true };
  let entered, release;
  const start = new Promise(resolve => { entered = resolve; });
  const wait = new Promise(resolve => { release = resolve; });
  f.desktop.quit = async () => { entered(); await wait; f.desktop.running = false; };
  const first = f.send('switch', args);
  await start;
  try {
    assert.equal((await f.send('add-new', { confirm: true, relaunch: true })).code, 409);
    assert.equal((await f.send('switch', args)).code, 409);
  } finally { release(); }
  assert.equal((await first).code, 200);
  assert.ok(readFileSync(f.file).equals(mockLogin()));
});

test('internal account client validates isolated session liveness and binds a single-use request', async t => {
  const dir = workspace(t);
  const f = mockAccounts(dir);
  const service = createMediaService({ socketPath: join(dir, 'studio.sock'), current: () => null, accounts: f.manager });
  await service.listen();
  t.after(() => service.close());
  f.active();
  assert.equal((await service.account('save', {}, () => false)).code, 'cancelled');
  assert.equal(f.calls.length, 0);
  const saved = await service.account('save', {}, () => true);
  assert.equal(saved.ok, true);
  assert.equal((await service.account('list', {}, () => true)).accounts.length, 1);
  assert.ok(parseAction(JSON.stringify({ id: 4, action: 'account', payload: { op: 'list' } })));
});

test('CLI verbs route to the mock manager and default to no application restart', async t => {
  const f = mockAccounts(workspace(t));
  const run = args => accountCommand(args, f.manager);
  f.active();
  const id = (await run(['save', '工作'])).accounts[0].id;
  assert.equal((await run(['list'])).accounts[0].id, id);
  assert.equal((await run(['refresh'])).state.kind, 'saved');
  assert.equal((await run(['rename', id, '项目'])).accounts[0].alias, '项目');
  await run(['add-new', '--confirm']);
  await run(['switch', id, '--confirm']);
  assert.equal(f.calls.includes('launch'), false);
  await run(['remove', id, '--confirm']);
  assert.equal(f.items.size, 0);
  assert.deepEqual(parseAccountCommand(['switch', id, '--confirm', '--relaunch']),
    { op: 'switch', payload: { id, confirm: true, relaunch: true } });
  for (const args of [['switch', id], ['save', 'x', '--relaunch'], ['list', '--confirm'], ['remove', id, '--relaunch'],
    ['add-new', '--confirm', '--confirm'], ['save', '--file'], ['save', 'a', 'b'], ['get', id], ['list', 'x']]) {
    assert.throws(() => parseAccountCommand(args));
  }
});

test('panel cannot remove the active or unverified archive, or override the guard in a request', async t => {
  const f = await fixture(t);
  const { a, b } = await f.seed();
  assert.equal((await f.send('remove', { id: b, confirm: true })).data.code, 'verifyFirst');
  assert.equal((await f.send('remove', { id: b, confirm: true, panel: false })).code, 400);
  f.active('other');
  assert.equal((await f.send('remove', { id: a, confirm: true })).data.code, 'verifyFirst');
  assert.deepEqual(f.calls, []);
  const verified = await f.send('refresh', {});
  assert.equal(verified.data.state.kind, 'unsaved');
  assert.equal((await f.send('remove', { id: a, confirm: true })).code, 200);
  assert.equal(f.items.has(a), false);
  assert.ok(f.items.has(b));
  const list = await f.send('list');
  assert.doesNotMatch(list.raw, /stamp|lastKnown|identity|auth\.json|MOCK-/);
});
