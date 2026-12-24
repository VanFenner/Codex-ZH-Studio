import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, symlinkSync, renameSync, readFileSync, mkdirSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { createServer, request } from 'node:http';
import { mockVideo, workspace } from './fixtures.mjs';
import { CHUNK, inspectMedia, mediaHandler, publicMedia, rangeFor, createMediaService,
  waifuXFolders, chooseMedia, PICK_FILE } from '../src/media.mjs';

test('WaifuX discovery strictly limits shortcuts to existing physical directories', t => {
  const dir = workspace(t);
  const base = join(dir, 'Library', 'Application Support', 'WaifuX');
  assert.deepEqual(waifuXFolders(dir), {});
  mkdirSync(join(base, 'Wallpapers'), { recursive: true });
  mkdirSync(join(base, 'Media'));
  mkdirSync(join(base, 'Cache'));
  writeFileSync(join(base, 'Covers'), 'mock');
  symlinkSync(dir, join(base, 'ScreenSaverMedia'));
  assert.deepEqual(waifuXFolders(dir), {
    waifux: base, wallpapers: join(base, 'Wallpapers'), videos: join(base, 'Media')
  });
  renameSync(base, base + '-saved');
  symlinkSync(base + '-saved', base);
  assert.deepEqual(waifuXFolders(dir), {});
});

test('native picker accepts a directory as a single argument, keeps validation and handles cancellation', async t => {
  const dir = workspace(t);
  const folder = join(dir, "图片和视频 ' 目录");
  mkdirSync(folder);
  const file = mockVideo(folder, '本地 4K.mp4');
  const signal = new AbortController().signal;
  const picker = async (bin, args, opts) => {
    assert.equal(bin, '/usr/bin/osascript');
    assert.deepEqual(args, ['-l', 'JavaScript', '-e', PICK_FILE, folder]);
    assert.equal(opts.signal, signal);
    return { stdout: file + '\n' };
  };
  assert.equal((await chooseMedia(signal, folder, picker)).name, '本地 4K.mp4');
  assert.equal(await chooseMedia(signal, undefined, async (bin, args) => {
    assert.deepEqual(args, ['-l', 'JavaScript', '-e', PICK_FILE]);
    return { stdout: '\n' };
  }), null);
  const webm = join(folder, 'mock.webm');
  writeFileSync(webm, Buffer.from([26, 69, 223, 163, ...Array(12).fill(0)]));
  assert.equal((await chooseMedia(signal, folder, async () => ({ stdout: webm }))).type, 'video/webm');
  writeFileSync(file, 'not a video');
  await assert.rejects(chooseMedia(signal, folder, picker), /signature/);
});

test('JXA maps a mock WaifuX directory to defaultLocation and keeps the default chooser path-free',
  { skip: process.platform !== 'darwin' }, t => {
    const dir = workspace(t);
    const folder = join(dir, 'Library', 'Application Support', 'WaifuX', 'Media');
    mkdirSync(folder, { recursive: true });
    const mock = PICK_FILE.replace('Application.currentApplication()', `({
      activate() { this.active = true; },
      chooseFile(options) {
        if (!this.active) throw Error("not activated");
        for (const type of ["public.image", "public.movie", "webm"]) {
          if (!options.ofType.includes(type)) throw Error("types");
        }
        if (!options.defaultLocation) return "system";
        if (options.defaultLocation.toString() !== argv[0]) throw Error("path");
        if (argv[1] === "cancel") throw {errorNumber: -128};
        return "folder";
      }
    })`);
    assert.ok(!mock.includes('Application.currentApplication'));
    const run = (...args) => execFileSync('/usr/bin/osascript', ['-l', 'JavaScript', '-e', mock, ...args],
      { cwd: dir, env: { HOME: dir, TMPDIR: dir, PATH: '/usr/bin:/bin' }, encoding: 'utf8', timeout: 5000 }).trim();
    assert.equal(run(), 'system');
    assert.equal(run(folder), 'folder');
    assert.equal(run(folder, 'cancel'), '');
  });

test('single range parser handles zero, suffix, clipping and malformed values', () => {
  assert.equal(rangeFor(undefined, 1000), null);
  assert.deepEqual(rangeFor('bytes=0-0', 1000), { start: 0, end: 0 });
  assert.deepEqual(rangeFor('bytes=1-4000', 1000), { start: 1, end: 999 });
  assert.deepEqual(rangeFor('bytes=-11', 1000), { start: 989, end: 999 });
  assert.deepEqual(rangeFor('bytes=-2000', 1000), { start: 0, end: 999 });
  assert.deepEqual(rangeFor('bytes=996-', 1000), { start: 996, end: 999 });
  for (const bad of ['bytes=-', 'bytes=-0', 'bytes=1000-', 'bytes=9-8', 'bytes=1-3,7-8',
    'kb=0-2', 'bytes=0-9007199254740992', 'invalid']) assert.equal(rangeFor(bad, 1000), false, bad);
  assert.equal(rangeFor('bytes=0-', 0), false);
});

