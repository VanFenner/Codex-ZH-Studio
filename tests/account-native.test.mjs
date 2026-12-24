import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { Script } from 'node:vm';
import { workspace } from './fixtures.mjs';
import { mockLogin } from './account-fixtures.mjs';
import { createKeychain, JXA_BRIDGE, KEYCHAIN_SCRIPT } from '../src/keychain.mjs';
import { createDesktop, QUIT_SCRIPT } from '../src/desktop.mjs';
import { APPS, BUNDLE_ID, KEYCHAIN_SERVICE } from '../src/constants.mjs';
import { publicError, zeroBuffer } from '../src/account-policy.mjs';
const code = expected => error => error.code === expected;

test('native scripts compile, the Keychain service is fixed and only an explicit request can terminate gracefully', () => {
  new Script(KEYCHAIN_SCRIPT);
  new Script(QUIT_SCRIPT);
  assert.ok(KEYCHAIN_SCRIPT.includes(JSON.stringify(KEYCHAIN_SERVICE)));
  assert.match(KEYCHAIN_SCRIPT, /fileHandleWithStandardInput/);
  assert.match(KEYCHAIN_SCRIPT, /initWithFileDescriptorCloseOnDealloc\(3/);
  assert.doesNotMatch(KEYCHAIN_SCRIPT, /doShellScript|console\.|print\(|\.log\(|fileHandleWithStandardOutput/);
  assert.match(QUIT_SCRIPT, /app\.terminate/);
  assert.doesNotMatch(QUIT_SCRIPT, /forceTerminate|kill|doShellScript/);
});

test('mocked keychain transport carries no secret in argv and maps OSStatus to safe errors', async t => {
  workspace(t);
  const id = randomUUID(), seen = [];
  let status = 0;
  const vault = createKeychain(async (args, input) => {
    seen.push(args);
    assert.doesNotMatch(JSON.stringify(args), /MOCK-|alice|fixture\./);
    if (['add', 'update'].includes(args[0])) assert.ok(input.equals(mockLogin()));
    else assert.equal(input, undefined);
    return { status, bytes: !status && args[0] === 'get' ? mockLogin() : null };
  });
  await vault.probe(id);
  await vault.write(id, mockLogin(), false);
  await vault.write(id, mockLogin(), true);
  const bytes = await vault.get(id, true);
  assert.ok(bytes.equals(mockLogin()));
  zeroBuffer(bytes);
  await vault.remove(id);
  assert.deepEqual(seen, [['probe', id, '0'], ['add', id, '1'], ['update', id, '1'], ['get', id, '1'], ['remove', id, '1']]);
  status = -25300;
  assert.equal(await vault.get(id, true), null);
  for (status of [-25308, -25293, -128]) await assert.rejects(vault.probe(id, false), code('vaultLocked'));
  status = -25299;
  await assert.rejects(vault.write(id, mockLogin(), false), code('vault'));
  await assert.rejects(vault.get('invalid', true), code('invalid'));
  const bad = createKeychain(async () => { throw Error('MOCK-SECRET /private/file'); });
  await assert.rejects(bad.get(id, true), error => {
    assert.doesNotMatch(JSON.stringify(publicError(error)), /SECRET|private/);
    return error.code === 'vault';
  });
});

// No real Security operation is included in the JXA test entry point.
// Framework constants and Foundation buffers are real. Every verb is a mock.
const mockJXA = JXA_BRIDGE + '\n' + function run(args) {
  keychainBridge();
  ObjC.bindFunction('CFDictionaryGetValueIfPresent', ['bool', ['id', 'id', 'id *']]);
  const [op, id] = args;
  function check(q, n) {
    if (Number(q.count) !== n) throw Error('unexpected count ' + q.count + ' for ' + n);
    if (ObjC.unwrap(q.objectForKey($('class'))) !== 'genp') throw Error('unexpected class');
    if (ObjC.unwrap(q.objectForKey($('acct'))) !== id) throw Error('unexpected account');
    if (ObjC.unwrap(q.objectForKey($('svce'))) !== 'czs-fixture') throw Error('unexpected service');
  }
  function checkValue(attrs) {
    if (Number(attrs.objectForKey($('v_Data')).length) !== 6) throw Error('unexpected mock value');
  }
  const fake = {
    interaction(mode) { return mode === (op !== 'probe') ? 0 : -1; },
    lookup(q) {
      check(q, 5);
      if (op === 'probe' && q.objectForKey($('r_Data')).js) throw Error('unexpected data request');
      // Exercise a real Core Foundation out parameter with fake data. This
      // uses the same bridge type as SecItemCopyMatching, without calling it.
      const d = $.NSMutableDictionary.alloc.init;
      d.setObjectForKey($.NSFileHandle.fileHandleWithStandardInput.readDataToEndOfFile, $('fixture'));
      const result = Ref();
      if (!$.CFDictionaryGetValueIfPresent(d, $('fixture'), result)) throw Error('mock lookup');
      return { status: 0, value: result[0] };
    },
    add(q) { check(q, 4); checkValue(q); return 0; },
    update(q, v) { check(q, 3); checkValue(v); return 0; },
    remove(q) { check(q, 3); return 0; }
  };
  return String(vaultOperation(args, fake, 'czs-fixture'));
}.toString();

test('JXA with in-process fake Security operations verifies distinct CF keys and a binary return pipe',
  { skip: process.platform !== 'darwin' }, t => {
    const dir = workspace(t);
    assert.doesNotMatch(mockJXA, /\$\.Sec(?:Item|Keychain)/);
    const id = randomUUID(), input = Buffer.from([1, 0, 222, 173, 255, 0]);
    for (const op of ['add', 'update', 'probe', 'get', 'remove']) {
      const ret = spawnSync('/usr/bin/osascript', ['-l', 'JavaScript', '-e', mockJXA, op, id, op === 'probe' ? '0' : '1'], {
        cwd: dir, env: { HOME: dir, TMPDIR: dir, PATH: '/usr/bin:/bin' },
        input, stdio: ['pipe', 'pipe', 'pipe', 'pipe'], timeout: 5000
      });
      assert.equal(ret.status, 0, op + ' ' + ret.stderr.toString().slice(-200));
      assert.equal(ret.stdout.toString().trim(), '0');
      assert.equal(ret.output[3].equals(op === 'get' ? input : Buffer.alloc(0)), true);
    }
  });

test('desktop mock verifies PID, executable, bundle and explicit loopback relaunch flags', async t => {
  workspace(t);
  const path = [...APPS][0];
  const calls = [];
  let running = true;
  const desktop = createDesktop({ sleep: async () => {}, attempts: 2, execute: async (bin, args) => {
    calls.push([bin, args]);
    if (bin === '/usr/bin/codesign') return '';
    if (bin === '/bin/ps') return '1 /sbin/launchd\n' + (running ? '482 ' + path : '');
    if (bin === '/usr/bin/plutil') return BUNDLE_ID;
    if (bin === '/usr/sbin/lsof') throw { code: 1, stdout: '', stderr: '' };
    if (bin === '/usr/bin/osascript') { running = false; return 'requested'; }
    if (bin === '/usr/bin/open') { running = true; return ''; }
    throw Error('unexpected binary');
  } });
  const app = await desktop.current();
  assert.equal(app.pid, '482');
  await desktop.quit(app);
  assert.equal(await desktop.current(), null);
  await desktop.launch(path);
  assert.equal(running, true);
  const requested = calls.find(([bin]) => bin === '/usr/bin/osascript')[1];
  assert.deepEqual(requested.slice(-2), ['482', path]);
  assert.deepEqual(calls.find(([bin]) => bin === '/usr/bin/open')[1],
    ['-a', '/Applications/ChatGPT.app', '--args', '--remote-debugging-address=127.0.0.1', '--remote-debugging-port=9224']);
});

test('desktop mock stops on ambiguity, unverified bundle, changed PID or quit timeout', async t => {
  workspace(t);
  const path = [...APPS][0];
  const mock = (output, bundle = BUNDLE_ID) => createDesktop({ sleep: async () => {}, attempts: 2,
    execute: async file => file.endsWith('ps') ? output : file.endsWith('plutil') ? bundle : 'requested' });
  for (const raw of ['', '20 /tmp/Codex', '20 ' + path + '\n21 ' + path]) {
    await assert.rejects(mock(raw).current(), code('app'));
  }
  await assert.rejects(mock('20 ' + path, 'com.invalid').current(), code('app'));
  await assert.rejects(mock('20 ' + path).quit({ pid: '21', path }), code('changed'));
  await assert.rejects(mock('20 ' + path).quit({ pid: '20', path }), code('quit'));
});

test('ordinary ChatGPT may coexist with a verified Codex but never becomes the quit target', async t => {
  workspace(t);
  const [chat, codex] = APPS;
  let live = true;
  const quit = [];
  const desktop = createDesktop({ attempts: 2, sleep: async () => {}, execute: async (bin, args) => {
    if (bin.endsWith('/ps')) return '1 /sbin/launchd\n111 ' + chat + (live ? '\n222 ' + codex : '');
    if (bin.endsWith('/plutil')) return args.at(-1).includes('ChatGPT.app') ? 'com.openai.chat' : BUNDLE_ID;
    if (bin.endsWith('/codesign')) return '';
    if (bin.endsWith('/osascript')) { quit.push(args.slice(-2)); live = false; return 'requested'; }
    if (bin.endsWith('/lsof')) throw { code: 1, stdout: '', stderr: '' };
    throw Error('unexpected mock command');
  } });
  assert.deepEqual(await desktop.current(), { path: codex, pid: '222' });
  await assert.rejects(desktop.quit({ path: chat, pid: '111' }), code('changed'));
  await desktop.quit({ path: codex, pid: '222' });
  assert.deepEqual(quit, [['222', codex]]);
  assert.equal(await desktop.current(), null);
  assert.equal(await desktop.preferred(), codex);
});

test('quit waits out an inherited socket and launch rechecks 9224 without trusting a stale child', async t => {
  workspace(t);
  const path = [...APPS][0];
  for (const mode of ['released', 'stuck', 'occupied-again', 'denied', 'partial']) {
    let live = true, opens = 0, probes = 0;
    const desktop = createDesktop({ attempts: 3, sleep: async () => {}, execute: async (bin, args) => {
      if (bin.endsWith('/ps')) return '1 /sbin/launchd\n' + (live ? '20 ' + path : '');
      if (bin.endsWith('/codesign')) return '';
      if (bin.endsWith('/plutil')) return BUNDLE_ID;
      if (bin.endsWith('/osascript')) { live = false; return 'requested'; }
      if (bin.endsWith('/open')) { opens++; live = true; return ''; }
      if (bin.endsWith('/lsof')) {
        assert.ok(args.includes('-iTCP:9224') && args.includes('-sTCP:LISTEN'));
        probes++;
        if (mode === 'denied') throw { code: 1, stderr: 'mock denial' };
        if (mode === 'partial') throw { code: 1, stdout: 'p11' };
        if (mode === 'stuck' || probes === 1) return 'p22\nR1\ncSkyComputerUseService\nn127.0.0.1:9224';
        if (mode === 'occupied-again' && probes > 2) return 'p44\nn*:9224';
        throw { code: 1, stdout: '', stderr: '' };
      }
      throw Error('unexpected mock command');
    } });
    const app = await desktop.current();
    if (['stuck', 'denied', 'partial'].includes(mode)) {
      await assert.rejects(desktop.quit(app), code('cdpBusy'));
      assert.equal(opens, 0);
      continue;
    }
    await desktop.quit(app);
    assert.equal(probes, 2);
    if (mode === 'released') await desktop.launch(path);
    else await assert.rejects(desktop.launch(path), code('cdpBusy'));
    assert.equal(opens, Number(mode === 'released'));
    assert.equal(probes, 3);
  }
});

test('manual quit, launch and recovery fail closed when signature verification fails', async t => {
  workspace(t);
  const path = [...APPS][0];
  let running = true, checks = 0, actions = 0;
  const desktop = createDesktop({ attempts: 1, sleep: async () => {}, execute: async (bin,args) => {
    if (bin === '/bin/ps') return '1 /sbin/launchd' + (running ? '\n42 ' + path : '');
    if (bin.endsWith('/plutil')) return BUNDLE_ID;
    if (bin.endsWith('/codesign')) {
      assert.match(args[2], /2DC432GLL2.*com.openai.codex/);
      checks++;
      throw Error('mock invalid signature');
    }
    if (bin.endsWith('/lsof')) throw { code: 1, stdout: '', stderr: '' };
    actions++;
    throw Error('must not open or quit');
  } });
  await assert.rejects(desktop.quit({path,pid:'42'}),code('app'));
  running = false;
  await assert.rejects(desktop.launch(path),code('app'));
  await assert.rejects(desktop.verify(path),code('app'));
  assert.equal(actions,0);
  assert.equal(checks,3);
});
