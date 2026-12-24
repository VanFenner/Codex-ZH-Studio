import test from 'node:test';
import assert from 'node:assert/strict';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { EventEmitter } from 'node:events';
import { workspace, candidate } from './fixtures.mjs';
import { verifiedOwner, isCodexUiTarget, isUiUrl, listenerPid, CdpClient, listTargets } from '../src/cdp.mjs';
import { parseAction, StudioSession, GUARD } from '../src/session.mjs';
import { createSupervisor } from '../src/daemon.mjs';
import { BINDING, WORLD } from '../src/constants.mjs';

test('allow only known, top-level production window entry points', () => {
  const target = candidate();
  assert.ok(isCodexUiTarget(target));
  assert.ok(isUiUrl('app://-/index.html?restoreLastRoute=1'));
  assert.ok(isUiUrl('codex-frame://prod/desktop-frame/public/installed/rev-16/index.html?desktopFrame=1'));
  const blocked = ['app://-/index.html?initialRoute=%2Favatar-overlay',
    'app://-/index.html#initialRoute=%2Fcheckout', 'app://-/detached-window.html',
    'app://-/graphics-prewarmer.html', 'app://-/index.html?initialRoute=%2Flogin',
    'app://other/index.html', 'app://fs/@fs/anything', 'devtools://devtools/bundled',
    'https://example.invalid/', 'file:///index.html', 'http://127.0.0.1:9225/',
    'http://localhost:9321/', 'codex-frame://prod/untrusted/index.html?desktopFrame=1',
    'codex-frame://prod/desktop-frame/public/installed/rev/index.html'];
  for (const url of blocked) assert.equal(isCodexUiTarget({ ...target, url }, 9321), false, url);
  for (const type of ['iframe', 'worker', 'app', 'webview', 'browser']) {
    assert.equal(isCodexUiTarget({ ...target, type }), false);
  }
  for (const webSocketDebuggerUrl of ['ws://127.0.0.1:9224/devtools/page/BAD',
    'ws://localhost:9224/devtools/page/C0DE', 'ws://127.0.0.1:9225/devtools/page/C0DE',
    target.webSocketDebuggerUrl + '?q', 'ws://example.invalid:9224/devtools/page/C0DE']) {
    assert.equal(isCodexUiTarget({ ...target, webSocketDebuggerUrl }), false);
  }
});

test('listener ownership requires a single IPv4 loopback, binary and bundle match', async () => {
  const good = 'p123\nn127.0.0.1:9224';
  for (const line of ['', 'p123\nn*:9224', good + '\nn[::1]:9224', 'p222\n' + good]) {
    assert.equal(listenerPid(line), null);
  }
  const fakery = (exe = '/Applications/ChatGPT.app/Contents/MacOS/ChatGPT', bundle = 'com.openai.codex') =>
    async bin => bin.endsWith('lsof') ? good : bin.endsWith('ps') ? exe : bundle;
  assert.equal(await verifiedOwner(fakery()), '123');
  assert.equal(await verifiedOwner(fakery('/Applications/Codex.app/Contents/MacOS/Codex')), '123');
  await assert.rejects(verifiedOwner(fakery('/tmp/ChatGPT')), /unexpected process/);
  await assert.rejects(verifiedOwner(fakery(undefined, 'net.invalid')), /unexpected application/);
  assert.equal(await verifiedOwner(async () => { throw { code: 1, stderr: '' }; }), null);
  await assert.rejects(verifiedOwner(async () => { throw { code: 1, stderr: 'denied' }; }));
});

