import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, renameSync, statSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createStore, validatePatch } from '../src/config.mjs';
import { createStudio } from '../src/daemon.mjs';
import { inspectMedia, waifuXFolders } from '../src/media.mjs';
import { IMPORT_MEDIA, importMedia, thumbnail } from '../src/preview-media.mjs';
import { workspace, mockVideo } from './fixtures.mjs';

function setup(t) {
  const home = realpathSync(workspace(t)), dir = join(home, 'dict');
  const base = join(home, 'Library', 'Application Support', 'WaifuX');
  const media = join(base, 'Media'), gallery = join(home, '另一个目录');
  for (const path of [media, gallery]) mkdirSync(path, { recursive: true });
  const db = join(dir, 'library.json');
  const calls = [], state = { selected: [], previews: 0, scans: 0 };
  function start() {
    const store = createStore(dir);
    const studio = createStudio({
      store, locations: () => { state.scans++; return waifuXFolders(home); },
      service: () => ({ close() {} }),
      picker: async () => inspectMedia(state.selected[0]),
      importPicker: async op => { calls.push(op); return state.selected; },
      previewImage: async file => { state.previews++; return 'JPEG:' + file.name; }
    });
    t.after(() => studio.close());
    const send = (op, args, active) => studio.action('library', { op, ...args }, active);
    return { store, studio, send };
  }
  return { home, media, dir, gallery, db, calls, state, start, ...start() };
}

test('WaifuX requires explicit binding, paginates, masks paths, skips hidden, nested, linked and unsupported items', async t => {
  const f = setup(t);
  const { media, gallery, send, studio, home, db } = f;
  mkdirSync(join(media, 'nested'));
  for (let i = 0; i < 10; i++) mockVideo(media, i + '.mp4');
  mockVideo(media, '.hidden.mp4');
  mockVideo(media, 'other.bmp');
  mockVideo(join(media, 'nested'));
  symlinkSync(mockVideo(gallery), join(media, 'linked.mp4'));
  assert.equal((await send('page')).total, 0);
  assert.equal(existsSync(db), false);
  await send('waifux');
  const first = await send('page', { filter: 'video', page: 0 }), second = await send('page', { page: 1 });
  assert.equal(first.total, 10);
  assert.equal(first.items.length, 6);
  assert.equal(second.items.length, 4);
  assert.equal((await send('page', { filter: 'image' })).total, 0);
  assert.ok(!JSON.stringify([first, second, studio.snapshot()]).includes(home));
  assert.equal(statSync(db).mode & 0o777, 0o600);
  assert.equal(f.state.previews, 0, 'listing does not decode any media');
  const { id } = first.items[0];
  assert.equal(await send('thumb', { id }), 'JPEG:0.mp4');
  await send('thumb', { id });
  assert.equal(f.state.previews, 1);
  await send('select', { id });
  assert.equal(studio.snapshot().file.name, '0.mp4');
  assert.ok(!studio.expression().includes(home));
  for (const [op, input] of [['select', { id: join(media, '2.mp4') }], ['page', { path: media }],
    ['folder', { path: gallery }], ['files', { files: [] }], ['waifux', { source: home }],
    ['page', { filter: 'parent' }], ['page', { page: -1 }], ['thumb', { id: '../' }],
    ['favorite', { id: 'unknown', value: true }], ['saveLook', { name: 'abc', media: home }]]) {
    await assert.rejects(send(op, input));
  }
  assert.equal(f.calls.length, 0);
  assert.equal(studio.snapshot().file.name, '0.mp4');
});

