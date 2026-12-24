import { setTimeout as delay } from 'node:timers/promises';
import { DETECT_MS, STARTUP_MS } from './startup-ready.mjs';

const COOLDOWN = 60000;
const STABLE = 1000;
const SAMPLE = 500;
const WAIT = STARTUP_MS - 2000;

// A listening socket alone does not prove the relaunch worked. Only a
// verified Studio mount on the PID we launched ends its restart guard.
export function createColdStart({ desktop, acquire, now = Date.now, sleep = delay,
  elapsed = now === Date.now ? () => performance.now() : now }) {
  const since = now();
  let observed, awaitingMount, lastMount = since, retryAfter = 0, retryTick = 0;
  function coolDown() {
    retryAfter = now() + COOLDOWN;
    retryTick = elapsed() + COOLDOWN;
  }

  async function stableLaunch(app, startup) {
    const begin = elapsed();
    let first, proof, previousTick = begin;
    for (let n = 0; n <= WAIT / SAMPLE; n++) {
      if (!startup.active() || elapsed() - begin >= WAIT) break;
      if (n) {
        const live = await desktop.current();
        if (live?.pid !== app.pid || live.path !== app.path) break;
      }
      const ready = await desktop.readiness(app, startup.since, n > 0);
      const tick = elapsed();
      if (!startup.active() || tick < previousTick || tick - previousTick > 3000 || tick - begin >= WAIT) break;
      previousTick = tick;
      if (proof && proof !== ready) {
        startup.reason = ready ? '就绪窗口或日志已变化' : '本地连接或启动日志未能持续确认';
        break;
      }
      if (ready) {
        if (!proof) { first = tick; proof = ready; }
        else if (tick - first >= STABLE) return proof;
      }
      // Don't overshoot the stability window by a full sample near the age limit.
      const remaining = proof ? STABLE - (tick - first) : SAMPLE;
      await sleep(Math.min(SAMPLE, remaining, WAIT - (tick - begin)));
    }
    return null;
  }

  async function observe(owner, active) {
    if (owner) { observed = owner; return; }
    const app = await desktop.current();
    if (!app) {
      observed = null;
      return '等待从原版图标打开 Codex';
    }
    const previous = observed;
    observed = app.pid;
    if (previous === undefined || previous === app.pid || !active()) {
      return '保留现有 Codex，等待 9224';
    }
    if (now() < retryAfter || elapsed() < retryTick) return '上一次接管未确认挂载，冷却中，保留本次打开的 Codex';
    // Remember even skipped PIDs: a late readiness signal must not restart
    // an application that the user has already begun using.
    const startup = { since: Math.max(lastMount, retryAfter, now() - DETECT_MS),
      active: () => active() && observed === app.pid };
    let release, attempted = false;
    try {
      startup.ready = await stableLaunch(app, startup);
      if (!startup.ready || !startup.active()) return (startup.reason ?? '等待就绪超时或进程变化') + '，保留本次打开的 Codex';
      release = acquire();
      attempted = true;
      awaitingMount = undefined;
      coolDown();
      await desktop.quit(app, startup);
      if (!startup.active()) return '后台服务正在停止，未重新打开 Codex';
      const launched = await desktop.launch(app.path, startup);
      observed = awaitingMount = launched.pid;
      return '已从原版入口重新打开 Codex，等待 9224';
    } catch (error) {
      if (error?.code === 'busy') return '账号操作中，跳过启动接管';
      if (error?.code === 'cdpBusy') return '9224 尚未释放，已停止启动接管';
      if (error?.code === 'app') return '无法核实应用身份或签名，已保留原状';
      if (error?.code === 'quit') return '正常退出被拒绝或超时，已停止启动接管';
      if (error?.code === 'launch') return '未能重新打开 Codex，请手动打开';
      if (error?.code === 'changed') return attempted ? '退出前复核条件已变化，跳过本次接管' :
        '启动参数或进程年龄不符合接管条件，保留本次打开的 Codex';
      return '未完成启动接管，已停止本次尝试';
    } finally {
      if (attempted) coolDown();
      release?.();
    }
  }
  observe.mounted = pid => {
    if (!pid || pid !== awaitingMount || pid !== observed) return;
    awaitingMount = undefined;
    lastMount = Math.max(lastMount, now());
    retryAfter = retryTick = 0;
  };
  return observe;
}
