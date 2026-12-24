import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { runInNewContext } from 'node:vm';
import { createAgent, describeAgent, launchAgent, stableNode, agentProblem } from '../src/agent.mjs';
import { APPS, BUNDLE_ID, LABEL } from '../src/constants.mjs';
import { createDesktop, QUIT_SCRIPT } from '../src/desktop.mjs';
import { createSupervisor } from '../src/daemon.mjs';
import { createColdStart } from '../src/cold-start.mjs';
import { workspace, candidate } from './fixtures.mjs';

function fixture(t) {
  const home = workspace(t), root = join(home, '系统 & 设备'), node = join(home, 'node');
  const file = join(home, 'Library', 'LaunchAgents', LABEL + '.plist');
  const log = join(home, 'Library', 'Logs', 'codex-zh.log');
  const domain = 'gui/' + process.getuid(), target = domain + '/' + LABEL;
  mkdirSync(join(root, 'dict'), { recursive: true });
  writeFileSync(node, 'fixture');
  const calls = [];
  const state = { loaded: false, auto: false, foreground: false, ready: true, pid: '808' };
  const run = args => {
    calls.push(args);
    if (args[0] === 'print') {
      assert.deepEqual(args, ['print', target]);
      if (!state.loaded) return { status: 113 };
      const fields = ['path = ' + (state.origin || file), 'program = ' + node,
        'arguments = {', node, join(root, 'cli.mjs'), 'start', state.auto ? '--auto' : '', '}',
        'pid = ' + state.pid, 'environment = { mock-private }'];
      return { status: 0, stdout: fields.join('\n\t') };
    }
    if (args[0] === 'bootstrap') {
      assert.deepEqual(args, ['bootstrap', domain, file]);
      if (state.failLoad) return { status: 5 };
      state.loaded = true;
      state.auto = readFileSync(file, 'utf8').includes('<string>--auto</string>');
      return { status: 0 };
    }
    assert.deepEqual(args, ['bootout', target]);
    if (state.failStop) return { status: 5 };
    state.loaded = false;
    return { status: 0 };
  };
  const running = async ({ expectedPid }) => {
    if (!expectedPid) return state.foreground;
    assert.equal(expectedPid, '808');
    return state.ready;
  };
  const agent = createAgent({ home, root, node, run, running, attempts: 2, sleep: async () => {} });
  return { agent, state, calls, home, root, node, file, log, run, running };
}

test('installed Node is independent of shell Node for management, never used to bootstrap an unrelated runtime', async t => {
  const f = fixture(t);
  await f.agent.install(true);
  const observed = [];
  const other = createAgent({ ...f, node: join(f.home,'conda','node'), running: async opts => {
    observed.push(opts.node);
    return f.running(opts);
  } });
  assert.equal((await other.status()).ready, true);
  assert.deepEqual(observed,[f.node]);
  assert.equal(await other.listener({expectedPid:808}),true);
  assert.equal(observed.at(-1),f.node);
  await assert.rejects(other.listener({expectedPid:123}), /media/);
  f.state.loaded = false;
  await assert.rejects(other.install(true), /agent:node/);
  f.state.loaded = true;
  await other.uninstall();
  assert.equal(existsSync(f.file), false);
});

test('launchctl argument checks reject misplaced, reordered, duplicated and extra arguments', async t => {
  const f = fixture(t);
  await f.agent.install(true);
  const job = edit => createAgent({ ...f, run(args) {
    const r = f.run(args);
    if (r.stdout) r.stdout = edit(r.stdout);
    return r;
  } });
  for (const edit of [
    s => s.replace('\tstart\n','\tother\n') + '\nenvironment = {\nstart\n}',
    s => s.replace('\t--auto\n','\t--other\n') + '\n--auto',
    s => s.replace('start\n\t--auto','--auto\n\tstart'),
    s => s.replace('\tstart\n','\tstart\n\textra\n'),
    s => s + '\narguments = {\nstart\n}',
    s => s.replace('arguments = {','environment = {'),
    s => s.replace('arguments = {','environment = {\narguments = {').replace('pid =','}\npid =')
  ]) await assert.rejects(job(edit).status(), /agent:foreign/);
  assert.equal((await job(s=>s + '\n--auto\nstart').status()).ready,true);
});

test('old Cellar runtime produces actionable status without accepting the listener', async t => {
  const f = fixture(t);
  await f.agent.install(true);
  const service = createAgent({...f, running: async () => {throw Error('media:node');}});
  const state = await service.status();
  assert.equal(state.ready,false);
  assert.equal(state.nodeMismatch,true);
  assert.match(describeAgent(state),/Node.*重启.*后台/);
  await assert.rejects(createAgent({...f, running: async () => { throw Error('media:cwd'); }}).status(),/media:cwd/);
});