test('one verified socket shared with the signed Computer Use child is a single desktop listener', async t => {
  const dir = workspace(t);
  const user = process.getuid();
  const main = ['p101', 'R1', 'cChatGPT', 'u' + user, 'f69', 'tIPv4', 'd0xabc123', 'n127.0.0.1:9224'].join('\n');
  const child = ['p102', 'R101', 'cSkyComputerUseService', 'u' + user, 'f69', 'tIPv4', 'd0xabc123', 'n127.0.0.1:9224'].join('\n');
  const helper = join(homedir(), '.codex/computer-use/Codex Computer Use.app/Contents/MacOS/SkyComputerUseService');
  const checked = [];
  const fake = ({ list = main + '\n' + child, path = helper, bundle = 'com.openai.sky.CUAService', reject = false } = {}) =>
    async (bin, args) => {
      if (bin.endsWith('lsof')) { assert.ok(args.at(-1).includes('d')); return list; }
      if (bin.endsWith('ps')) return args.includes('101') ? '/Applications/ChatGPT.app/Contents/MacOS/ChatGPT' : path;
      if (bin.endsWith('plutil')) return args.at(-1).includes('Computer Use.app') ? bundle : 'com.openai.codex';
      if (bin.endsWith('codesign')) {
        assert.match(args[2], /anchor apple generic.*2DC432GLL2/);
        checked.push(args.at(-1));
        if (reject && args.at(-1) === helper) throw Error('invalid signature');
        return '';
      }
      throw Error('unexpected command');
    };
  assert.equal(await verifiedOwner(fake()), '101');
  assert.deepEqual(checked, ['/Applications/ChatGPT.app/Contents/MacOS/ChatGPT', helper]);
  assert.equal(await verifiedOwner(fake({ list: child + '\n' + main })), '101');
  for (const wrong of [child.replace('R101', 'R99'), child.replace('f69', 'f70'),
    child.replace('0xabc123', '0xabc124'), child.replace('d0xabc123\n', ''),
    child.replace('IPv4', 'IPv6'), child.replace('u' + user, 'u' + (user + 1)),
    child.replace('127.0.0.1', '*'), child.replace('SkyComputerUseService', 'Other'),
    child + '\nf71\nn127.0.0.1:9224', child + '\np103\nn127.0.0.1:9224']) {
    await assert.rejects(verifiedOwner(fake({ list: main + '\n' + wrong })), /unsafe listener/);
  }
  await assert.rejects(verifiedOwner(fake({ path: join(dir, 'SkyComputerUseService') })), /unexpected process/);
  await assert.rejects(verifiedOwner(fake({ bundle: 'invalid' })), /unexpected application/);
  await assert.rejects(verifiedOwner(fake({ reject: true })), /invalid signature/);
  await assert.rejects(verifiedOwner(fake({ list: child })), /unexpected process/);
});

class MockSocket extends EventTarget {
  readyState = 0;
  static last;
  constructor() { super(); MockSocket.last = this; }
  open() { this.readyState = 1; this.dispatchEvent(new Event('open')); }
  reply(data) { this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(data) })); }
  send(data) { this.sent = JSON.parse(data); }
  close() { this.readyState = 3; this.dispatchEvent(new Event('close')); }
}
function connected() {
  const client = new CdpClient('mock:', MockSocket);
  const opening = client.connect();
  const socket = MockSocket.last;
  socket.open();
  return { client, opening, socket };
}

test('opening timeout closes CONNECTING sockets and rejects pending handshakes', async () => {
  const client = new CdpClient('mock:', MockSocket);
  await assert.rejects(client.connect(10), /handshake/);
  assert.equal(MockSocket.last.readyState, 3);
  const opening = client.connect();
  client.close();
  await assert.rejects(opening);
  assert.equal(client.isOpen(), false);
});

test('CDP request matching, events, error redaction, timeout and remote disconnect', async () => {
  const { client, opening, socket } = connected();
  await opening;
  let events = 0;
  client.onEvent(() => events++);
  socket.reply({ method: 'Page.frameNavigated' });
  assert.equal(events, 1);
  const op = client.send('Page.getFrameTree');
  socket.reply({ id: socket.sent.id, result: { ok: true } });
  assert.deepEqual(await op, { ok: true });
  const error = client.send('Runtime.evaluate');
  socket.reply({ id: socket.sent.id, error: { message: 'sensitive example' } });
  await assert.rejects(error, e => !e.message.includes('sensitive'));
  await assert.rejects(client.send('timeout', {}, 5), /timeout/);
  const pending = client.send('Page.enable');
  socket.close();
  await assert.rejects(pending, /disconnected/);
  socket.reply({ method: 'other' });
  assert.equal(events, 1);
  assert.equal(client.isOpen(), false);
});

