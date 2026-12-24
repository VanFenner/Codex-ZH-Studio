#!/usr/bin/env node
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';
import { ROOT, CDP_PORT, MEDIA_PORT } from './src/constants.mjs';
import { DEFAULTS, createStore } from './src/config.mjs';
import { verifiedOwner, listTargets } from './src/cdp.mjs';
import { inspectMedia, PICK_FILE } from './src/media.mjs';
import { IMPORT_MEDIA, PREVIEW_MEDIA } from './src/preview-media.mjs';
import { loadBundle } from './src/session.mjs';
import { runDaemon } from './src/daemon.mjs';
import { createTokenReader, usageCSV } from './src/tokens.mjs';
import { TRANSFER_DIALOG } from './src/transfer.mjs';
import { localDiagnostics } from './src/diagnostics.mjs';
import { localAccounts } from './src/accounts.mjs';
import { checkAction, fail, publicError } from './src/account-policy.mjs';
import { KEYCHAIN_SCRIPT } from './src/keychain.mjs';
import { QUIT_SCRIPT } from './src/desktop.mjs';
import { inspectMounts, launchStudio } from './src/manual.mjs';
import { agentProblem, createAgent, describeAgent, launchAgent } from './src/agent.mjs';
export { launchAgent };

function checkSyntax(input, label) {
  const result = spawnSync(process.execPath, ['--check', '--input-type=' + (label.endsWith('.mjs') ? 'module' : 'commonjs')],
    { input, encoding: 'utf8' });
  if (result.status !== 0) {
    console.error(label, result.stderr?.slice(0, 1200));
    throw Error('syntax');
  }
}
function check() {
  const files = ['cli.mjs'];
  for (const dir of ['src', 'tests', 'preview']) {
    for (const file of readdirSync(join(ROOT, dir), { recursive: true })) {
      if (/\.m?js$/.test(file)) files.push(join(dir, file));
    }
  }
  for (const file of files) checkSyntax(readFileSync(join(ROOT, file), 'utf8'), file);
  checkSyntax(PICK_FILE, 'macOS JXA');
  checkSyntax(IMPORT_MEDIA, 'macOS import JXA');
  checkSyntax(PREVIEW_MEDIA, 'macOS thumbnail JXA');
  checkSyntax(TRANSFER_DIALOG, 'macOS preferences JXA');
  checkSyntax(KEYCHAIN_SCRIPT, 'macOS Keychain JXA');
  checkSyntax(QUIT_SCRIPT, 'macOS normal quit JXA');
  checkSyntax(loadBundle()({ settings: DEFAULTS, file: null }), 'isolated renderer');
  const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
  if (pkg.license !== 'MIT' || Object.keys(pkg.dependencies ?? {}).length || Object.keys(pkg.devDependencies ?? {}).length) {
    throw Error('package');
  }
  createStore();
  console.log('通过 · ' + files.length + ' 个 JS/MJS 文件、6 段 JXA、隔离渲染脚本、MIT 清单和配置');
}

export function parseAccountCommand([op, ...args]) {
  const options = args.filter(value => value.startsWith('--'));
  const values = args.filter(value => !value.startsWith('--'));
  if (options.some(flag => !['--confirm', '--relaunch'].includes(flag)) || new Set(options).size !== options.length) fail('invalid');
  const payload = {};
  if (options.includes('--confirm')) payload.confirm = true;
  if (options.includes('--relaunch')) payload.relaunch = true;
  if (['rename', 'switch', 'remove'].includes(op)) payload.id = values.shift();
  if (op === 'rename' || (op === 'save' && values.length)) payload.alias = values.shift();
  if (values.length) fail('invalid');
  checkAction(op, payload);
  return { op, payload };
}

export async function accountCommand(args, manager) {
  const { op, payload } = parseAccountCommand(args);
  return manager.run(op, payload);
}

const usage = `Codex ZH Studio · macOS · Node.js 22+
  node cli.mjs check          检查脚本、配置和 MIT 清单
  node cli.mjs doctor         只读检查服务、窗口挂载、配置和背景文件
  node cli.mjs tokens --csv   仅输出汇总数据的 CSV
  node cli.mjs preview        显示离线预览页面地址
  node cli.mjs tokens         按需汇总本机活动及归档会话用量，输出 JSON
  node cli.mjs account list                         仅列出本地档案元数据
  node cli.mjs account refresh                      核对当前文件登录和存档状态
  node cli.mjs account save [别名]                  存档或更新当前登录
  node cli.mjs account rename <id> <别名>           重命名
  node cli.mjs account remove <id> --confirm        仅删除本地存档，保留当前登录
  node cli.mjs account switch <id> --confirm [--relaunch]
  node cli.mjs account add-new --confirm [--relaunch]
  node cli.mjs install --auto 安装登录守护，新开的原版 Codex 缺少 9224 时正常重开一次
  node cli.mjs install        安装仅等待 9224 的后台服务
  node cli.mjs uninstall      卸载本项目后台服务，保留应用、设置与存档
  node cli.mjs status         核对后台服务、Codex 调试端口和候选窗口数
  node cli.mjs status --mount 另查主窗口内的 Studio 挂载标记
  node cli.mjs launch         启动或复用增强服务，连接已开启 9224 的 Codex 或在完全退出后打开应用
  node cli.mjs start          前台运行，等待手动启动的 Codex
  node cli.mjs media <路径>   选择一个本机媒体文件
  node cli.mjs clear          移除媒体选择，保留源文件
  node cli.mjs agent-plist [--auto]  预览 LaunchAgent 配置

切换或登录新号前请结束所有任务。默认须已退出应用，--relaunch 会请求正常退出并以 ${CDP_PORT} 重新打开。
仅支持默认目录、文件模式下的单账号 ChatGPT 登录。服务只使用回环端口 ${CDP_PORT} 和 ${MEDIA_PORT}。`;