test('agent uses the current runtime through a matching stable path and a private Aqua job', t => {
  const { root, log, node, home } = fixture(t);
  const other = join(home, 'unrelated'), link = join(home, 'stable');
  writeFileSync(other, 'other');
  symlinkSync(node, link);
  assert.equal(stableNode(node, [other, link]), link);
  assert.equal(stableNode(node, [other]), node);
  const xml = launchAgent({ auto: true, node, log, root });
  assert.match(xml, /系统 &amp; 设备/);
  assert.doesNotMatch(xml, /osascript|ChatGPT\.app|Codex\.app|remote-debugging|\.command|9222|9223|auth\.json/);
  if (process.platform === 'darwin') {
    const p = JSON.parse(execFileSync('/usr/bin/plutil', ['-convert', 'json', '-o', '-', '-'],
      { cwd: home, input: xml, encoding: 'utf8' }));
    assert.deepEqual(p.ProgramArguments, [node, join(root, 'cli.mjs'), 'start', '--auto']);
    assert.equal(p.WorkingDirectory, root);
    assert.equal(p.Label, LABEL);
    assert.equal(p.RunAtLoad, true);
    assert.equal(p.KeepAlive, true);
    assert.equal(p.LimitLoadToSessionType, 'Aqua');
    assert.equal(p.Umask, 0o077);
    assert.equal(p.StandardErrorPath, log);
  }
});

test('install, status and uninstall are user-scoped, idempotent and verify the listener PID', async t => {
  for (const auto of [true, false]) {
    const { agent, file, state, calls, root } = fixture(t);
    assert.match(describeAgent(await agent.status()), /未安装/);
    await agent.install(auto);
    const status = await agent.install(auto);
    assert.equal(status.auto, auto);
    assert.equal(status.ready, true);
    assert.equal(statSync(file).mode & 0o777, 0o600);
    assert.match(describeAgent(status), /808.*9225/);
    assert.doesNotMatch(describeAgent(status), /mock-private|临时|\.plist/);
    assert.equal(calls.filter(([op]) => op === 'bootstrap').length, 1);
    await assert.rejects(agent.install(!auto), /agent:mode/);
    state.ready = false;
    await assert.rejects(agent.install(auto), /agent:pending/);
    assert.equal((await agent.status()).ready, false);
    state.failStop = true;
    await assert.rejects(agent.uninstall(), /agent:bootout/);
    assert.ok(existsSync(file));
    state.failStop = false;
    await agent.uninstall();
    await agent.uninstall();
    assert.equal(state.loaded, false);
    assert.equal(existsSync(file), false);
    assert.ok(existsSync(join(root, 'dict')));
  }
});

test('foreign files, paths, symbolic links, an active account operation and occupied ports stay untouched', async t => {
  for (const variant of ['foreign', 'symlink', 'foreground', 'wrong-service', 'lock', 'load-failure']) {
    const { agent, file, state, calls, root, node } = fixture(t);
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    if (variant === 'foreign') writeFileSync(file, 'unrelated');
    if (variant === 'symlink') symlinkSync(node, file);
    if (variant === 'foreground') state.foreground = true;
    if (variant === 'load-failure') state.failLoad = true;
    if (variant === 'wrong-service' || variant === 'lock') {
      await agent.install(true);
      if (variant === 'wrong-service') state.origin = 'unrelated';
      else writeFileSync(join(root, 'dict', '.accounts.lock'), 'fixture');
      await assert.rejects(agent.uninstall(), /agent:foreign|agent:busy/);
      assert.ok(existsSync(file));
    } else {
      await assert.rejects(agent.install(true), /agent:unsafe|agent:foreign|agent:foreground|agent:bootstrap/);
      if (['foreign', 'symlink'].includes(variant)) {
        await assert.rejects(agent.uninstall(), /agent:unsafe|agent:foreign/);
        assert.ok(existsSync(file));
      } else assert.equal(existsSync(file), false);
    }
    assert.equal(calls.some(([op]) => op === 'bootout'), false);
  }
  assert.doesNotMatch(agentProblem(Error('mock-private')), /mock-private/);
});

