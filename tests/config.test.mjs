import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, writeFileSync, statSync, mkdirSync, readFileSync, renameSync, existsSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createStore, DEFAULTS, validatePatch, visibleSettings } from '../src/config.mjs';
import { createReporter, createStudio, watchAssets } from '../src/daemon.mjs';
import { inspectMedia, waifuXFolders } from '../src/media.mjs';
import { launchAgent } from '../cli.mjs';
import { mockVideo, workspace } from './fixtures.mjs';
import { BUNDLE_ID, CDP_PORT, KEYCHAIN_SERVICE, LABEL, LOG_PATH, MEDIA_PORT, ROOT } from '../src/constants.mjs';

test('settings are atomically replaced, private, and contain no renderer-provided path', t => {
  const dir = workspace(t), store = createStore(dir);
  assert.deepEqual(visibleSettings(store.get()), DEFAULTS);
  assert.deepEqual(readdirSync(dir), []);
  store.save({ opacity: 0, x: 0.5, y: 1 });
  store.save({ blur: 0, theme: 'glass' });
  assert.equal(createStore(dir).get().opacity, 0);
  assert.equal(statSync(join(dir, 'config.json')).mode & 0o777, 0o600);
  assert.deepEqual(readdirSync(dir), ['config.json']);
  assert.throws(() => store.save({ media: '/other/location' }));
  assert.throws(() => store.save({ backdrop: 'file' }));
  assert.ok(!('media' in visibleSettings(store.get())));
});

test('reject unknown keys, invalid numbers and malformed disk settings without replacing the last good state', t => {
  for (const patch of [null, [], { theme: 'custom' }, { blur: 25 }, { opacity: -1 },
    { opacity: NaN }, { density: 1.5 }, { particles: 1 }, { x: '0' }, { mediaPort: 1 },
    { cdpPort: 1 }, { pauseOnBlur: null }, { constructor: {} }, JSON.parse('{"__proto__":1}')]) {
    assert.throws(() => validatePatch(patch));
  }
  const dir = workspace(t), store = createStore(dir);
  store.save({ theme: 'glass' });
  const path = join(dir, 'config.json');
  for (const invalid of ['{', 'null', '{"media":"../../mock.mp4"}', '{"blur":"huge"}']) {
    writeFileSync(path, invalid);
    assert.throws(() => store.reload());
    assert.equal(store.get().theme, 'glass');
    assert.equal(readFileSync(path, 'utf8'), invalid);
  }
});

const mockService = () => ({
  listen: async () => {}, close: async () => {}, slice: async () => Buffer.from('fixture')
});

test('only known WaifuX source ids reach the picker, without leaking paths or changing the active background', async t => {
  const dir = workspace(t), store = createStore(join(dir, 'dict'));
  const media = join(dir, 'Library', 'Application Support', 'WaifuX', 'Media');
  const calls = [];
  const original = mockVideo(dir);
  store.save({ backdrop: 'file' }, original);
  const studio = createStudio({ store, service: mockService, locations: () => waifuXFolders(dir),
    picker: async (signal, folder) => { calls.push(folder); return null; } });
  assert.deepEqual(studio.snapshot().mediaSources, []);
  assert.equal(await studio.action('choose', {}), false);
  assert.deepEqual(calls, [undefined]);
  mkdirSync(media, { recursive: true });
  studio.reload();
  assert.deepEqual(studio.snapshot().mediaSources, ['waifux', 'videos']);
  assert.ok(!studio.expression().includes(dir));
  for (const payload of [{ path: media }, { source: media }, { source: '../Media' }, { source: 'covers' },
    { source: null }, { source: '' }, { source: ['videos'] }, { source: 'videos', path: media },
    { source: 'constructor' }, { source: '__proto__' }]) {
    await assert.rejects(studio.action('choose', payload), /invalid picker source/);
  }
  assert.equal(await studio.action('choose', { source: 'videos' }), false);
  assert.deepEqual(calls, [undefined, media]);
  renameSync(media, media + '-moved');
  await assert.rejects(studio.action('choose', { source: 'videos' }), /folder unavailable/);
  assert.deepEqual(calls, [undefined, media]);
  assert.equal(store.get().backdrop, 'file');
  assert.equal(store.get().media, original);
  studio.reload();
  assert.deepEqual(studio.snapshot().mediaSources, ['waifux']);
  await studio.close();
});