export function launchProblem(error) {
  if (error.message === 'media:cwd') return '9225 服务的工作目录与当前项目不符或无法核实。请核对原服务的启动目录。';
  if (error.message === 'media:node') return '9225 服务的 Node 可执行文件不同或已更新。请核对后仅重启原项目的增强服务。';
  if (error.message === 'media' || error.code === 'EADDRINUSE') return '无法确认 9225 服务归属，已停止启动。';
  if (error.code === 'cdpBusy') return publicError(error).message;
  if (error.message === 'cdp') return '无法确认 9224 的监听归属，已停止启动。';
  if (error.message === 'changed') return '发现应用已启动，未重复打开。';
  return '无法核实或打开 Codex。请检查应用路径、权限与端口占用。';
}

async function main([command, ...args]) {
  if (Number(process.versions.node.split('.')[0]) < 22 || !globalThis.WebSocket) throw Error('node');
  if (command === 'account') {
    if (!args.length || args[0] === '--help') return console.log(usage);
    try { console.log(JSON.stringify(await accountCommand(args, localAccounts()), null, 2)); }
    catch (error) { console.error(publicError(error).message); process.exitCode = 1; }
    return;
  }
  const checkMount = command === 'status' && args.length === 1 && args[0] === '--mount';
  const auto = ['install', 'agent-plist', 'start'].includes(command) && args.length === 1 && args[0] === '--auto';
  const csv = command === 'tokens' && args.length === 1 && args[0] === '--csv';
  if (!checkMount && !auto && !csv && args.length !== (command === 'media' ? 1 : 0)) throw Error('arguments');
  // Keep cwd verifiable even when invoked by absolute path from another directory.
  if (command === 'start' || command === 'launch') process.chdir(ROOT);
  switch (command) {
    case 'launch': {
      try {
        if (!await launchStudio()) process.exitCode = 1;
      } catch (error) {
        console.error(launchProblem(error));
        process.exitCode = 1;
      }
      return;
    }
    case 'check': return check();
    case 'tokens': {
      const data = await createTokenReader().read();
      return process.stdout.write(csv ? usageCSV(data) : JSON.stringify(data, null, 2) + '\n');
    }
    case 'doctor': {
      const rows = await localDiagnostics();
      for (const row of rows) console.log([{ ok: '正常', warn: '留意', fail: '异常', skip: '跳过' }[row.status], row.name, row.detail].join(' · '));
      if (rows.some(r => r.status === 'fail')) process.exitCode = 1;
      return;
    }
    case 'preview': return console.log(pathToFileURL(join(ROOT, 'preview/index.html')).href);
    case 'agent-plist': return console.log(launchAgent({ auto }));
    case 'install':
    case 'uninstall': {
      if (process.platform !== 'darwin' || !process.getuid()) throw Error('platform');
      const agent = createAgent();
      try {
        if (command === 'install') console.log(describeAgent(await agent.install(auto)));
        else {
          await agent.uninstall();
          console.log('后台服务已移除，Codex 和本地设置不变。');
        }
      } catch (error) {
        console.error(agentProblem(error));
        process.exitCode = 1;
      }
      return;
    }
    case 'status': {
      try { console.log(describeAgent(await createAgent().status())); }
      catch (error) { console.error(agentProblem(error)); process.exitCode = 1; }
      const pid = await verifiedOwner();
      if (!pid) return console.log('9224 尚未启用');
      if (checkMount) {
        const { candidates, mounted, unavailable } = await inspectMounts(pid);
        console.log('已核实 Codex 监听 127.0.0.1:9224，候选页面 ' + candidates +
          ' 个，已挂载 ' + mounted + ' 个，无法检查 ' + unavailable + ' 个');
        return;
      }
      const count = (await listTargets()).length;
      console.log('已核实 Codex 监听 127.0.0.1:9224，候选页面 ' + count + ' 个，主界面仍需 DOM 核验');
      return;
    }
    case 'media': {
      const file = inspectMedia(args[0]);
      createStore().save({ backdrop: 'file' }, file.path);
      return console.log('已保存本机背景选择');
    }
    case 'clear':
      createStore().save({ backdrop: 'none' }, null);
      return console.log('已移除选择，原文件保留');
    case 'start': return runDaemon({ auto });
    case undefined:
    case '--help':
    case 'help': return console.log(usage);
    default: throw Error('arguments');
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).catch(e => {
    if (e.code === 'EADDRINUSE') console.error('9225 已被占用，服务未启动。');
    else if (e.message === 'node') console.error('请使用自带 WebSocket 的 Node.js 22 或更新版本。');
    else if (e.message === 'arguments') console.error(usage);
    else console.error('操作未完成。请检查配置、媒体格式、应用身份或端口权限。');
    process.exitCode = 1;
  });
}