// Every process lookup, launch and quit in the following tests is simulated.
const path = [...APPS][0];
const app = pid => ({ pid, path });
function simulated(t) {
  workspace(t);
  let now = 100000;
  const sleep = async ms => { now += ms; state.onWait?.(ms); };
  const state = { app: app('11'), listening: '11', active: true, locked: false };
  const events = [];
  const desktop = {
    async current() { return state.app; },
    async readiness() {
      assert.equal(state.locked && !state.initiallyLocked, false);
      state.samples = (state.samples ?? 0) + 1;
      return state.probe ? state.probe(state.samples) : 'ready';
    },
    async quit(found, startup) {
      events.push('quit ' + found.pid);
      assert.ok(startup.since >= 100000);
      assert.ok(startup.ready);
      assert.ok(state.locked);
      if (state.refused) throw Error('refused');
      if (state.stop) state.active = false;
      state.app = null;
    },
    async launch(program) {
      assert.ok(state.locked);
      assert.equal(program, path);
      events.push('launch');
      state.app = app(state.nextPid ?? '33');
      return state.app;
    }
  };
  const acquire = () => {
    if (state.locked) throw Error('busy');
    state.locked = true;
    return () => { state.locked = false; };
  };
  const coldStart = createColdStart({ desktop, acquire, now: () => now, sleep });
  const tick = () => coldStart(state.listening, () => state.active);
  return { state, events, tick, coldStart, advance(ms) { now += ms; } };
}

test('a running client, lost 9224, or a first scan during startup cannot trigger a restart', async t => {
  for (const owner of ['11', null]) {
    const f = simulated(t);
    f.state.listening = owner;
    await f.tick();
    f.state.listening = null;
    await f.tick();
    f.advance(120000);
    await f.tick();
    assert.deepEqual(f.events, []);
  }
});

test('a new original-icon launch restarts normally once, with no repeated attempt or launch after a user exit', async t => {
  const f = simulated(t);
  await f.tick();
  f.state.listening = null;
  f.state.app = null;
  await f.tick();
  assert.deepEqual(f.events, []);
  f.state.app = app('22');
  await Promise.all([f.tick(), f.tick()]);
  assert.equal(f.state.locked, false);
  await f.tick();
  f.advance(90000);
  await f.tick();
  f.state.app = null;
  await f.tick();
  assert.deepEqual(f.events, ['quit 22', 'launch']);
});

test('refusal, lock contention, shutdown and a failed relaunched process never create a restart loop', async t => {
  for (const condition of ['locked', 'refused', 'stop', 'active', 'loop']) {
    const f = simulated(t);
    await f.tick();
    f.state.listening = null;
    f.state.app = app('22');
    f.state[condition] = condition !== 'active';
    if (condition === 'locked') f.state.initiallyLocked = true;
    await f.tick();
    if (condition === 'loop') f.state.app = app('44');
    await f.tick();
    if (condition !== 'locked') assert.equal(f.state.locked, false);
    assert.deepEqual(f.events, condition === 'loop' ? ['quit 22', 'launch'] :
      ['refused', 'stop'].includes(condition) ? ['quit 22'] : []);
  }
});

test('9224 alone cannot clear the cooldown and a skipped PID is never taken over later', async t => {
  const f = simulated(t);
  await f.tick();
  f.state.listening = null;
  f.state.app = app('22');
  await f.tick();
  f.state.listening = '33';
  await f.tick();
  f.state.listening = null;
  f.state.app = null;
  await f.tick();
  f.state.app = app('44');
  await f.tick();
  assert.deepEqual(f.events, ['quit 22', 'launch']);
  f.advance(61000);
  await f.tick();
  assert.deepEqual(f.events, ['quit 22', 'launch']);
  f.state.app = app('55');
  await f.tick();
  assert.deepEqual(f.events, ['quit 22', 'launch', 'quit 55', 'launch']);
});

test('a mounted launch can be followed by two rapid Dock reopens, with or without an empty poll in between', async t => {
  const f = simulated(t);
  const supervisor = createSupervisor({}, {
    coldStart: f.coldStart,
    owner: async () => f.state.listening, list: async () => [candidate()],
    connect: () => ({ connect: async () => {}, isOpen: () => true }),
    session: client => ({ client, installed: false, async start() { this.installed=true; },
      async refresh() {}, async stop() {} })
  });
  t.after(() => supervisor.close());
  await supervisor.tick();
  for (const [n, pid, nextPid] of [[1,'22','33'],[2,'44','55'],[3,'66','77']]) {
    f.state.listening=null;
    if (n===2) {
      f.state.app=null;
      await supervisor.tick();
    }
    f.advance(3000);
    f.state.app=app(pid);
    f.state.nextPid=nextPid;
    await supervisor.tick();
    assert.equal(f.events.length,2*n,'launch '+n);
    assert.equal(f.state.app.pid,nextPid);
    f.advance(8200);
    f.state.listening=nextPid;
    await supervisor.tick();
    assert.equal(supervisor.count(),1);
    f.advance(10000);
    f.state.listening=null;
    await supervisor.tick();
    assert.equal(f.events.length,2*n,'never relaunch the same process after port loss');
  }
  assert.deepEqual(f.events,['quit 22','launch','quit 44','launch','quit 66','launch']);
});