test('catalog persists favorites, recent order, next/previous, random without repeats and folder removal', async t => {
  const { start, send, media, gallery, state } = setup(t);
  for (const name of ['A.mp4', 'B.mp4', 'C.mp4']) mockVideo(media, name);
  const other = mockVideo(gallery, 'D.mp4');
  await send('waifux');
  state.selected = [other, other];
  await send('files');
  const all = await send('page');
  assert.equal(all.total, 4);
  const id = all.items[0].id;
  await send('select', { id });
  await send('favorite', { value: true });
  assert.equal((await send('step', { direction: 'previous' })).file.name, 'D.mp4');
  assert.equal((await send('step', { direction: 'next' })).file.name, 'A.mp4');
  assert.equal((await send('step', { direction: 'next' })).file.name, 'B.mp4');
  const again = start();
  const favorite = await again.send('page', { filter: 'favorite' });
  assert.deepEqual(favorite.items.map(i => i.name), ['A.mp4']);
  assert.deepEqual((await again.send('page', { filter: 'recent' })).items.map(i => i.name), ['B.mp4', 'A.mp4', 'D.mp4']);
  assert.notEqual((await again.send('step', { direction: 'random' })).file.name, 'B.mp4');
  await assert.rejects(again.send('select', { id }), 'session ids must not persist');
  const picked = (await again.send('page')).items.find(i => i.name === 'D.mp4');
  await again.send('select', { id: picked.id });
  const folder = again.studio.snapshot().library.folders.find(i => i.name === 'Media');
  await again.send('unbind', { id: folder.id });
  assert.equal((await again.send('page')).total, 1);
  assert.ok(existsSync(join(media, 'A.mp4')));
});

test('expired picks and swapped files or directories cannot grant access or replace the active file', async t => {
  const f = setup(t);
  const { gallery, media, state, send, db, studio } = f;
  const src = mockVideo(gallery, 'sample.mp4');
  const target = mockVideo(media, 'target.mp4');
  let active = true;
  state.selected = [gallery];
  const picking = send('folder', {}, () => active);
  active = false;
  await assert.rejects(picking);
  assert.equal(existsSync(db), false);
  await send('folder');
  const { id } = (await send('page')).items[0];
  unlinkSync(src);
  symlinkSync(target, src);
  await assert.rejects(send('thumb', { id }));
  await assert.rejects(send('select', { id }));
  renameSync(gallery, gallery + '-old');
  mkdirSync(gallery);
  mockVideo(gallery, 'sample.mp4');
  await assert.rejects(send('select', { id }));
  const scan = await send('page', { rescan: true });
  assert.equal(scan.skipped, 1);
  assert.equal(scan.total, 0);
  assert.equal(studio.snapshot().file, null);
  assert.equal(state.previews, 0);
});

test('explicit retry reopens the same path and file recovery follows the selected item only', async t => {
  const { gallery, state, studio, store } = setup(t);
  const src = mockVideo(gallery);
  state.selected = [src];
  const original = await studio.action('choose', {});
  await assert.rejects(studio.action('retry', { path: src }));
  const retry = await studio.action('retry', {});
  assert.notEqual(original.file.id, retry.file.id);
  unlinkSync(src);
  studio.checkMedia();
  assert.equal(studio.snapshot().missing, true);
  await assert.rejects(studio.action('retry', {}));
  assert.equal(store.get().media, src);
  mockVideo(gallery);
  studio.checkMedia();
  assert.equal(studio.snapshot().missing, false);
  assert.notEqual(studio.snapshot().file.id, retry.file.id);
  await studio.action('forget', {});
  studio.checkMedia();
  assert.equal(studio.snapshot().file, null);
  assert.equal(existsSync(src), true);
});

