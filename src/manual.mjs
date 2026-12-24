import { execFile } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { promisify } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { HOST, MEDIA_PORT, ROOT } from './constants.mjs';
import { CdpClient, isCodexUiTarget, listTargets, verifiedOwner } from './cdp.mjs';
import { createDesktop } from './desktop.mjs';
import { runDaemon } from './daemon.mjs';

const exec = promisify(execFile);
const command = async (path, args, env) => (await exec(path, args, {
  timeout: 4000, maxBuffer: 32 * 1024, encoding: 'utf8', env
})).stdout.replace(/\r?\n$/, '');
const field = (lines, prefix) => {
  const hits = lines.split('\n').filter(line => line.startsWith(prefix));
  return hits.length === 1 ? hits[0].slice(1) : null;
};

function resolveCwd(path) {
  if (!path?.startsWith('/')) throw Error('missing cwd');
  try { return realpathSync(path); }
  catch (error) {
    // Some lsof versions still escape multibyte characters. Prefer literal
    // paths and never unescape ASCII separators or malformed UTF-8.
    if (error.code !== 'ENOENT' || !path.includes('\\x')) throw error;
    const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
    const decoded = path.replace(/(?:\\x[8-9a-fA-F][\da-fA-F])+/g, bytes =>
      decoder.decode(Buffer.from(bytes.replaceAll('\\x', ''), 'hex')));
    return realpathSync(decoded);
  }
}

// Use OS metadata only. The launch helper never needs the service bearer or
// access to command-line arguments, environment variables or account files.
export async function existingStudio({ run = command, uid = process.getuid(), root = ROOT,
  node = process.execPath, env = process.env, expectedPid } = {}) {
  const utf8 = { ...env, LC_ALL: 'en_US.UTF-8', LC_CTYPE: 'UTF-8' };
  let lines;
  try {
    lines = await run('/usr/sbin/lsof', ['-nP', '-iTCP:' + MEDIA_PORT, '-sTCP:LISTEN', '-Fpcun'], utf8);
  } catch (error) {
    if (error.code === 1 && !error.stderr?.trim() && !error.stdout?.trim()) return false;
    throw Error('media');
  }
  const pid = field(lines, 'p');
  if (expectedPid !== undefined && pid !== String(expectedPid)) throw Error('media');
  if (!pid || !/^\d+$/.test(pid) || field(lines, 'c') !== 'node' || field(lines, 'u') !== String(uid) ||
      field(lines, 'n') !== HOST + ':' + MEDIA_PORT) throw Error('media');
  try {
    const cwd = await run('/usr/sbin/lsof', ['-nP', '-a', '-p', pid, '-d', 'cwd', '-Fn'], utf8);
    if (field(cwd, 'p') !== pid || resolveCwd(field(cwd, 'n')) !== realpathSync(root)) throw Error();
  } catch { throw Error('media:cwd'); }
  try {
    const binary = await run('/bin/ps', ['-ww', '-p', pid, '-o', 'comm='], utf8);
    if (realpathSync(binary) !== realpathSync(node)) throw Error();
  } catch { throw Error('media:node'); }
  return true;
}

// A candidate in /json/list can be present even when the service never
// mounted. Check only fixed DOM markers, without reading text or running JS.
export async function inspectMounts(pid, { owner = verifiedOwner, targets = listTargets,
  connect = url => new CdpClient(url) } = {}) {
  if (!pid || await owner() !== pid) throw Error('changed');
  const pages = (await targets()).filter(t => isCodexUiTarget(t));
  const result = { candidates: pages.length, mounted: 0, unavailable: 0 };
  for (const page of pages) {
    if (await owner() !== pid) throw Error('changed');
    const client = connect(page.webSocketDebuggerUrl);
    try {
      await client.connect(1500);
      const { root } = await client.send('DOM.getDocument', { depth: 0, pierce: false }, 1500);
      const count = async selector => (await client.send('DOM.querySelectorAll',
        { nodeId: root.nodeId, selector }, 1500)).nodeIds.length;
      // Codex may keep multiple native surfaces under one root. Studio
      // attaches once per page, independently of the native pane count.
      if (await count('#root main[data-app-shell-main-surface]') > 0 &&
          await count('#codex-zh-studio[data-czs-owned]') === 1 && await count('[data-czs-style]') === 2) {
        result.mounted++;
      }
    } catch { result.unavailable++; }
    finally { client.close(); }
  }
  return result;
}

// A different interactive Node may manage a verified installed service.
// Never fall back for a PID, socket, user or working-directory mismatch.
export async function reusableStudio(probe = existingStudio, installed = async () =>
  (await import('./agent.mjs')).createAgent().status()) {
  try { return await probe(); }
  catch (error) {
    if (error.message !== 'media:node') throw error;
    const job = await installed();
    if (job.loaded && job.pid && job.ready && !job.nodeMismatch) return true;
    throw error;
  }
}

// Reconnect without launching when the current app already owns 9224.
// Never wait for an app to exit, request termination or invoke an account action.
export async function launchStudio({ desktop = createDesktop(), owner = verifiedOwner,
  running = reusableStudio, start = runDaemon, targets = listTargets, connect, sleep = delay,
  print = console.log, attempts = 30 } = {}) {
  const current = await desktop.current();
  if (current) {
    let pid;
    try { pid = await owner(); } catch { throw Error('cdp'); }
    if (pid !== current.pid) {
      print('Codex 正在运行，尚未核实本机 9224。已保留当前会话，请在任务结束后完全退出应用，再使用原版入口或本命令。');
      return false;
    }
    print('已核实运行中的 Codex 正在监听 9224，仅连接增强服务。');
  }
  const path = current?.path ?? await desktop.preferred();
  const idle = async () => {
    try { if (await owner()) throw Error('occupied'); }
    catch { throw Error('cdp'); }
  };
  if (!current) await idle();
  const reuse = await running();
  let service;
  if (reuse) print('已找到本项目的 9225 服务。');
  else {
    service = await start();
    print('本终端正在运行 9225 服务。使用期间请保持打开，按 Ctrl+C 可停止服务。');
  }
  try {
    const present = await desktop.current();
    if (current) {
      if (present?.pid !== current.pid || present.path !== path || await owner() !== current.pid) throw Error('changed');
    } else {
      if (present) throw Error('changed');
      await idle();
    }
    if (reuse && !await running()) throw Error('media');
    if (!current) {
      print('正在打开 Codex，调试端口 9224 仅绑定本机。完全退出调试实例才能关闭该端口。');
      await desktop.launch(path);
    }
  } catch (error) {
    await service?.stop();
    throw error;
  }
  for (let n = 0; n < attempts; n++) {
    await sleep(500);
    try {
      if (service?.count) {
        if (!service.count()) continue;
        print('已挂载 Studio 控制中心。');
        return true;
      }
      const pid = await owner();
      if (!pid) continue;
      const app = await desktop.current();
      if (app?.pid !== pid || app.path !== path || (current && pid !== current.pid)) break;
      const { mounted } = await inspectMounts(pid, { owner, targets, connect });
      if (mounted && (!reuse || await running())) {
        print('已挂载 Studio 控制中心。');
        return true;
      }
    } catch { /* the renderer may still be initializing */ }
  }
  print('尚未核实主窗口连接。请检查 node cli.mjs status --mount 和 ~/Library/Logs/codex-zh.log。不会自动重启。');
  return false;
}
