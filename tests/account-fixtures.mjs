import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createAccountIndex, createFileAuth } from '../src/account-files.mjs';
import { createAccounts } from '../src/accounts.mjs';
import { fail, zeroBuffer } from '../src/account-policy.mjs';
import { APPS } from '../src/constants.mjs';

export function mockLogin(user = 'alice', workspace = 'team01', generation = 1) {
  const claims = { email: user + '@mock.invalid', sub: 'user-' + user,
    'https://api.openai.com/auth': { chatgpt_user_id: 'user-' + user, chatgpt_account_id: workspace } };
  return Buffer.from(JSON.stringify({
    auth_mode: 'chatgpt', OPENAI_API_KEY: null,
    tokens: {
      id_token: 'fixture.' + Buffer.from(JSON.stringify(claims)).toString('base64url') + '.mock',
      access_token: 'MOCK-ACCESS-' + user + '-' + generation, refresh_token: 'MOCK-REFRESH-' + user + '-' + generation,
      account_id: workspace
    }, last_refresh: '2026-12-23T00:00:00Z'
  }));
}

export function mockAccounts(dir, { running = false } = {}) {
  const home = join(dir, 'mock-codex'), dict = join(dir, 'dict');
  for (const path of [home, dict]) mkdirSync(path, { recursive: true, mode: 0o700 });
  const file = join(home, 'auth.json');
  const active = (...args) => writeFileSync(file, mockLogin(...args), { mode: 0o600 });
  const calls = [], items = new Map(), issued = [];
  const index = createAccountIndex(dict), auth = createFileAuth(home);
  const source = auth.read;
  auth.read = () => {
    calls.push('read');
    const bytes = source();
    if (bytes) issued.push(bytes);
    return bytes;
  };
  const replace = auth.replace;
  auth.replace = (old, next) => { calls.push(next ? 'replace' : 'clear'); replace(old, next); };
  const vault = {
    async probe(id, interactive) { calls.push('probe-' + interactive); return items.has(id); },
    async get(id, interactive) {
      calls.push('get-' + interactive);
      if (!items.has(id)) return null;
      const data = Buffer.from(items.get(id));
      issued.push(data);
      return data;
    },
    async write(id, bytes, replacing) {
      if (items.has(id) !== replacing) fail('vault');
      calls.push(replacing ? 'update' : 'add');
      zeroBuffer(items.get(id));
      items.set(id, Buffer.from(bytes));
    },
    async remove(id) { calls.push('remove'); zeroBuffer(items.get(id)); return items.delete(id); }
  };
  const app = { pid: '1001', path: [...APPS][0] };
  const desktop = {
    running,
    async current() { calls.push('current'); return desktop.running ? app : null; },
    async preferred() { return app.path; },
    async verify(path) { if (path !== app.path) fail('app'); return path; },
    async quit() { calls.push('quit'); desktop.running = false; },
    async launch() { calls.push('launch'); desktop.running = true; }
  };
  const adapters = { index, auth, vault, desktop };
  const manager = createAccounts(adapters);
  async function seed() {
    active('alice');
    const a = (await manager.run('save', { alias: '工作' })).accounts[0].id;
    active('bob');
    const b = (await manager.run('save', { alias: '个人' })).accounts[1].id;
    calls.length = 0;
    return { a, b };
  }
  return { home, file, dict, active, calls, items, issued, manager, seed, ...adapters, adapters };
}