test('appearance presets restore wallpaper and settings, preserve dock coordinates and refuse missing files', async t => {
  const { home, gallery, state, studio, store, send } = setup(t);
  const path = mockVideo(gallery);
  state.selected = [path];
  await studio.action('choose', {});
  const look = { theme: 'galaxy', brightness: 72, shadow: 25, sidebarMask: 20, speed: 75 };
  await studio.action('patch', look);
  const saved = await send('saveLook', { name: '星空 1' });
  assert.ok(!JSON.stringify(saved).includes(home));
  const { id } = saved.library.looks[0];
  await assert.rejects(send('saveLook', { name: '星空 1' }));
  await assert.rejects(send('saveLook', { name: '<markup>' }));
  await studio.action('patch', { theme: 'paper', backdrop: 'tide', x: 0.6 });
  const restored = await send('applyLook', { id });
  for (const [key, value] of Object.entries(look)) assert.equal(restored.settings[key], value);
  assert.equal(restored.settings.x, 0.6);
  assert.equal(store.get().media, path);
  await studio.action('patch', { backdrop: 'night' });
  unlinkSync(path);
  await assert.rejects(send('applyLook', { id }));
  assert.equal(store.get().backdrop, 'night');
  await send('deleteLook', { id });
  assert.equal(studio.snapshot().library.looks.length, 0);
});

test('appearance settings cannot carry CSS, invalid ranges or library paths', () => {
  for (const patch of [{ chatMask: -1 }, { inputMask: 25 }, { headerMask: 101 }, { baseColor: '#bbb' },
    { textColor: '#fff;url(x)' }, { shadow: 1.1 }, { rotation: 1 }, { speed: 300 }, { adaptive: 1 },
    { library: {} }, { files: [] }, { backdrop: 'url' }, { glassBlur: 41 }, { saturation: 151 }]) {
    assert.throws(() => validatePatch(patch));
  }
});

test('unsafe or corrupted libraries are not followed or silently overwritten', async t => {
  for (const mode of ['symlink', 'permissions', 'broken']) {
    const { db, gallery, start, dir } = setup(t);
    mkdirSync(dir, { recursive: true });
    const path = join(gallery, 'untouched');
    writeFileSync(path, 'mock');
    if (mode === 'symlink') symlinkSync(path, db);
    else { writeFileSync(db, 'invalid'); chmodSync(db, mode === 'permissions' ? 0o644 : 0o600); }
    const { studio, send } = start();
    assert.equal(studio.snapshot().library.damaged, true);
    await assert.rejects(send('waifux'));
    assert.equal(readFileSync(path, 'utf8'), 'mock');
    assert.equal(readFileSync(db, 'utf8'), mode === 'symlink' ? 'mock' : 'invalid');
    assert.equal((await studio.action('patch', { theme: 'paper' })).settings.theme, 'paper');
  }
});

test('the native import picker carries no renderer paths and allows cancellation or Unicode file names', async t => {
  const home = workspace(t);
  const path = join(home, '风 景.mp4');
  for (const op of ['folder', 'files']) {
    const selected = await importMedia(op, undefined, async (bin, args) => {
      assert.equal(bin, '/usr/bin/osascript');
      assert.deepEqual(args, ['-l', 'JavaScript', '-e', IMPORT_MEDIA, op]);
      return { stdout: JSON.stringify([path]) };
    });
    assert.deepEqual(selected, [path]);
    assert.deepEqual(await importMedia(op, undefined, async () => ({ stdout: '[]' })), []);
  }
  await assert.rejects(importMedia('other', undefined, () => assert.fail('unexpected picker')));
  assert.match(IMPORT_MEDIA, /multipleSelectionsAllowed:true/);
});

test('directory changes are discovered on demand and revoked grants stop in-flight thumbnails', async t => {
  const { state, gallery, send, store, home } = setup(t);
  state.selected = [gallery];
  await send('folder');
  assert.equal((await send('page')).total, 0);
  mockVideo(gallery, 'new.mp4');
  assert.equal((await send('page')).total, 1);
  const gate = Promise.withResolvers();
  const instance = createStudio({ store, service: () => ({ close() {} }),
    previewImage: () => gate.promise });
  t.after(() => instance.close());
  const page = await instance.action('library', { op: 'page' });
  const future = instance.action('library', { op: 'thumb', id: page.items[0].id });
  const { id } = instance.snapshot().library.folders[0];
  await instance.action('library', { op: 'unbind', id });
  gate.resolve('mock preview');
  assert.equal(await future, null);
  assert.equal((await instance.action('library', { op: 'page' })).total, 0);
  assert.ok(!instance.expression().includes(home));
});

