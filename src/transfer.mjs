import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync, writeFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { promisify } from 'node:util';
import { exact } from './account-policy.mjs';
import { DEFAULTS, validatePatch } from './config.mjs';
import { usageCSV } from './tokens.mjs';

const FORMAT = 'codex-zh-studio.preferences';
const MAX_BYTES = 64 * 1024;
const EXEC = promisify(execFile);
const portableName = s => typeof s === 'string' && /^[\p{L}\p{M}\p{N} ()（）_-]{1,18}$/u.test(s) &&
  s === s.trim() && !/^(?:sk-|eyJ|bearer |token |password |secret |api[_ -]?key)/i.test(s);
const signature = s => [s.dev, s.ino, s.size, s.mtimeMs, s.ctimeMs].join('/');

export const TRANSFER_DIALOG = [
  'function run(args) {',
  '  const app = Application.currentApplication();',
  '  app.includeStandardAdditions = true;',
  '  try {',
  '    app.activate();',
  '    if (args[0] === "preview") return app.chooseFile({withPrompt:"导入 Studio 配置（.czs.json）",ofType:["public.json","json"]}).toString();',
  '    return app.chooseFileName({withPrompt:"另存为新文件，请保留后缀",defaultName:args[1]}).toString();',
  '  } catch (e) { if (e.errorNumber === -128) return ""; throw e; }',
  '}'
].join('\n');

export async function transferDialog(op, signal, run = EXEC) {
  if (!['export', 'preview', 'csv'].includes(op)) throw Error('operation');
  const stamp = new Date().toISOString().replace(/\D/g, '').slice(0, 14);
  const name = op === 'csv' ? 'Codex-Usage-' + stamp + '.csv' : 'Codex-Studio-' + stamp + '.czs.json';
  const { stdout } = await run('/usr/bin/osascript', ['-l', 'JavaScript', '-e', TRANSFER_DIALOG, op, name],
    { signal, timeout: 120000, maxBuffer: 16384 });
  return stdout.replace(/\r?\n$/, '');
}

function checkLocation(path, csv = false) {
  // Only a native dialog may supply paths. Refuse credentials, hidden trees
  // and non-bundle JSON before opening any file.
  if (typeof path !== 'string' || !isAbsolute(path) || /[\0\r\n]/.test(path) ||
      basename(path).startsWith('.') || !basename(path).toLowerCase().endsWith(csv ? '.csv' : '.czs.json')) throw Error('suffix');
  const parent = realpathSync(dirname(path));
  if (parent.split('/').some(part => part.startsWith('.')) ||
      /\/Library\/(?:LaunchAgents|Keychains)(?:\/|$)/i.test(parent)) throw Error('location');
  return join(parent, basename(path));
}

function readBundle(path) {
  const file = checkLocation(path);
  const s = lstatSync(file);
  if (!s.isFile() || s.nlink !== 1 || s.uid !== process.getuid() || (s.mode & 0o022) ||
      !s.size || s.size > MAX_BYTES) throw Error('unsafe');
  const fd = openSync(file, constants.O_NOFOLLOW | constants.O_NONBLOCK | constants.O_RDONLY);
  try {
    if (signature(s) !== signature(fstatSync(fd))) throw Error('changed');
    const bytes = Buffer.alloc(s.size);
    let n = 0;
    while (n < s.size) {
      const got = readSync(fd, bytes, n, s.size - n, n);
      if (!got) throw Error('truncated');
      n += got;
    }
    if (signature(s) !== signature(fstatSync(fd)) ||
        signature(s) !== signature(lstatSync(file))) throw Error('changed');
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } finally { closeSync(fd); }
}

function checkBundle(data) {
  if (!exact(data, ['format', 'version', 'settings', 'looks']) || data.format !== FORMAT ||
      data.version !== 1 || !Array.isArray(data.looks) || data.looks.length > 12) throw Error('invalid');
  const clean = value => {
    const settings = validatePatch(value);
    if (!Object.keys(settings).length) throw Error('empty');
    return settings;
  };
  const names = new Set();
  const settings = clean(data.settings);
  const looks = data.looks.map(item => {
    if (!exact(item, ['name', 'settings']) || !portableName(item.name) || names.has(item.name)) throw Error('name');
    names.add(item.name);
    const settings = clean(item.settings);
    if ('x' in settings || 'y' in settings) throw Error('dock');
    return { name: item.name, settings };
  });
  return { format: FORMAT, version: 1, settings, looks };
}