test('only allow supported regular media files, never reveal their absolute paths', t => {
  const dir = workspace(t), good = mockVideo(dir);
  const file = inspectMedia(good);
  assert.equal(file.kind, 'video');
  assert.equal(file.size, 1024);
  assert.equal(inspectMedia(good, file), file);
  assert.equal('path' in publicMedia(file), false);
  assert.equal('fingerprint' in publicMedia(file), false);
  assert.equal(JSON.stringify(publicMedia(file)).includes(dir), false);
  const text = join(dir, 'text.png');
  writeFileSync(text, 'a sufficiently long plain string');
  assert.throws(() => inspectMedia(text));
  const link = join(dir, 'alias.mp4');
  symlinkSync(good, link);
  assert.throws(() => inspectMedia(link));
  assert.throws(() => inspectMedia(mockVideo(dir, 'other.json')));
  assert.throws(() => inspectMedia(mockVideo(dir, 'other.svg')));
  assert.throws(() => inspectMedia(dir));
});

async function fixture(t) {
  const dir = workspace(t), source = mockVideo(dir);
  const file = inspectMedia(source);
  const socketPath = join(dir, 'm.sock');
  const host = '127.0.0.1:9225';
  const server = createServer(mediaHandler({ current: () => file, bearer: 'mock-only',
    status: () => ({ running: true }) }));
  await new Promise((resolve, reject) => server.once('error', reject).listen(socketPath, resolve));
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  function read(headers = {}, method = 'GET', path = '/v1/media/' + file.id) {
    return new Promise((resolve, reject) => {
      const req = request({
        socketPath, method, path, agent: false,
        headers: { host, authorization: 'Bearer mock-only', ...headers }
      }, response => {
        const parts = [];
        response.on('data', chunk => parts.push(chunk));
        response.on('error', reject);
        response.on('end', () => resolve({
          code: response.statusCode, headers: response.headers, bytes: Buffer.concat(parts)
        }));
      });
      req.on('error', reject);
      req.end();
    });
  }
  return { read, file, source, dir };
}

test('mock Unix HTTP service returns full, partial, HEAD and 416 responses', async t => {
  const { read, source } = await fixture(t);
  const full = await read();
  assert.equal(full.code, 200);
  assert.equal(full.headers['content-type'], 'video/mp4');
  assert.equal(full.headers['cache-control'], 'no-store');
  assert.equal(full.headers['access-control-allow-origin'], undefined);
  assert.deepEqual(full.bytes, readFileSync(source));
  const range = await read({ range: 'bytes=4-7' });
  assert.equal(range.code, 206);
  assert.equal(range.headers['content-range'], 'bytes 4-7/1024');
  assert.equal(range.headers['content-length'], '4');
  assert.equal(range.bytes.toString(), 'ftyp');
  const head = await read({ range: 'bytes=-13' }, 'HEAD');
  assert.equal(head.code, 206);
  assert.equal(head.headers['content-length'], '13');
  assert.equal(head.bytes.length, 0);
  const bad = await read({ range: 'bytes=5000-' });
  assert.equal(bad.code, 416);
  assert.equal(bad.headers['content-range'], 'bytes */1024');
  const health = await read({}, 'GET', '/v1/status');
  assert.deepEqual(JSON.parse(health.bytes.toString()), { running: true });
});

test('loopback service rejects origin, wrong host, invalid capability, writes and guessed paths', async t => {
  const { read } = await fixture(t);
  for (const headers of [{ origin: 'null' }, { origin: 'app://-' },
    { host: 'example.invalid:9225' }, { authorization: '' }, { authorization: 'Bearer mock-nope' }]) {
    assert.equal((await read(headers)).code, 403);
  }
  assert.equal((await read({}, 'POST')).code, 405);
  for (const p of ['/v1/media/../fixture', '/v1/media?path=sample.mp4', '/v1/media/guess', '/accounts']) {
    assert.equal((await read({}, 'GET', p)).code, 404);
  }
});

test('a replaced file cannot reuse the previous capability', async t => {
  const { read, dir, source } = await fixture(t);
  renameSync(mockVideo(dir, 'replacement.mp4'), source);
  assert.equal((await read()).code, 409);
});

test('stream slices are capped and stop when the selected file changes', async t => {
  const dir = workspace(t);
  let current = inspectMedia(mockVideo(dir));
  const file = current;
  const api = createMediaService({ current: () => current, socketPath: join(dir, 'slice.sock') });
  await api.listen();
  try {
    assert.equal((await api.slice(file, 4, 4)).toString(), 'ftyp');
    assert.equal((await api.slice(file, 1020)).length, 4);
    for (const args of [[0, CHUNK + 1], [0, -1], [-1], [1024], [0.1]]) {
      assert.throws(() => api.slice(file, ...args));
    }
    current = null;
    await assert.rejects(api.slice(file, 0), /changed/);
  } finally { await api.close(); }
});