test('native preview transmits the selected path only on its private input stream', async t => {
  const path = mockVideo(realpathSync(workspace(t)), 'private.mp4');
  let input;
  const result = await thumbnail(inspectMedia(path), undefined, (bin, args) => {
    assert.equal(bin, '/usr/bin/osascript');
    assert.ok(!args.join(' ').includes(path));
    const job = Promise.resolve({ stdout: '/9j/AAAA' });
    job.child = { stdin: { on() {}, end(value) { input = JSON.parse(value); } } };
    return job;
  });
  assert.equal(result, '/9j/AAAA');
  assert.deepEqual(input, [path, 'video']);
});

test('a video can fall back to its matching image only in an approved Covers folder', async t => {
  const { home, media, store, state } = setup(t);
  const covers = join(home, 'Library', 'Application Support', 'WaifuX', 'Covers');
  mkdirSync(covers);
  mockVideo(media, 'ocean.mp4');
  writeFileSync(join(covers, 'ocean.png'), Buffer.from([137,80,78,71,13,10,26,10,...Array(12).fill(0)]));
  const instance = createStudio({ store, service: () => ({ close() {} }), locations: () => waifuXFolders(home),
    importPicker: async () => state.selected, previewImage: async file => file.kind === 'image' ? 'cover' : null });
  t.after(() => instance.close());
  const send = (op, args) => instance.action('library', { op, ...args });
  state.selected = [media];
  await send('folder');
  const cover = async () => send('thumb', { id: (await send('page', { filter: 'video' })).items[0].id });
  assert.equal(await cover(), null);
  await send('waifux');
  assert.equal(await cover(), 'cover');
});

test('a stale catalog refuses to overwrite another instance or damaged content and can reload after repair', async t => {
  const dir = workspace(t), store = createStore(dir);
  const { createLibrary } = await import('../src/library.mjs');
  const a = createLibrary({store}), b = createLibrary({store});
  const path = join(dir,'library.json');
  a.remember(join(dir,'a.jpg'), true);
  const first = readFileSync(path);
  assert.throws(() => b.remember(join(dir,'b.jpg'), true));
  assert.deepEqual(readFileSync(path), first);
  b.reload();
  b.remember(join(dir,'b.jpg'), true);
  const good = readFileSync(path);
  assert.equal(JSON.parse(good).files.length, 2);
  writeFileSync(path, '{invalid');
  assert.throws(() => b.remember(join(dir,'c.jpg'), true));
  b.reload();
  assert.equal(b.overview().damaged, true);
  assert.throws(() => b.forget(join(dir,'b.jpg')));
  assert.equal(readFileSync(path,'utf8'), '{invalid');
  writeFileSync(path, good);
  b.reload();
  assert.equal(b.overview().damaged, false);
  assert.equal(b.unchanged(), true);
});

test('ordered stepping passes a long run of unreadable files and still respects filters and cancellation', async t => {
  const f = setup(t);
  const a = mockVideo(f.media, '000.mp4');
  for (let i = 1; i <= 65; i++) writeFileSync(join(f.media, i + '.mp4'), 'unavailable');
  const b = mockVideo(f.media, '099.mp4');
  await f.send('waifux');
  const first = (await f.send('page')).items.find(i => i.name === '000.mp4');
  await f.send('select', { id: first.id });
  assert.equal(f.store.get().media, a);
  const next = () => f.send('step', { direction: 'next', filter: 'video' });
  await next();
  assert.equal(f.store.get().media, b);
  await f.send('step', { direction: 'previous', filter: 'video' });
  assert.equal(f.store.get().media, a);
  let live = true;
  const cancelled = f.send('step', { direction: 'next', filter: 'video' }, () => live);
  setImmediate(() => { live = false; });
  assert.equal(await cancelled, false);
  assert.equal(f.store.get().media, a);
  await assert.rejects(f.send('step', { direction: 'next', filter: 'image' }));
});

