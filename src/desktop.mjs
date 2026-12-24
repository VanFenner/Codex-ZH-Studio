import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { APPS, BUNDLE_ID, CDP_PORT, HOST } from './constants.mjs';
import { fail } from './account-policy.mjs';
import { signatureRequirement } from './cdp.mjs';
import { DETECT_MS, STARTUP_MS, readStartup } from './startup-ready.mjs';

// NSRunningApplication.terminate requests normal termination. It never forces
// an exit, and the request is constrained to the previously verified PID.
export const QUIT_SCRIPT = [
  'ObjC.import("AppKit");',
  'function run(args) {',
  '  const apps = $.NSRunningApplication.runningApplicationsWithBundleIdentifier($(' + JSON.stringify(BUNDLE_ID) + '));',
  '  if (Number(apps.count) !== 1) return "refused";',
  '  const app = apps.objectAtIndex(0);',
  '  if (String(app.processIdentifier) !== args[0] || ObjC.unwrap(app.executableURL.path) !== args[1]) return "refused";',
  '  if (args.length > 2) {',
  '    const born = Number(app.launchDate.timeIntervalSince1970) * 1000;',
  '    const age = Date.now() - born;',
  '    if (!(born > Number(args[2]) && age >= 0 && age < ' + STARTUP_MS + ')) return "refused";',
  '  }',
  '  return Number(app.terminate) === 1 ? "requested" : "refused";',
  '}'
].join('\n');

const run = promisify(execFile);
const native = async (file, args) => (await run(file, args, {
  encoding: 'utf8', timeout: 10000, maxBuffer: 4 * 1024 * 1024
})).stdout.trim();
const bundle = path => path.slice(0, path.lastIndexOf('/Contents/MacOS/'));

export function createDesktop({ execute = native, sleep = delay, attempts = 50,
  startupState = readStartup, now = Date.now } = {}) {
  async function identifier(path) {
    if (!APPS.has(path)) fail('app');
    try { return await execute('/usr/bin/plutil',
      ['-extract', 'CFBundleIdentifier', 'raw', '-o', '-', bundle(path) + '/Contents/Info.plist']); }
    catch { fail('app'); }
  }
  async function verify(path) {
    if (!APPS.has(path)) fail('app');
    if (await identifier(path) !== BUNDLE_ID) fail('app');
    await checkSignature(path);
    return path;
  }
  async function current() {
    let raw;
    try { raw = await execute('/bin/ps', ['-Aww', '-o', 'pid=,comm=']); }
    catch { fail('app'); }
    if (!/^\s*\d+\s+\S/m.test(raw)) fail('app');
    const matches = [];
    for (const line of raw.split('\n')) {
      const m = line.trim().match(/^(\d+)\s+(.+)$/);
      if (!m) continue;
      if (APPS.has(m[2])) {
        const id = await identifier(m[2]);
        if (id === BUNDLE_ID) matches.push({ pid: m[1], path: m[2] });
        // The ordinary ChatGPT desktop client can occupy the other known
        // path. An unexpected or unreadable bundle still fails closed.
        else if (id !== 'com.openai.chat' || bundle(m[2]) !== '/Applications/ChatGPT.app') fail('app');
      }
      else if (/(?:^|\/)(?:ChatGPT|Codex)(?:\.app\/Contents\/MacOS\/(?:ChatGPT|Codex))?$/.test(m[2])) fail('app');
    }
    if (matches.length > 1) fail('app');
    if (!matches.length) return null;
    return matches[0];
  }
  async function preferred() {
    for (const path of APPS) {
      try { return await verify(path); } catch { /* try the alternate known bundle */ }
    }
    fail('app');
  }
  async function portReleased() {
    // A surviving helper can hold the old socket even after the main PID
    // exits. Only lsof's clean "no matches" result authorizes a new bind.
    try {
      await execute('/usr/sbin/lsof', ['-nP', '-iTCP:' + CDP_PORT, '-sTCP:LISTEN', '-Fp']);
      return false;
    } catch (error) {
      if (error.code === 1 && !error.stdout?.trim() && !error.stderr?.trim()) return true;
      fail('cdpBusy');
    }
  }
  // Only a freshly opened, ordinary same-user launch is eligible. Never
  // replay launch parameters, take over another debugger, or log argv.
  async function readiness(app, since, tracking = false) {
    if (!Number.isFinite(since) || !APPS.has(app.path) || !/^[1-9]\d*$/.test(app.pid)) fail('changed');
    const sampled = now();
    const raw = await execute('/bin/ps', ['-ww', '-p', app.pid, '-o', 'uid=,etime=,args=']);
    const m = raw.match(/^(\d+)\s+00:(\d\d)\s+(.+)$/);
    const maxAge = tracking ? STARTUP_MS : DETECT_MS;
    if (!m || Number(m[1]) !== process.getuid() || Number(m[2]) * 1000 >= maxAge) fail('changed');
    if (m[3] !== app.path && !(m[3].startsWith(app.path + ' ') &&
      /^-psn_\d+_\d+$/.test(m[3].slice(app.path.length + 1)))) fail('changed');
    // etime is rounded down to seconds. AppKit checks the precise launch
    // date again inside the final termination request.
    const checked = now();
    if (checked < sampled) fail('changed');
    const earliest = Math.max(since, checked - maxAge, sampled - (Number(m[2]) + 1) * 1000);
    return startupState({ pid: app.pid, earliest, now: checked, clock: now });
  }
  async function checkSignature(path) {
    if (!APPS.has(path)) fail('app');
    try { await execute('/usr/bin/codesign', ['--verify', '--strict', signatureRequirement(BUNDLE_ID), path]); }
    catch { fail('app'); }
  }
  async function quit(app, startup) {
    const found = await current();
    if (!found || found.pid !== app.pid || found.path !== app.path) fail('changed');
    await checkSignature(app.path);
    const args = ['-l', 'JavaScript', '-e', QUIT_SCRIPT, app.pid, app.path];
    if (startup) {
      if (!startup.ready || await readiness(app, startup.since, true) !== startup.ready) fail('changed');
      if (!await portReleased()) fail('cdpBusy');
      if (!startup.active()) fail('changed');
      args.push(String(startup.since));
    }
    let response;
    try { response = await execute('/usr/bin/osascript', args); }
    catch { fail('quit'); }
    if (response !== 'requested') fail('quit');
    let exited = false;
    for (let i = 0; i < attempts; i++) {
      await sleep(400);
      const running = await current();
      if (!running) {
        exited = true;
        if (await portReleased()) return;
      } else if (exited || running.pid !== app.pid || running.path !== app.path) fail('changed');
    }
    fail(exited ? 'cdpBusy' : 'quit');
  }
  async function launch(path, startup) {
    await verify(path);
    if (!await portReleased()) fail('cdpBusy');
    if (await current()) fail('changed');
    if (startup && !startup.active()) fail('cancelled');
    try {
      await execute('/usr/bin/open', ['-a', bundle(path), '--args',
        '--remote-debugging-address=' + HOST, '--remote-debugging-port=' + CDP_PORT]);
    } catch { fail('launch'); }
    for (let i = 0; i < attempts; i++) {
      await sleep(400);
      const running = await current();
      if (running?.path === path) return running;
      if (running) fail('changed');
    }
    fail('launch');
  }
  return { current, preferred, verify, readiness, quit, launch };
}