test('failed mounts or unrelated mounted processes cannot release the previous restart guard',async t=>{
  for (const mode of ['unmounted','other']) {
    const f=simulated(t);
    const supervisor=createSupervisor({},{
      coldStart:f.coldStart,owner:async()=>f.state.listening,list:async()=>[candidate()],
      connect:()=>({connect:async()=>{},isOpen:()=>true}),
      session:client=>({client,installed:mode==='other',async start(){},async refresh(){},async stop(){}})
    });
    t.after(()=>supervisor.close());
    await supervisor.tick();
    f.state.listening=null;f.state.app=app('22');
    await supervisor.tick();
    f.state.listening=mode==='other'?'89':'33';
    await supervisor.tick();
    f.state.listening=null;f.state.app=app('44');
    await supervisor.tick();
    assert.deepEqual(f.events,['quit 22','launch']);
  }
});

test('no quit before local startup stabilizes, including the observed early frame / pending connection race', async t => {
  const f = simulated(t);
  await f.tick();
  f.state.listening = null;
  f.state.app = app('22');
  f.state.probe = n => n < 9 ? null : 'stable';
  f.state.onWait = () => {
    assert.equal(f.state.locked, false);
    assert.deepEqual(f.events, []);
  };
  await f.tick();
  assert.ok(f.state.samples >= 11);
  assert.deepEqual(f.events, ['quit 22','launch']);
});

test('abort pending takeover on timeout, missing proof, shutdown, changed PID or unstable window', async t => {
  for (const mode of ['pending', 'bad', 'stop', 'exit', 'replacement', 'unstable', 'expired']) {
    const f = simulated(t);
    await f.tick();
    f.state.listening = null;
    f.state.app = app('22');
    f.state.probe = n => {
      if (mode === 'bad') throw Error('mock-private');
      if (mode === 'pending') return null;
      return mode === 'unstable' ? String(n) : 'same';
    };
    f.state.onWait = () => {
      if (mode === 'stop') f.state.active = false;
      if (mode === 'exit') f.state.app = null;
      if (mode === 'replacement') f.state.app = app('45');
      if (mode === 'expired') f.advance(13000);
    };
    const outcome = await f.tick();
    assert.doesNotMatch(String(outcome), /mock-private/);
    assert.deepEqual(f.events, [], mode);
    assert.equal(f.state.locked, false);
    if (f.state.app?.pid === '22') {
      f.state.active = true;
      f.state.probe = null;
      f.state.onWait = null;
      f.advance(65000);
      await f.tick();
      assert.deepEqual(f.events, [], 'no repeat on the same PID');
    }
  }
});

test('the stable sample uses the remaining interval when probes take time', async t => {
  const f = simulated(t);
  await f.tick();
  f.state.listening = null;
  f.state.app = app('22');
  const waits = [];
  f.state.onWait = ms => waits.push(ms);
  f.state.probe = n => {
    if (n > 1) f.advance(150);
    return 'same';
  };
  await f.tick();
  assert.deepEqual(waits, [500,350]);
  assert.deepEqual(f.events, ['quit 22','launch']);
});

test('supervisor does not attempt a cold start on an unverified port or while switching accounts', async t => {
  const f = simulated(t);
  let busy = false, conflict = false;
  const supervisor = createSupervisor({ isSwitching: () => busy }, {
    owner: async () => { if (conflict) throw Error('unsafe'); return f.state.listening; },
    list: async () => [], coldStart: f.coldStart
  });
  await supervisor.tick();
  f.state.listening = null;
  f.state.app = app('22');
  conflict = true;
  await supervisor.tick();
  conflict = false;
  busy = true;
  await supervisor.tick();
  await supervisor.close();
  assert.deepEqual(f.events, []);
});

test('AppKit startup guard rejects pre-existing and stale processes immediately before terminate', t => {
  workspace(t);
  let calls = 0, born = 101;
  const current = { processIdentifier: 11, executableURL: { path }, get launchDate() { return { timeIntervalSince1970: born }; },
    get terminate() { calls++; return 1; } };
  const $ = value => value;
  $.NSRunningApplication = { runningApplicationsWithBundleIdentifier: id => {
    assert.equal(id, BUNDLE_ID);
    return { count: 1, objectAtIndex: () => current };
  } };
  const run = runInNewContext(QUIT_SCRIPT + '\nrun', { $, ObjC: { import() {}, unwrap: v => v }, Date: { now: () => 110000 } });
  for (born of [10, 98, 100, 112, NaN]) assert.equal(run(['11', path, '100000']), 'refused');
  assert.equal(calls, 0);
  born = 101;
  assert.equal(run(['11', path, '100000']), 'requested');
  assert.equal(calls, 1);
});