test('CDP bridge rejects unknown actions, malformed requests and oversized inputs', () => {
  for (const raw of ['{}', 'not json', 'x'.repeat(2050), 'null',
    '{"id":0,"action":"choose","payload":{}}', '{"id":1,"action":"launch","payload":{}}',
    '{"id":1,"action":"choose","payload":[]}']) assert.equal(parseAction(raw), undefined);
  assert.equal(parseAction('{"id":1,"action":"choose","payload":{}}').action, 'choose');
});

test('isolated binding ignores other contexts, non-main navigations and stale bundles', async () => {
  let event, revision = 1, requests = 0, match = true;
  const evals = [];
  const client = {
    onEvent(fn) { event = fn; return () => {}; }, isOpen: () => true, close() {},
    async send(method, p) {
      if (method === 'Runtime.addBinding') assert.equal(p.executionContextName, WORLD);
      if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'main', url: 'app://-/index.html' } } };
      if (method === 'Page.createIsolatedWorld') {
        assert.deepEqual(p, { frameId: 'main', worldName: WORLD });
        return { executionContextId: 7 };
      }
      if (method === 'Runtime.evaluate') {
        assert.equal(p.contextId, 7);
        evals.push(p.expression);
        return { result: { value: p.expression === GUARD ? match : true } };
      }
      return {};
    }
  };
  const session = new StudioSession(client, {
    expression: () => 'bundle-' + revision,
    async action() { requests++; }
  });
  await session.start();
  const binding = { name: BINDING, payload: '{"id":1,"action":"choose","payload":{}}' };
  event('Runtime.bindingCalled', { ...binding, executionContextId: 8 });
  event('Runtime.bindingCalled', { ...binding, executionContextId: 7 });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(requests, 1);
  event('Page.frameNavigated', { frame: { parentId: 'main' } });
  event('Runtime.executionContextCreated', { context: { auxData: { frameId: 'main', isDefault: false } } });
  await new Promise(resolve => setTimeout(resolve, 310));
  assert.equal(evals.filter(s => s === GUARD).length, 2);
  event('Page.frameNavigated', { frame: { id: 'main' } });
  event('Page.frameNavigated', { frame: { id: 'main' } });
  revision = 2;
  await new Promise(resolve => setTimeout(resolve, 310));
  assert.deepEqual(evals.filter(s => s.startsWith('bundle-')), ['bundle-1', 'bundle-2']);
  match = false;
  await session.refresh();
  assert.equal(session.installed, false);
  assert.ok(evals.at(-1).includes('destroy'));
  await session.stop();
});

test('discovery preserves the page type through the real supervisor and omits titles and unrelated targets', async t => {
  workspace(t);
  const main = candidate('desktop');
  const raw = JSON.stringify([{ ...main, title: 'mock-private', description: 'mock-private' },
    { ...candidate('embedded'), type: 'webview' }, { ...candidate('worker'), type: 'shared_worker' },
    { ...candidate('other'), type: 'other' }, { ...candidate('login'), url: 'app://-/index.html#login' }]);
  const list = () => listTargets((options, done) => {
    assert.equal(options.path, '/json/list');
    assert.equal(options.port, 9224);
    const response = Readable.from([Buffer.from(raw.slice(0, 17)), Buffer.from(raw.slice(17))]);
    response.statusCode = 200;
    done(response);
    return new EventEmitter();
  });
  const opened = [];
  const supervisor = createSupervisor({}, {
    owner: async () => '123', list,
    connect: url => ({ async connect() { opened.push(url); }, isOpen: () => true }),
    session: client => ({ client, installed: true, async refresh() {}, async start() {}, async stop() {} })
  });
  await supervisor.tick();
  assert.equal(supervisor.count(), 1);
  assert.deepEqual(opened, [main.webSocketDebuggerUrl]);
  assert.deepEqual(await list(), [main]);
  await supervisor.close();
});