test('simultaneous thumbnail requests share decodes and queue other tiles instead of dropping them', async t => {
  const f = setup(t);
  for (let i = 1; i <= 5; i++) mockVideo(f.media, i + '.mp4');
  await f.send('waifux');
  const gate = Promise.withResolvers();
  let pending = 0, peak = 0, count = 0;
  const studio = createStudio({ store:f.store, service: () => ({ close() {} }),
    async previewImage(file) {
      pending++; peak = Math.max(peak, pending); count++;
      await gate.promise;
      pending--;
      return 'cover-' + file.name;
    } });
  t.after(() => studio.close());
  const {items} = await studio.action('library', {op:'page'});
  const load = index => studio.action('library', {op:'thumb',id:items[index].id});
  const order = [0, 0, 1, 2, 3, 4];
  const work = Promise.all(order.map(load));
  gate.resolve();
  assert.deepEqual(await work, order.map(n => 'cover-' + items[n].name));
  assert.equal(count, 5);
  assert.equal(peak, 2);
});

test('a waiting thumbnail checks its grant again before starting the decoder', async t => {
  const f = setup(t);
  for (let i = 0; i < 3; i++) mockVideo(f.media, i + '.mp4');
  f.state.selected = [f.media];
  await f.send('folder');
  let decodes = 0;
  const gate = Promise.withResolvers();
  const studio = createStudio({store:f.store, service:()=>({close(){}}),
    previewImage:async()=>{decodes++; await gate.promise;return 'mock';}});
  t.after(()=>studio.close());
  const { items } = await studio.action('library',{op:'page'});
  const work = Promise.all(items.map(({id})=>studio.action('library',{op:'thumb',id})));
  await studio.action('library',{op:'unbind',id:studio.snapshot().library.folders[0].id});
  gate.resolve();
  assert.deepEqual(await work,[null,null,null]);
  assert.equal(decodes,2);
});

test('same-file selection and same-file looks preserve the current media instance until the file changes', async t => {
  const f = setup(t);
  const path = mockVideo(f.media,'active.mp4');
  await f.send('waifux');
  const {id} = (await f.send('page')).items[0];
  await f.send('select',{id});
  const live = f.studio.media();
  const look = (await f.send('saveLook',{name:'原画'})).library.looks[0];
  await f.send('select',{id});
  assert.strictEqual(f.studio.media(),live);
  await f.send('applyLook',{id:look.id});
  assert.strictEqual(f.studio.media(),live);
  writeFileSync(path, Buffer.concat([readFileSync(path),Buffer.alloc(2)]));
  await f.send('applyLook',{id:look.id});
  assert.notEqual(f.studio.media().id,live.id);
});

test('dropping a direct entry preserves favorites and recent only while a folder or current selection retains it', async t => {
  for (const source of ['folder','current','none','offline']) {
    const f=setup(t);
    const a=mockVideo(f.gallery,'A.mp4'), b=mockVideo(f.gallery,'B.mp4');
    f.state.selected=[a,b];
    await f.send('files');
    if(source==='folder' || source==='offline'){ f.state.selected=[f.gallery]; await f.send('folder'); }
    const [{id},other]=(await f.send('page')).items;
    await f.send('select',{id});
    await f.send('favorite',{id,value:true});
    if(source!=='current') await f.send('select',{id:other.id});
    if(source==='offline') renameSync(f.gallery,f.gallery+'-offline');
    await f.send('drop',{id});
    if(source==='offline') renameSync(f.gallery+'-offline',f.gallery);
    const db=JSON.parse(readFileSync(f.db,'utf8'));
    assert.equal(db.files.includes(a),false);
    for(const key of ['favorites','recent']) assert.equal(db[key].includes(a),source!=='none',source+' '+key);
    assert.ok(existsSync(a));
  }
});
