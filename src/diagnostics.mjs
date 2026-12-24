import { constants, accessSync, lstatSync } from 'node:fs';
import { join } from 'node:path';
import { ROOT } from './constants.mjs';
import { createStore } from './config.mjs';
import { createLibrary } from './library.mjs';
import { verifiedOwner } from './cdp.mjs';
import { inspectMounts } from './manual.mjs';
import { createAgent } from './agent.mjs';
import { inspectMedia } from './media.mjs';

const nodeWarning = 'Node 路径变更或升级，请核对并仅重启插件后台';
const locks = [
  ['配置写锁', '.config.json.write.tmp'], ['素材库写锁', '.library.json.write.tmp'],
  ['价格写锁', '.prices.json.write.tmp'], ['账号锁', '.accounts.lock']
];

// Only fixed descriptions and counts are returned. In particular, do not
// forward launchctl output, target URLs, file names or exception text.
export async function diagnose({ agent, owner, running, mounts, config, library, writable, fileOK = inspectMedia, lockDirectory,
  pid, runtime = process.versions.node }) {
  const rows = [];
  const add = (name, status, detail) => rows.push({ name, status, detail });
  const major = Number.parseInt(runtime, 10);
  add('Node.js', major >= 22 ? 'ok' : 'fail', major >= 22 ? 'v' + major : '需要 22 或更新');
  let job;
  try {
    job = await agent();
    if (!job.loaded) add('登录守护', 'warn', job.auto == null ? '未安装，可前台运行' : '已安装，未加载');
    else if (job.nodeMismatch) add('登录守护', 'fail', nodeWarning);
    else if (!job.ready || (pid && String(pid) !== job.pid)) add('登录守护', 'fail', '服务未就绪或进程已变');
    else add('登录守护', 'ok', job.auto ? '原版入口自动接管' : '仅监听');
  } catch { add('登录守护', 'fail', '无法核实服务归属'); }
  try {
    if (job?.nodeMismatch) throw Error('media:node');
    const ready = await running({ expectedPid: pid || job?.pid });
    add('媒体 9225', ready ? 'ok' : 'warn', ready ? '回环归属已核实' : '未运行');
  } catch (error) { add('媒体 9225', 'fail', error.message === 'media:node' ? nodeWarning : '监听归属不匹配'); }
  let id;
  try {
    id = await owner();
    add('调试 9224', id ? 'ok' : 'warn', id ? '签名和监听已核实' : '等待 Codex');
  } catch { add('调试 9224', 'fail', '无法验证应用或监听'); }
  if (id) {
    try {
      const { candidates, mounted, unavailable } = await mounts(id);
      if (![candidates, mounted, unavailable].every(n => Number.isSafeInteger(n) && n >= 0) ||
          mounted + unavailable > candidates) throw Error('invalid counts');
      add('窗口挂载', mounted && !unavailable && candidates === mounted ? 'ok' : 'warn',
        mounted + ' / ' + candidates + ' 个窗口' + (unavailable ? ' · 有未核实项' : ''));
    } catch { add('窗口挂载', 'fail', '窗口已变化或无法核实'); }
  } else add('窗口挂载', 'skip', '未连接，已跳过');
  let settings;
  try {
    settings = config();
    const canSave = writable();
    add('配置文件', canSave ? 'ok' : 'warn', canSave ? '格式正常，目录可写' : '配置目录不可写');
  } catch { add('配置文件', 'fail', '格式或权限异常'); }
  try {
    const healthy = library();
    add('素材库', healthy ? 'ok' : 'fail', healthy ? '配置可用' : '配置异常，请检查权限');
  } catch { add('素材库', 'fail', '配置不可用'); }
  if (settings?.backdrop === 'file') {
    try {
      if (!fileOK(settings.media)) throw Error('missing');
      add('背景文件', 'ok', '当前文件可读');
    } catch { add('背景文件', 'warn', '不可读或格式无效，请重选'); }
  } else add('背景文件', 'skip', '未启用本地文件');
  // Existence is not proof of a stale lock. Do not open, follow or remove it.
  if (lockDirectory) for (const [name, file] of locks) {
    try {
      if (lstatSync(join(lockDirectory, file), { throwIfNoEntry: false })) {
        add(name, 'warn', '操作中或锁残留，稍后重查。确认无写入后按安全文档处理');
      }
    } catch { add(name, 'warn', '无法核对锁，请检查目录权限'); }
  }
  return rows;
}

export async function localDiagnostics({ pid, store, catalog } = {}) {
  const dir = join(ROOT, 'dict');
  const agent = createAgent();
  return diagnose({
    pid, lockDirectory: dir, agent: agent.status, owner: verifiedOwner, running: agent.listener, mounts: inspectMounts,
    config: () => {
      const disk = createStore(dir);
      if (store && !store.unchanged()) throw Error('changed');
      return disk.get();
    },
    library: () => (catalog || createLibrary({ store: { dir } })).unchanged(),
    writable() {
      try { accessSync(dir, constants.W_OK); return true; } catch { return false; }
    }
  });
}
