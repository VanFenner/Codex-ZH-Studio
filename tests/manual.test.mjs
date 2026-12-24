import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { existingStudio, launchStudio, inspectMounts } from '../src/manual.mjs';
import { candidate, workspace } from './fixtures.mjs';

const path = '/Applications/ChatGPT.app/Contents/MacOS/ChatGPT';
const app = { path, pid: '741' };
function fixture(t) {
  workspace(t);
  const state = { app: null, pid: null, existing: false, launches: 0, started: 0, stopped: 0, logs: [] };
  const opts = {
    desktop: {
      async current() { return state.app; },
      async preferred() { return path; },
      async launch(program) {
        assert.equal(program, path);
        state.launches++;
        state.app = app;
        state.pid = app.pid;
      }
    },
    async owner() { return state.pid; },
    async running() { return state.existing; },
    async start() {
      state.started++;
      return { async stop() { state.stopped++; } };
    },
    async sleep() {}, attempts: 2, async targets() { return [candidate()]; },
    connect() {
      return {
        async connect() {}, close() {},
        async send(method, params) {
          if (method === 'DOM.getDocument') return { root: { nodeId: 1 } };
          if (method === 'DOM.querySelectorAll') return { nodeIds: params.selector === '[data-czs-style]' ? [3, 4] : [2] };
          throw Error('unexpected operation');
        }
      };
    },
    print(line) { state.logs.push(line); }
  };
  return { opts, state };
}

test('manual launcher refuses a running app immediately, without a quit, delayed launch or service change', async t => {
  const { opts, state } = fixture(t);
  state.app = app;
  opts.sleep = () => assert.fail('no waiting for a running app');
  opts.owner = async () => null;
  assert.equal(await launchStudio(opts), false);
  assert.equal(state.launches, 0);
  assert.equal(state.started, 0);
  assert.equal(state.stopped, 0);
  assert.equal(state.app, app);
});

test('manual launcher starts once, reuses an existing service and checks candidate ownership', async t => {
  for (const reuse of [true, false]) {
    const { opts, state } = fixture(t);
    state.existing = reuse;
    assert.equal(await launchStudio(opts), true);
    assert.equal(state.started, reuse ? 0 : 1);
    assert.equal(state.stopped, 0);
    assert.equal(state.launches, 1);
  }
  const { opts, state } = fixture(t);
  opts.targets = async () => [];
  assert.equal(await launchStudio(opts), false);
  assert.equal(state.launches, 1);
  assert.match(state.logs.at(-1), /尚未核实/);
});

test('a live verified desktop connects without ever launching or quitting the application', async t => {
  for (const reuse of [false, true]) {
    const { state, opts } = fixture(t);
    state.existing = reuse;
    state.app = app;
    state.pid = app.pid;
    opts.desktop.preferred = () => assert.fail('no executable selection');
    opts.desktop.launch = () => assert.fail('no launch');
    assert.equal(await launchStudio(opts), true);
    assert.equal(state.started, reuse ? 0 : 1);
    assert.equal(state.stopped, 0);
    assert.equal(state.app, app);
  }
});

test('an owner that changes during reconnect cannot cause a new launch', async t => {
  const { state, opts } = fixture(t);
  state.app = app;
  let checks = 0;
  opts.owner = async () => ++checks === 1 ? app.pid : '888';
  await assert.rejects(launchStudio(opts), /changed/);
  assert.equal(state.started, 1);
  assert.equal(state.stopped, 1);
  assert.equal(state.launches, 0);
});

test('mount diagnostics only count unique Studio markers on a verified main surface', async t => {
  workspace(t);
  const page = candidate();
  const operations = [], closed = [];
  const shell = '#root main[data-app-shell-main-surface]';
  const marker = '#codex-zh-studio[data-czs-owned]';
  const styles = '[data-czs-style]';
  const mock = (counts, pid = '101') => ({
    owner: async () => pid,
    targets: async () => [page, { ...candidate('login'), url: 'app://-/index.html#login' }],
    connect: url => ({
      async connect() { operations.push(url); },
      async send(method, params) {
        operations.push([method, params]);
        if (method === 'DOM.getDocument') return { root: { nodeId: 5 } };
        if (method !== 'DOM.querySelectorAll' || !Object.hasOwn(counts, params.selector)) throw Error('unavailable');
        return { nodeIds: Array(counts[params.selector]).fill(9) };
      },
      close() { closed.push(url); }
    })
  });
  const good = { [shell]: 1, [marker]: 1, [styles]: 2 };
  await assert.rejects(inspectMounts('101', mock(good, '102')), /changed/);
  assert.equal(operations.length, 0);
  assert.deepEqual(await inspectMounts('101', mock(good)), { candidates: 1, mounted: 1, unavailable: 0 });
  assert.deepEqual(operations, [page.webSocketDebuggerUrl,
    ['DOM.getDocument', { depth: 0, pierce: false }],
    ...[shell, marker, styles].map(selector => ['DOM.querySelectorAll', { nodeId: 5, selector }])]);
  assert.deepEqual(await inspectMounts('101', mock({ ...good, [shell]: 2 })),
    { candidates: 1, mounted: 1, unavailable: 0 });
  for (const patch of [{ [marker]: 0 }, { [marker]: 2 }, { [shell]: 0 }, { [styles]: 1 }]) {
    assert.deepEqual(await inspectMounts('101', mock({ ...good, ...patch })), { candidates: 1, mounted: 0, unavailable: 0 });
  }
  assert.deepEqual(await inspectMounts('101', mock({})), { candidates: 1, mounted: 0, unavailable: 1 });
  assert.deepEqual(closed, Array(7).fill(page.webSocketDebuggerUrl));
});

