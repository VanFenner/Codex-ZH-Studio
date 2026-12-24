import { randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { ROOT } from './constants.mjs';
import { createAccountIndex, createFileAuth, sameLogin } from './account-files.mjs';
import { createDesktop } from './desktop.mjs';
import { createKeychain } from './keychain.mjs';
import {
  AccountError, aliasKey, checkAction, fail, inspectLogin, publicError, zeroBuffer
} from './account-policy.mjs';

const now = () => new Date().toISOString();
function find(records, id) {
  const record = records.find(a => a.id === id);
  if (!record) fail('missing');
  return record;
}
function available(records, alias, id) {
  if (records.some(r => r.id !== id && aliasKey(r.alias) === aliasKey(alias))) fail('duplicate');
  return alias;
}
function suggested(records) {
  let n = 1;
  while (records.some(a => aliasKey(a.alias) === '账号 ' + n)) n++;
  return '账号 ' + n;
}
function match(record, value) {
  if (!value) fail('vaultMissing');
  if (inspectLogin(value).identity !== record.identity) fail('mismatch');
}
function checkLive(active) { if (!active()) fail('cancelled'); }

// All adapters are explicit. Unit tests and previews cannot accidentally fall
// through to the local login file, macOS keychain or process controller.
export function createAccounts({ index, auth, vault, desktop }) {
  if (!index || !auth || !vault || !desktop) fail('unavailable');
  let busy = false, switching = false, known, notice;
  const isSwitching = () => switching;
  function lastStamp() {
    try { return auth.stamp?.(); } catch { return null; }
  }
  function remember(login, kind, stamp = lastStamp()) {
    known = { identity: login?.identity, email: login?.email || '', kind, stamp };
  }
  function persistHint(records) {
    const selected = records.find(a => a.identity === known?.identity);
    // This optional display hint must never turn a committed switch into a rollback.
    try { index.remember?.(records, selected?.id, known?.stamp); } catch { /* no hint */ }
  }
  function display(records, info, problem = false) {
    // A CLI or another window may have replaced the file since the last
    // explicit refresh. Invalidate the label without reading credentials.
    if (known && (known.stamp === null || known.stamp !== lastStamp())) known = undefined;
    const selected = records.find(a => a.identity === known?.identity);
    const state = { kind: known?.kind ?? 'unknown', id: selected?.id ?? null, email: known?.email || '' };
    const hint = !known && index.hint?.();
    if (hint && hint.stamp === lastStamp()) {
      const prior = records.find(a => a.id === hint.id);
      if (prior) Object.assign(state, { kind: 'remembered', id: prior.id, email: prior.email });
    }
    if (known?.identity && !selected) state.kind = 'unsaved';
    return {
      ok: true, state, accounts: records.map(({ id, alias, email, createdAt, updatedAt }) =>
        ({ id, alias, email, createdAt, updatedAt })), notice: info || null, problem
    };
  }

  async function refresh(records) {
    let bytes;
    known = undefined;
    try {
      bytes = auth.read();
      if (!bytes) { remember(null, 'signedOut'); return; }
      const login = inspectLogin(bytes);
      const record = records.find(a => a.identity === login.identity);
      remember(login, 'unsaved');
      if (record) {
        let exists;
        try { exists = await vault.probe(record.id, false); }
        catch (error) {
          if (error.code !== 'vaultLocked') throw error;
          remember(login, 'locked');
          exists = await vault.probe(record.id, true);
        }
        verifyCurrent(bytes);
        remember(login, exists ? 'saved' : 'missing');
      }
    } finally { zeroBuffer(bytes); }
  }

  // Restore the previous vault slot if publishing its metadata did not work.
  // A read-back is mandatory before any exit or active-file replacement.
  async function archive(records, bytes, alias) {
    const login = inspectLogin(bytes);
    const existing = records.find(a => a.identity === login.identity);
    const id = existing?.id ?? randomUUID();
    const label = available(records, alias ?? existing?.alias ?? suggested(records), id);
    const stamp = now();
    const record = { id, ...login, alias: label, createdAt: existing?.createdAt ?? stamp, updatedAt: stamp };
    const next = existing ? records.map(a => a.id === id ? record : a) : [...records, record];
    if (next.length > 256) fail('metadata');
    let previous, verified, wrote = false;
    try {
      if (existing) {
        previous = await vault.get(id, true);
        if (previous) match(record, previous);
      }
      if (!sameLogin(previous, bytes)) {
        await vault.write(id, bytes, !!previous);
        wrote = true;
      }
      verified = await vault.get(id, true);
      if (!sameLogin(verified, bytes)) fail('vault');
      try { index.write(next); } catch { fail('metadata'); }
      remember(login, 'saved');
      return next;
    } catch (error) {
      if (wrote) {
        try {
          if (previous) await vault.write(id, previous, true);
          else await vault.remove(id);
        } catch { fail('recovery'); }
      }
      throw error;
    } finally { zeroBuffer(previous); zeroBuffer(verified); }
  }

  async function remove(records, id, panel, active) {
    const record = find(records, id);
    const guard = () => {
      checkLive(active);
      if (panel && (!known || !['saved', 'unsaved', 'missing', 'signedOut'].includes(known.kind) ||
          known.identity === record.identity || !known.stamp || known.stamp !== lastStamp())) fail('verifyFirst');
    };
    guard();
    const next = records.filter(a => a.id !== id);
    let previous, removed = false;
    try {
      previous = await vault.get(id, true);
      guard();
      if (previous) {
        match(record, previous);
        await vault.remove(id);
        removed = true;
      }
      try { guard(); index.write(next); }
      catch (error) {
        if (removed) {
          try { await vault.write(id, previous, false); } catch { fail('recovery'); }
        }
        if (error instanceof AccountError) throw error;
        fail('metadata');
      }
      return next;
    } finally { zeroBuffer(previous); }
  }

  function verifyCurrent(expected) {
    let bytes;
    try {
      bytes = auth.read();
      if (!sameLogin(bytes, expected)) fail('changed');
    } finally { zeroBuffer(bytes); }
  }

  async function recover(path, old, target, wrote, reopen) {
    let current;
    try {
      if (await desktop.current()) fail('recovery');
      if (wrote) {
        current = auth.read();
        if (!sameLogin(current, old)) {
          if (!sameLogin(current, target)) fail('recovery');
          auth.replace(current, old);
          verifyCurrent(old);
        }
      }
    } catch { fail('recovery'); }
    finally { zeroBuffer(current); }
    if (reopen) {
      try { await desktop.launch(path); }
      catch (error) { fail(error.code === 'cdpBusy' ? 'cdpBusy' : 'launch'); }
    }
  }

  async function changeLogin(records, args, active) {
    const destination = args.id ? find(records, args.id) : null;
    const app = await desktop.current();
    if (app && !args.relaunch) fail('running');
    const path = app?.path ?? (args.relaunch ? await desktop.preferred() : null);
    // Fail before accessing a login or the vault if the intended client
    // cannot be authenticated. Recheck after any interactive delays.
    if (path) await desktop.verify(path);
    let old, target = null, quit = false, wrote = false, launching = false;
    try {
      checkLive(active);
      old = auth.read();
      if (old) {
        const login = inspectLogin(old);
        records = await archive(records, old);
        if (login.identity === destination?.identity) {
          verifyCurrent(old);
          persistHint(records);
          return display(records, '当前账号已更新，无需切换。');
        }
      } else if (!destination && app) {
        remember(null, 'signedOut');
        return display(records, '本地没有活动登录，请在官方客户端登录。');
      }
      if (destination) {
        target = await vault.get(destination.id, true);
        match(destination, target);
      }
      // Never quit on a failed backup, invalid target, changed source or
      // disconnected initiating window. After an intentional quit the same
      // transaction must finish even though its renderer has disappeared.
      checkLive(active);
      verifyCurrent(old);
      // busy and the file lock already serialize this transaction. Pause
      // discovery only now, after all interactive Keychain operations.
      switching = true;
      if (app) { await desktop.quit(app); quit = true; }
      if (path) await desktop.verify(path);
      if (await desktop.current()) fail('changed');
      if (!quit) checkLive(active);
      verifyCurrent(old);
      if (!sameLogin(old, target)) {
        wrote = true;
        auth.replace(old, target);
        verifyCurrent(target);
      }
      const installedStamp = lastStamp();
      if (args.relaunch) {
        launching = true;
        await desktop.launch(path);
      }
      remember(destination, destination ? 'selected' : 'signedOut', installedStamp);
      persistHint(records);
      return display(records, destination ? '已选择档案，请在官方客户端核对登录。' : '已保留原档案，请在官方客户端登录新号。');
    } catch (error) {
      if (error instanceof AccountError && error.code === 'vaultLocked' && known) known.kind = 'locked';
      else known = undefined;
      if (wrote || quit) await recover(path, old, target, wrote, quit && args.relaunch && error.code !== 'cdpBusy');
      if (error instanceof AccountError) throw error;
      fail(launching ? 'launch' : wrote ? 'write' : 'unavailable');
    } finally { zeroBuffer(old); zeroBuffer(target); }
  }

  async function run(op, args = {}, active = () => true, { panel = false } = {}) {
    checkAction(op, args);
    if (op === 'list') {
      const result = display(index.read(), notice?.message, notice?.problem);
      notice = undefined;
      return result;
    }
    if (busy) fail('busy');
    busy = true;
    const changing = op === 'switch' || op === 'add-new';
    let release, input;
    try {
      release = index.acquire();
      checkLive(active);
      let records = index.read();
      notice = undefined;
      if (changing) {
        const result = await changeLogin(records, args, active);
        notice = { message: result.notice, problem: false };
        return result;
      }
      if (op === 'refresh') await refresh(records);
      if (op === 'save') {
        input = auth.read();
        if (!input) fail('signedOut');
        records = await archive(records, input, args.alias);
        try { verifyCurrent(input); } catch (error) { known = undefined; throw error; }
      }
      if (op === 'save' || op === 'refresh') persistHint(records);
      if (op === 'rename') {
        const old = find(records, args.id);
        const alias = available(records, args.alias, old.id);
        records = records.map(a => a.id === old.id ? { ...a, alias, updatedAt: now() } : a);
        index.write(records);
      }
      if (op === 'remove') records = await remove(records, args.id, panel, active);
      return display(records);
    } catch (error) {
      if (changing) notice = { message: publicError(error).message, problem: true };
      throw error instanceof AccountError ? error : new AccountError('unavailable');
    } finally {
      zeroBuffer(input);
      try { release?.(); } finally { busy = switching = false; }
    }
  }
  return { run, isSwitching };
}

export function localAccounts() {
  if (process.platform !== 'darwin') fail('unavailable');
  return createAccounts({
    index: createAccountIndex(join(ROOT, 'dict')),
    auth: createFileAuth(join(homedir(), '.codex'), {
      env: process.env, managed: ['/etc/codex/managed_config.toml']
    }),
    vault: createKeychain(), desktop: createDesktop()
  });
}