test('file picker is serialized, cancelled selection and stale contexts never change settings', async t => {
  const dir = workspace(t), store = createStore(dir);
  const file = inspectMedia(mockVideo(dir));
  let done, active = true;
  const studio = createStudio({ store, service: mockService, picker: () => new Promise(r => { done = r; }) });
  const first = studio.action('choose', {}, () => active);
  await assert.rejects(studio.action('choose', {}), /busy/);
  await assert.rejects(studio.action('forget', {}), /busy/);
  active = false;
  done(file);
  assert.equal(await first, false);
  const second = studio.action('choose', {});
  done(null);
  assert.equal(await second, false);
  assert.equal(studio.snapshot().file, null);
  assert.equal(existsSync(join(dir, 'config.json')), false);
  await studio.close();
});

test('changes propagate only once, and forgetting a background preserves the original', async t => {
  const dir = workspace(t), store = createStore(dir);
  const file = inspectMedia(mockVideo(dir, '演示 <test>.mp4'));
  let changes = 0;
  const studio = createStudio({ store, service: mockService, picker: async () => file, changed: () => changes++ });
  const data = await studio.action('choose', {});
  assert.equal(data.file.id, file.id);
  assert.ok(!JSON.stringify(data).includes(dir));
  assert.ok(!studio.expression().includes(dir));
  assert.equal(changes, 1);
  studio.reload();
  assert.equal(changes, 1);
  await assert.rejects(studio.action('slice', { mediaId: 'guessed', offset: 0 }));
  await assert.rejects(studio.action('patch', { path: '/mock' }));
  await assert.rejects(studio.action('start', {}));
  assert.equal(await studio.action('slice', { mediaId: file.id, offset: 0 }), Buffer.from('fixture').toString('base64'));
  await studio.action('forget', {});
  assert.equal(studio.snapshot().file, null);
  assert.equal(existsSync(file.path), true);
  assert.equal(changes, 2);
  await studio.close();
  await assert.rejects(studio.action('patch', { blur: 10 }), /ended/);
});

test('missing media is reported safely, restoring the file works after reload', t => {
  const dir = workspace(t), store = createStore(dir);
  const path = mockVideo(dir);
  store.save({ backdrop: 'file' }, path);
  unlinkSync(path);
  const studio = createStudio({ store, service: mockService });
  assert.equal(studio.snapshot().missing, true);
  assert.equal(studio.snapshot().file, null);
  mockVideo(dir);
  studio.reload();
  assert.equal(studio.snapshot().missing, false);
  assert.equal(studio.snapshot().file.name, 'media.mp4');
});

test('directory watchers detect atomic replacement and ignore unrelated metadata', async t => {
  const dir = workspace(t), seen = [];
  for (const name of ['src', 'dict']) mkdirSync(join(dir, name));
  const stop = watchAssets(dir, name => seen.push(name), () => seen.push('error'), 90);
  t.after(stop);
  writeFileSync(join(dir, 'dict', 'accounts.json'), '{}');
  writeFileSync(join(dir, 'dict', 'ignored.json'), '{}');
  writeFileSync(join(dir, 'src', 'unused.js'), '// ignored');
  writeFileSync(join(dir, 'src', 'new.tmp'), '// mock');
  renameSync(join(dir, 'src', 'new.tmp'), join(dir, 'src', 'injector.js'));
  await delay(440);
  assert.deepEqual(seen, ['src']);
  writeFileSync(join(dir, 'dict', 'config.json'), '{}');
  await delay(440);
  assert.deepEqual(seen, ['src', 'dict']);
});

test('fixed identifiers and optional launch agent do not start the app', () => {
  assert.equal(CDP_PORT, 9224);
  assert.equal(MEDIA_PORT, 9225);
  assert.equal(BUNDLE_ID, 'com.openai.codex');
  assert.equal(KEYCHAIN_SERVICE, 'codex-zh-studio-account');
  assert.equal(LABEL, 'com.codex.zh-studio');
  assert.ok(LOG_PATH.endsWith('/Library/Logs/codex-zh.log'));
  const plist = launchAgent();
  assert.ok(plist.includes(LABEL) && plist.includes(LOG_PATH));
  assert.ok(plist.includes('<key>WorkingDirectory</key><string>' + ROOT + '</string>'));
  assert.ok(plist.includes('<string>start</string>'));
  assert.doesNotMatch(plist, /ChatGPT\.app|Codex\.app|remote-debugging-port/);
});