export function portableBundle(state, looks) {
  // Explicit projection, even for trusted local presets. Never serialize
  // media, names of local files, account metadata or the library itself.
  const settings = Object.fromEntries(Object.keys(DEFAULTS).map(k => [k, state[k] ?? DEFAULTS[k]]));
  return checkBundle({ format: FORMAT, version: 1, settings,
    looks: looks.map(({ name, settings }) => ({ name, settings })) });
}

export function importPlan(data, state, existing) {
  const checked = checkBundle(data);
  const names = new Set(existing.map(look => look.name));
  const added = [];
  let detached = 0;
  function normalize(settings) {
    const result = { ...settings };
    if (Object.hasOwn(result, 'inputMask')) result.inputMaskExplicit ??= false;
    if (result.backdrop === 'file') {
      detached++;
      result.backdrop = 'none';
    }
    // Importing settings must not start scanning local folders.
    result.rotation = 0;
    return result;
  }
  const settings = normalize(checked.settings);
  for (const item of checked.looks) {
    if (!names.has(item.name) && names.size < 12) {
      names.add(item.name);
      added.push({ name: item.name, settings: normalize(item.settings), media: null, id: randomUUID() });
    }
  }
  const changed = Object.keys(settings).filter(k => settings[k] !== state[k]).length;
  return { settings, added, summary: { changed, additions: added.length, skipped: checked.looks.length - added.length,
    detached, theme: settings.theme ?? state.theme } };
}

export function createTransfer({ store, library, dialog = transferDialog, now = Date.now }) {
  let stages = new WeakMap();
  const local = {};
  function current() {
    return JSON.stringify([store.get(), library.overview().revision]);
  }
  async function run(payload, { active, signal, report, source = local }) {
    const { op } = payload;
    const alive = () => !signal.aborted && active();
    if (!alive()) throw Error('cancelled');
    if (op === 'apply' || op === 'cancel') {
      const staged = stages.get(source);
      if (!exact(payload, op === 'apply' ? ['op', 'ticket', 'confirm'] : ['op', 'ticket']) ||
          !staged || payload.ticket !== staged.ticket || (op === 'apply' && payload.confirm !== true)) throw Error('invalid');
      const task = staged;
      stages.delete(source);
      if (op === 'cancel') return false;
      if (!task.alive() || now() >= task.expires || current() !== task.version || !store.unchanged() || !library.unchanged()) {
        return { error: 'stale' };
      }
      const undo = library.mergeLooks(task.plan.added);
      try { store.save(task.plan.settings); }
      catch {
        try { undo(); } catch { return { error: 'rollback' }; }
        return { error: 'save' };
      }
      return true;
    }
    if (!['preview', 'export', 'csv'].includes(op) ||
        !exact(payload, op === 'csv' ? ['op', 'asOf'] : ['op'])) throw Error('arguments');
    if (op === 'csv' && (!report || !report.asOf || report.asOf !== payload.asOf)) return { error: 'refresh' };
    if (op === 'preview') stages.delete(source);
    const path = await dialog(op, signal);
    if (!alive() || !path) return false;
    if (op === 'preview') {
      const plan = importPlan(readBundle(path), store.get(), library.overview().looks);
      const ticket = randomUUID();
      stages.set(source, { plan, ticket, version: current(), alive, expires: now() + 120000 });
      return { ...plan.summary, ticket };
    }
    const text = op === 'csv' ? usageCSV(report) :
      JSON.stringify(portableBundle(store.get(), library.portableLooks()), null, 2) + '\n';
    const file = checkLocation(path, op === 'csv');
    try { writeFileSync(file, text, { flag: 'wx', mode: 0o600, flush: true }); }
    catch (e) { if (e.code === 'EEXIST') return { error: 'exists' }; throw e; }
    return { saved: true };
  }
  return { run, clear() { stages = new WeakMap(); } };
}