test('auto mode checks same-user plain launch, signature, current PID and port immediately before quit', async t => {
  workspace(t);
  for (const variant of ['plain', 'psn', 'old', 'debug', 'arg', 'user', 'conflict', 'signature', 'cancelled', 'changed', 'disconnected', 'replaced', 'noProof']) {
    let live = true, requested = 0;
    const desktop = createDesktop({ sleep: async () => {}, attempts: 2,
      startupState: async () => variant === 'disconnected' ? null : variant === 'replaced' ? 'other' : 'stable',
      execute: async (bin, args) => {
      if (bin === '/bin/ps' && args.includes('-Aww')) return '1 /sbin/launchd\n' +
        (live ? (variant === 'changed' ? '42' : '11') + ' ' + path : '');
      if (bin === '/bin/ps') {
        assert.deepEqual(args, ['-ww', '-p', '11', '-o', 'uid=,etime=,args=']);
        const extra = { psn: ' -psn_0_12345', debug: ' --remote-debugging-port=9224', arg: ' --other' }[variant] || '';
        return (process.getuid() + Number(variant === 'user')) + (variant === 'old' ? ' 00:20 ' : ' 00:03 ') + path + extra;
      }
      if (bin === '/usr/bin/plutil') return BUNDLE_ID;
      if (bin === '/usr/bin/codesign') {
        assert.match(args[2], /2DC432GLL2.*com.openai.codex/);
        assert.equal(args[3], path);
        if (variant === 'signature') throw Error('unsigned');
        return '';
      }
      if (bin === '/usr/sbin/lsof') {
        if (variant === 'conflict') return 'p111';
        throw { code: 1, stdout: '', stderr: '' };
      }
      if (bin === '/usr/bin/osascript') {
        assert.deepEqual(args.slice(-3), ['11', path, '100000']);
        requested++;
        live = false;
        return 'requested';
      }
      throw Error('unexpected command');
    } });
    const request = desktop.quit(app('11'), { since: 100000, ready: variant === 'noProof' ? null : 'stable',
      active: () => variant !== 'cancelled' });
    if (['plain', 'psn'].includes(variant)) await request;
    else await assert.rejects(request);
    assert.equal(requested, Number(['plain', 'psn'].includes(variant)));
  }
});

test('native JXA handles NSDate for the launch window using only a fake application', {
  skip: process.platform !== 'darwin'
}, t => {
  const home = workspace(t);
  const mock = QUIT_SCRIPT.replace('ObjC.import("AppKit");', 'ObjC.import("Foundation");')
    .replace(/  const apps = .+;/, `  const apps = { count: 1, objectAtIndex() {
      return { processIdentifier: 11, executableURL: { path: $(args[1]) },
        launchDate: $.NSDate.dateWithTimeIntervalSince1970(Number(args[3])), terminate: 1 };
    } };`);
  assert.doesNotMatch(mock, /AppKit|NSRunningApplication|runningApplicationsWithBundleIdentifier/);
  const invoke = age => {
    const now = Date.now();
    return execFileSync('/usr/bin/osascript', ['-l', 'JavaScript', '-e', mock, '11', '/mock',
      String(now - 60000), String((now - age) / 1000)],
    { cwd: home, env: { HOME: home, TMPDIR: home, PATH: '/usr/bin:/bin' }, encoding: 'utf8', timeout: 5000 }).trim();
  };
  assert.equal(invoke(3000), 'requested');
  assert.equal(invoke(20000), 'refused');
});

test('startup diagnostics distinguish rejection, conflict and a missing app without leaking exceptions', async t => {
  workspace(t);
  for (const [code, pattern] of [['busy', /账号/], ['app', /签名/], ['quit', /超时/],
    ['launch', /重新打开/], ['cdpBusy', /9224/], ['changed', /条件/]]) {
    let time = 100000;
    const desktop = { current: async () => app('31'), readiness: async () => 'ready',
      async quit() { throw Object.assign(Error('private info'), { code }); } };
    const probe = createColdStart({ desktop, acquire: () => () => {}, now: () => time, sleep: async ms => { time += ms; } });
    await probe('11', () => true);
    const status = await probe(null, () => true);
    assert.match(status, pattern);
    assert.doesNotMatch(status, /private info/);
  }
});