test('foreground logging writes only status to a private file', t => {
  const dir = workspace(t), log = join(dir, 'logs', 'studio.log');
  const report = createReporter(log, false);
  report('online');
  report('offline');
  assert.match(readFileSync(log, 'utf8'), /Z online\n.*Z offline\n$/);
  assert.equal(statSync(log).mode & 0o777, 0o600);
});

test('stale settings, damaged JSON and an existing writer are never overwritten', t => {
  const dir = workspace(t);
  const a = createStore(dir), b = createStore(dir);
  a.save({ theme: 'paper' });
  assert.throws(() => b.save({ opacity: 42 }));
  assert.equal(createStore(dir).get().theme, 'paper');
  b.reload();
  b.save({ opacity: 42 });
  assert.equal(createStore(dir).get().theme, 'paper');
  const lock = join(dir, '.config.json.write.tmp');
  writeFileSync(lock, 'other writer');
  assert.throws(() => b.save({ opacity: 54 }));
  assert.equal(readFileSync(lock, 'utf8'), 'other writer');
  unlinkSync(lock);
  const path = join(dir, 'config.json');
  writeFileSync(path, '{broken');
  assert.throws(() => b.reload());
  assert.throws(() => b.save({ opacity: 54 }));
  assert.equal(readFileSync(path, 'utf8'), '{broken');
  assert.equal(existsSync(lock), false);
});

test('identical settings avoid replacement but still detect concurrent updates', t => {
  const dir = workspace(t), store = createStore(dir), path = join(dir, 'config.json');
  const current = store.save({opacity:74});
  const original = statSync(path);
  assert.equal(store.save({opacity:74}), current);
  assert.equal(statSync(path).ino, original.ino);
  createStore(dir).save({theme:'dark'});
  assert.throws(() => store.save({opacity:74}));
  assert.equal(createStore(dir).get().theme,'dark');
});

test('legacy language preference is ignored without rewriting other settings', async t => {
  const dir = workspace(t), path = join(dir, 'config.json');
  const previous = JSON.stringify({ theme: 'glass', language: 'zh', opacity: 72, x: 0.35 });
  writeFileSync(path, previous);
  const store = createStore(dir);
  const studio = createStudio({store, service: () => ({close(){}})});
  t.after(() => studio.close());
  studio.reload();
  assert.equal(readFileSync(path,'utf8'), previous);
  assert.equal(studio.snapshot().settings.theme,'glass');
  assert.equal(studio.snapshot().settings.x,0.35);
  assert.equal('language' in studio.snapshot().settings,false);
  await assert.rejects(studio.action('patch',{language:'en'}), /unknown setting/);
  await studio.action('patch',{opacity:75});
  const saved = JSON.parse(readFileSync(path,'utf8'));
  assert.equal(saved.theme,'glass');
  assert.equal(saved.opacity,75);
  assert.equal('language' in saved,false);
  assert.deepEqual(readdirSync(dir),['config.json']);
});

test('fixed UI actions never start a session scan without explicit request', async t => {
  const dir = workspace(t);
  let reads = 0, changed = 0;
  const tokens = { async read() { reads++; return { files: 0 }; } };
  const studio = createStudio({ store: createStore(dir), tokens, service: () => ({ close() {} }), changed: () => changed++ });
  await studio.action('patch', { theme: 'light', chatWidth: 1200, textSize: 18, codeSize: 14 });
  assert.equal(changed, 1);
  assert.equal(reads, 0);
  await assert.rejects(studio.action('tokens', { path: '/mock/sessions' }));
  assert.equal(reads, 0);
  assert.deepEqual(await studio.action('tokens', {}), { files: 0 });
  assert.equal(reads, 1);
  assert.ok(!('tokens' in studio.snapshot()));
  assert.equal(createStore(dir).get().chatWidth, 1200);
  for (const patch of [{ language: 'other' }, { codeSize: 9 }, { chatWidth: '80%' }, { textSize: -1 }]) {
    assert.throws(() => validatePatch(patch));
  }
  await studio.close();
});