test('a candidate alone never reports a mounted panel for a new or reused service', async t => {
  for (const reuse of [true, false]) {
    const { opts, state } = fixture(t);
    state.app = app;
    state.pid = app.pid;
    state.existing = reuse;
    let mounted = 0;
    opts.start = async () => ({ count: () => mounted, async stop() {} });
    const connect = opts.connect;
    opts.connect = () => mounted ? connect() : { async connect() { throw Error('not ready'); }, close() {} };
    assert.equal(await launchStudio(opts), false);
    assert.match(state.logs.at(-1), /尚未核实/);
    mounted = 1;
    assert.equal(await launchStudio(opts), true);
    assert.match(state.logs.at(-1), /已挂载/);
    assert.equal(state.launches, 0);
  }
});

test('a port conflict or a concurrent start blocks opening and never stops a pre-existing service', async t => {
  const one = fixture(t);
  one.state.pid = '1001';
  await assert.rejects(launchStudio(one.opts), /cdp/);
  assert.equal(one.state.started, 0);
  assert.equal(one.state.launches, 0);
  for (const reuse of [true, false]) {
    const { opts, state } = fixture(t);
    state.existing = reuse;
    let n = 0;
    opts.desktop.current = async () => ++n === 1 ? null : app;
    await assert.rejects(launchStudio(opts), /changed/);
    assert.equal(state.stopped, reuse ? 0 : 1);
    assert.equal(state.launches, 0);
  }
});

test('9225 reuse requires matching user, executable, working directory and a single loopback listener', async t => {
  const dir = workspace(t), node = join(dir, 'node');
  writeFileSync(node, 'mock');
  const good = 'p77\ncnode\nu501\nf16\nn127.0.0.1:9225';
  const probe = (list, cwd = dir, exe = node) => existingStudio({ uid: 501, root: dir, node,
    run: async (file, args) => file === '/bin/ps' ? exe : args.includes('cwd') ? 'p77\nfcwd\nn' + cwd : list });
  assert.equal(await probe(good), true);
  for (const lines of [good.replace('u501', 'u502'), good.replace('127.0.0.1', '*'),
    good.replace('cnode', 'cother'), good + '\np78\nn127.0.0.1:9225']) {
    await assert.rejects(probe(lines), /media/);
  }
  await assert.rejects(probe(good, node), /media/);
  await assert.rejects(probe(good, dir, dir), /media/);
  assert.equal(await existingStudio({ run: async () => { throw { code: 1, stderr: '', stdout: '' }; } }), false);
});

test('C locales and byte-escaped UTF-8 cwd keep strict, path-free 9225 ownership checks', async t => {
  const dir = workspace(t), root = join(dir, '系统与设备 Studio'), node = join(dir, 'node');
  mkdirSync(root);
  writeFileSync(node, 'mock');
  const escaped = [...Buffer.from(root)].map(c => c < 128 ? String.fromCharCode(c) : '\\x' + c.toString(16)).join('');
  const probe = (cwd, binary = node) => {
    const calls = [];
    const result = existingStudio({ root, node, uid: 501, env: { LANG: 'C', LC_ALL: 'C', LC_CTYPE: 'C' },
      run: async (file, args, env) => {
        if (file === '/bin/ps') return binary;
        calls.push(env);
        return args.includes('cwd') ? 'p77\nfcwd\nn' + cwd : 'p77\ncnode\nu501\nf16\nn127.0.0.1:9225';
      } });
    return { calls, result };
  };
  for (const cwd of [escaped, root]) {
    const { result, calls } = probe(cwd);
    assert.equal(await result, true);
    assert.equal(calls.length, 2);
    for (const env of calls) {
      assert.match(env.LC_CTYPE, /UTF-8/i);
      assert.match(env.LC_ALL || env.LC_CTYPE, /UTF-8/i);
    }
  }
  // A literal directory containing backslashes must never inherit ownership.
  mkdirSync(escaped);
  const { launchProblem } = await import('../cli.mjs');
  for (const cwd of [escaped, dir, root + ' ', root + '\\xff', root + '\nn' + root]) {
    await assert.rejects(probe(cwd).result, error => {
      assert.match(error.message, /^media:cwd$/);
      assert.match(launchProblem(error), /9225.*目录/);
      assert.ok(!launchProblem(error).includes(dir));
      return true;
    });
  }
  for (const binary of [dir, join(dir, 'previous-node')]) {
    await assert.rejects(probe(root, binary).result, error => {
      assert.match(error.message, /^media:node$/);
      assert.match(launchProblem(error), /9225.*Node/);
      assert.ok(!launchProblem(error).includes(dir));
      return true;
    });
  }
});

test('different shell runtime may reuse only an independently verified installed listener', async t => {
  workspace(t);
  const { reusableStudio } = await import('../src/manual.mjs');
  const mismatch = async () => { throw Error('media:node'); };
  const good = { loaded:true, ready:true, pid:'77' };
  assert.equal(await reusableStudio(mismatch,async()=>good),true);
  for (const state of [{}, {...good,ready:false}, {...good,nodeMismatch:true}, {...good,pid:null}]) {
    await assert.rejects(reusableStudio(mismatch,async()=>state), /media:node/);
  }
  await assert.rejects(reusableStudio(async()=>{throw Error('media:cwd');},async()=>assert.fail('unexpected fallback')), /media:cwd/);
});
