import { spawnSync } from 'node:child_process';
import { lstatSync, mkdirSync, readFileSync, realpathSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, normalize } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { LABEL, LOG_PATH, ROOT } from './constants.mjs';
import { existingStudio } from './manual.mjs';

// Prefer a stable Homebrew symlink only if it names the actual Node runtime.
export function stableNode(node = process.execPath, choices = ['/opt/homebrew/bin/node', '/usr/local/bin/node']) {
  for (const candidate of choices) {
    try { if (realpathSync(candidate) === realpathSync(node)) return candidate; }
    catch { /* optional Homebrew prefix */ }
  }
  return node;
}

const xml = s => s.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
export function launchAgent({ root = ROOT, log = LOG_PATH, node = stableNode(), auto = false } = {}) {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${LABEL}</string>
  <key>WorkingDirectory</key><string>${xml(root)}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${xml(node)}</string>
    <string>${xml(join(root, 'cli.mjs'))}</string>
    <string>start</string>${auto ? '\n    <string>--auto</string>' : ''}
  </array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>LimitLoadToSessionType</key><string>Aqua</string>
  <key>ThrottleInterval</key><integer>30</integer>
  <key>Umask</key><integer>63</integer>
  <key>StandardOutPath</key><string>${xml(log)}</string>
  <key>StandardErrorPath</key><string>${xml(log)}</string>
</dict>
</plist>`;
}

const launchctl = args => spawnSync('/bin/launchctl', args, {
  encoding: 'utf8', timeout: 15000, maxBuffer: 1024 * 1024
});

function installedRuntime(text) {
  // Only the runtime field varies between installations. Decode what xml()
  // encodes, then require an exact round trip of the entire job definition.
  const value = text.match(/<key>ProgramArguments<\/key>\s*<array>\s*<string>([^<]+)<\/string>/)?.[1];
  const path = value?.replaceAll('&lt;', '<').replaceAll('&gt;', '>').replaceAll('&amp;', '&');
  if (!path || /[\x00-\x1f]/.test(path) || !isAbsolute(path) || normalize(path) !== path ||
      basename(path) !== 'node') throw Error('agent:foreign');
  return path;
}

function jobFields(text) {
  const lines = text.split('\n').map(line => line.trim()).filter(Boolean);
  // launchctl wraps the job in a domain block. Ignore fields in unrelated
  // blocks, including inherited environment and coalition information.
  const start = /^gui\/\d+\/.+ = \{$/.test(lines[0]) ? 1 : 0;
  const fields = new Map();
  let depth = 0, argv, reading = false;
  for (const line of lines.slice(start)) {
    if (line === '}') {
      if (!depth) break;
      depth--;
      if (!depth) reading = false;
    } else if (line.endsWith(' = {')) {
      if (reading) throw Error('agent:foreign');
      if (depth === 0 && line === 'arguments = {') {
        if (argv) throw Error('agent:foreign');
        argv = [];
        reading = true;
      }
      depth++;
    } else if (reading) argv.push(line);
    else if (!depth) {
      const match = line.match(/^(path|program|pid) = (.+)$/);
      if (match) {
        if (fields.has(match[1])) throw Error('agent:foreign');
        fields.set(match[1], match[2]);
      }
    }
  }
  if (!argv || depth) throw Error('agent:foreign');
  return { argv, fields };
}

export function createAgent({
  home = homedir(), root = ROOT, node = stableNode(), uid = process.getuid(),
  run = launchctl, running = existingStudio, sleep = delay, attempts = 40
} = {}) {
  const domain = 'gui/' + uid, target = domain + '/' + LABEL;
  const dir = join(home, 'Library', 'LaunchAgents');
  const file = join(dir, LABEL + '.plist');
  const log = join(home, 'Library', 'Logs', 'codex-zh.log');
  const config = (auto, runtime = node) => launchAgent({ root, log, node: runtime, auto }) + '\n';
  const stat = path => lstatSync(path, { throwIfNoEntry: false });
  function safe(path, directory = false) {
    const s = stat(path);
    if (!s) return false;
    if (s.uid !== uid || (s.mode & 0o022) ||
        !(directory ? s.isDirectory() : s.isFile() && s.nlink === 1)) throw Error('agent:unsafe');
    return true;
  }
  function inspect() {
    let auto, runtime;
    if (safe(dir, true) && safe(file)) {
      const text = readFileSync(file, 'utf8');
      runtime = installedRuntime(text);
      auto = text === config(true, runtime);
      if (!auto && text !== config(false, runtime)) throw Error('agent:foreign');
    }
    // Do not print or log launchctl output, which can contain environment data.
    const { status, stdout } = run(['print', target]);
    if (status === 113) return { auto, loaded: false, runtime };
    if (status !== 0) throw Error('agent:query');
    const { argv, fields } = jobFields(stdout);
    const expected = [runtime, join(root, 'cli.mjs'), 'start', ...(auto ? ['--auto'] : [])];
    if (auto === undefined || fields.get('path') !== file || fields.get('program') !== runtime ||
        argv.length !== expected.length || expected.some((arg, i) => argv[i] !== arg)) throw Error('agent:foreign');
    const pid = fields.get('pid');
    if (pid !== undefined && !/^[1-9]\d*$/.test(pid)) throw Error('agent:foreign');
    return { auto, loaded: true, pid, runtime };
  }
  async function status() {
    const { runtime, ...state } = inspect();
    try {
      const ready = !!state.pid && await running({ expectedPid: state.pid, root, node: runtime });
      return { ...state, ready };
    } catch (error) {
      if (error.message !== 'media:node') throw error;
      return { ...state, ready: false, nodeMismatch: true };
    }
  }
  async function install(auto = false) {
    const state = inspect();
    if (state.auto !== undefined && state.auto !== auto) throw Error('agent:mode');
    if (!state.loaded) {
      // Recognition for status/uninstall does not grant permission to execute
      // a different binary supplied by an existing plist.
      if (state.runtime && state.runtime !== node) {
        try { if (realpathSync(state.runtime) !== realpathSync(node)) throw Error(); }
        catch { throw Error('agent:node'); }
      }
      if (await running({ root, node })) throw Error('agent:foreground');
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      mkdirSync(dirname(log), { recursive: true, mode: 0o700 });
      safe(dir, true);
      safe(dirname(log), true);
      safe(log);
      if (state.auto === undefined) writeFileSync(file, config(auto), { mode: 0o600, flag: 'wx', flush: true });
      if (run(['bootstrap', domain, file]).status !== 0) {
        // Do not delete a configuration taken over by another installer.
        if (state.auto === undefined && !inspect().loaded && readFileSync(file, 'utf8') === config(auto)) unlinkSync(file);
        throw Error('agent:bootstrap');
      }
    }
    for (let n = 0; n < attempts; ++n) {
      const check = await status();
      if (check.nodeMismatch) throw Error('media:node');
      if (check.ready && check.auto === auto) return check;
      await sleep(250);
    }
    throw Error('agent:pending');
  }
  async function uninstall() {
    const state = inspect();
    if (state.auto === undefined) return;
    if (stat(join(root, 'dict', '.accounts.lock'))) throw Error('agent:busy');
    if (state.loaded && run(['bootout', target]).status !== 0) throw Error('agent:bootout');
    for (let n = 0; n < attempts; ++n) {
      const check = inspect();
      if (check.auto !== state.auto || check.runtime !== state.runtime) throw Error('agent:foreign');
      if (!check.loaded) { unlinkSync(file); return; }
      await sleep(250);
    }
    throw Error('agent:bootout');
  }
  async function listener({ expectedPid } = {}) {
    const state = inspect();
    if (state.loaded && (!state.pid || (expectedPid && String(expectedPid) !== state.pid))) throw Error('media');
    return running({ expectedPid: state.pid ?? expectedPid, root, node: state.loaded ? state.runtime : node });
  }
  return { status, listener, install, uninstall };
}

export function describeAgent({ auto, loaded, pid, ready, nodeMismatch }) {
  if (auto === undefined) return LABEL + ' · 未安装';
  const mode = auto ? '原版入口自动接管' : '仅等待连接';
  const state = nodeMismatch ? 'Node 路径不同或已升级，请核对并仅重启插件后台服务' :
    ready ? '运行中 · PID ' + pid + ' · 9225 已核实' : loaded ? '已注册，服务未就绪' : '已安装，未加载';
  return [LABEL, mode, state].join(' · ');
}

export function agentProblem(error) {
  const messages = new Map([
    ['agent:unsafe', '服务目录、文件类型或权限异常，已停止操作。'],
    ['agent:node', '已安装的 Node 与当前环境不同。请用原环境加载，或先卸载插件服务再重新安装。'],
    ['media:node', 'Node 路径不同或已升级，请核对并仅重启插件后台服务。'],
    ['agent:foreign', '同名文件或服务与本项目不符，已保留原状。'],
    ['agent:query', '无法核实当前用户的 LaunchAgent，请在 macOS 图形登录会话中操作。'],
    ['agent:mode', '已有不同启动模式。需要切换时，先卸载本项目的后台服务再安装。'],
    ['agent:foreground', '9225 已由本项目前台服务占用，请先在原终端按 Ctrl+C 停止插件。'],
    ['agent:busy', '有账号操作或启动接管正在进行，请稍后重试。'],
    ['agent:bootstrap', 'LaunchAgent 未能加载，请检查登录项权限和后台活动设置。'],
    ['agent:pending', '后台服务尚未就绪，请核对日志和 9225 的占用情况。'],
    ['agent:bootout', '未能确认服务已卸载，已保留配置。']
  ]);
  return messages.get(error.message) || '无法核实后台服务，请检查项目权限和 9225 归属。';
}