test('supervisor waits while absent, refuses other targets and reconnects only the lost client', async () => {
  let owner = null, lists = 0, opens = 0, closes = 0;
  const clients = [];
  const supervisor = createSupervisor({}, {
    owner: async () => owner,
    list: async () => { lists++; return [candidate(), { ...candidate('web'), url: 'https://example.invalid/' }]; },
    connect: () => {
      const client = { connected: false, async connect() { this.connected = true; opens++; },
        isOpen() { return this.connected; } };
      clients.push(client);
      return client;
    },
    session: client => ({ client, installed: true, async refresh() {}, async start() {},
      async stop() { client.connected = false; closes++; } })
  });
  await supervisor.tick();
  assert.equal(lists, 0);
  owner = '11';
  await Promise.all([supervisor.tick(), supervisor.tick()]);
  await supervisor.tick();
  assert.equal(opens, 1);
  clients[0].connected = false;
  await supervisor.tick();
  assert.equal(opens, 2);
  owner = '12';
  await supervisor.tick();
  assert.equal(opens, 3);
  owner = null;
  await supervisor.tick();
  assert.equal(closes, 3);
  assert.equal(supervisor.count(), 0);
  await supervisor.close();
});

const settle = () => new Promise(resolve => setImmediate(resolve));
async function isolatedSession(t) {
  workspace(t);
  const replies = [], requests = [], released = [];
  let emit, allowed = true, contextId = 9;
  const client = {
    onEvent(fn) { emit = fn; return () => {}; }, isOpen: () => true, close() {},
    async send(method, params) {
      if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'main', url: candidate().url } } };
      if (method === 'Page.createIsolatedWorld') return { executionContextId: contextId };
      if (method === 'Runtime.evaluate') {
        const match = params.expression.match(/\?\.receive\((.*)\)$/);
        if (match) replies.push([params.contextId, ...JSON.parse('[' + match[1] + ']')]);
        return { result: { value: params.expression !== GUARD || allowed } };
      }
      return {};
    }
  };
  const session = new StudioSession(client, {
    expression: () => 'mount()',
    release(source) { released.push(source); },
    action(action, payload, active, source) {
      const { promise, resolve, reject } = Promise.withResolvers();
      requests.push({ action, active, resolve, reject, source });
      return promise;
    }
  });
  t.after(() => session.stop());
  await session.start();
  return {
    session, requests, replies, released, emit,
    allow(value) { allowed = value; },
    replace() { emit('Runtime.executionContextDestroyed', { executionContextId: contextId++ }); },
    send(id, action = 'tokens', payload = {}) {
      emit('Runtime.bindingCalled', { name: BINDING, executionContextId: contextId,
        payload: JSON.stringify({ id, action, payload }) });
    }
  };
}

test('same-document routes and default-world readiness keep all live bridge requests connected', async t => {
  const f = await isolatedSession(t);
  const actions = ['choose', 'tokens', 'account', 'slice'];
  actions.forEach((action, i) => f.send(i + 1, action));
  await settle();
  for (let n = 0; n < 4; ++n) f.emit('Page.navigatedWithinDocument', { frameId: 'main' });
  f.emit('Runtime.executionContextCreated', { context: { auxData: { isDefault: true, frameId: 'main' } } });
  await f.session.refresh();
  assert.deepEqual(f.requests.map(r => r.action), actions);
  assert.equal(f.released.length, 0);
  assert.ok(f.requests.every(r => r.active()));
  f.requests.forEach(r => r.resolve(r.action));
  await settle();
  assert.deepEqual(f.replies, actions.map((value, i) => [9, i + 1, true, value]));
});

test('usage report ownership is released on reload, context loss and shutdown, never shared across mounts', async t => {
  const f = await isolatedSession(t);
  const scan = async () => {
    f.send(1, 'tokens');
    await settle();
    const request = f.requests.at(-1);
    request.resolve(true);
    await settle();
    return request.source;
  };
  const a = await scan();
  await f.session.refresh(true);
  assert.deepEqual(f.released, [a]);
  const b = await scan();
  assert.notEqual(a, b);
  f.replace();
  assert.equal(f.released[1], b);
  await f.session.refresh();
  const c = await scan();
  await f.session.stop();
  assert.deepEqual(f.released, [a, b, c]);
  assert.equal(new Set(f.released).size, 3);
});

test('guard rejection, action cancellation and overload immediately release the live renderer', async t => {
  const f = await isolatedSession(t);
  f.allow(false);
  f.send(1);
  await settle();
  assert.deepEqual(f.replies, [[9, 1, false, null]]);
  assert.equal(f.requests.length, 0);
  f.allow(true);
  for (let id = 2; id <= 10; ++id) f.send(id);
  await settle();
  assert.equal(f.requests.length, 8);
  assert.deepEqual(f.replies.at(-1), [9, 10, false, null]);
  f.requests.forEach(r => r.reject(Error('mock-private')));
  await settle();
  assert.equal(f.replies.length, 10);
  assert.ok(f.replies.every(([, , ok, data]) => !ok && data === null));
});

test('a replaced isolated world or remount cannot receive a prior request with the same id', async t => {
  const f = await isolatedSession(t);
  f.send(1);
  await settle();
  await f.session.refresh(true);
  f.send(1);
  await settle();
  f.replace();
  await f.session.refresh();
  f.send(1);
  await settle();
  assert.deepEqual(f.requests.map(r => r.active()), [false, false, true]);
  f.requests.forEach((r, i) => r.resolve(i));
  await settle();
  assert.deepEqual(f.replies, [[10, 1, true, 2]]);
});

test('remount is current-window only and cannot interrupt a busy request or receive arbitrary code', async t => {
  const f = await isolatedSession(t);
  f.send(1, 'remount');
  await settle();
  f.send(2, 'remount', { confirm: true, code: 'not accepted' });
  await settle();
  f.send(3, 'account');
  await settle();
  f.send(4, 'remount', { confirm: true });
  await settle();
  assert.equal(f.requests[0].active(), true);
  assert.deepEqual(f.replies.map(r => r.slice(1, 3)), [[1, false], [2, false], [4, false]]);
  f.requests[0].resolve(true);
  await settle();
  f.send(5, 'remount', { confirm: true });
  await settle();
  assert.deepEqual(f.replies.at(-1), [9, 5, true, true]);
  assert.equal(f.requests[0].active(), false);
  assert.equal(f.requests.length, 1);
});

test('read-only slices and covers do not starve panel remount, even at the request cap', async t => {
  const f = await isolatedSession(t);
  for (let n=1; n<=8; n++) f.send(n,n%2 ? 'slice' : 'library',n%2 ? {} : {op:'thumb'});
  await settle();
  f.send(9,'remount',{confirm:true});
  await settle();
  assert.deepEqual(f.replies,[[9,9,true,true]]);
  assert.ok(f.requests.every(r=>!r.active()));
  f.requests.forEach(r=>r.resolve('expired'));
  await settle();
  assert.equal(f.replies.length,1);
});
test('writes, logins, file transfers and pickers still block remount', async t => {
  const f=await isolatedSession(t);
  for(const [action,payload] of [['library',{op:'files'}],['library',{op:'select'}],['patch',{}],
    ['price',{}],['transfer',{op:'export'}],['choose',{}],['account',{op:'list'}]]) {
    f.send(1,action,payload);
    await settle();
    f.send(2,'remount',{confirm:true});
    await settle();
    assert.deepEqual(f.replies.at(-1),[9,2,false,null]);
    f.requests.at(-1).resolve(true);
    await settle();
  }
});
