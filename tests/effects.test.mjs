import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { runInNewContext } from 'node:vm';
import { createStore, DEFAULTS, validatePatch } from '../src/config.mjs';
import { createStudio } from '../src/daemon.mjs';
import { workspace } from './fixtures.mjs';

test('legacy settings and saved scenes keep glow and opt out of pointer effects until selected', async t => {
  const dir = workspace(t);
  writeFileSync(join(dir, 'config.json'), JSON.stringify({ particles: true, density: 56 }));
  const store = createStore(dir);
  assert.equal(store.get().effect, 'glow');
  assert.equal(store.get().clickEffect, 'off');
  assert.equal(store.get().pointerTrail, false);
  assert.equal(store.get().powerMode, 'normal');
  const studio = createStudio({ store, service: () => ({ close() {} }) });
  t.after(() => studio.close());
  const options = { effect: 'sakura', clickEffect: 'ripple', fxSpeed: 65, fxSize: 130,
    fxOpacity: 75, pointerTrail: true, powerMode: 'eco' };
  await studio.action('patch', options);
  const saved = await studio.action('library', { op: 'saveLook', name: '花雨' });
  await studio.action('patch', { effect: 'snow', clickEffect: 'off', powerMode: 'still', pointerTrail: false });
  await studio.action('library', { op: 'applyLook', id: saved.library.looks[0].id });
  const restored = createStore(dir).get();
  for (const [field, value] of Object.entries(options)) assert.equal(restored[field], value);
});

test('effect choices are allowlisted and settings reject unbounded or foreign input', () => {
  for (const effect of ['glow', 'sakura', 'snow', 'stardust', 'meteor']) assert.equal(validatePatch({ effect }).effect, effect);
  for (const clickEffect of ['off', 'ripple', 'fireworks']) assert.equal(validatePatch({ clickEffect }).clickEffect, clickEffect);
  for (const patch of [{ effect: 'external' }, { clickEffect: 'click' }, { pointerTrail: 1 }, { fxSize: 0 },
    { fxSpeed: 24 }, { fxSpeed: 201 }, { fxOpacity: 110 }, { fxOpacity: 0 }, { fxSize: 100.2 },
    { powerMode: 'auto' }, { pointerX: 5 }, { cursorLog: true }]) assert.throws(() => validatePatch(patch));
});

test('normal, low-power, still and reduced motion have bounded rendering budgets', () => {
  const src = readFileSync(new URL('../src/effects.js', import.meta.url), 'utf8');
  const policy = runInNewContext(src + '\nstudioFxPolicy');
  const config = { ...DEFAULTS, particles: true, density: 100, pointerTrail: true };
  const normal = policy(config, false);
  assert.equal(normal.count, 100);
  assert.equal(normal.scale, 1);
  assert.equal(normal.idleMs, 45000);
  const eco = policy({ ...config, powerMode: 'eco' }, false);
  assert.equal(eco.fps, 15);
  assert.equal(eco.idleMs, 15000);
  assert.ok(eco.scale <= 0.65 && eco.count <= 32);
  for (const disabled of [policy(config, true), policy({ ...config, powerMode: 'still' }, false)]) {
    assert.equal(disabled.count, 0);
    assert.equal(disabled.interactive, false);
  }
  assert.equal(policy({ ...config, particles: false }, false).interactive, true);
});

function fakeWindow() {
  let now = 0, number = 0, focused = true, playbackChecks = 0;
  const jobs = new Map(), handlers = new Map(), controller = new AbortController();
  function schedule(fn, ms) { jobs.set(++number, { fn, at: now + ms }); return number; }
  function advance(ms) {
    const until = now + ms;
    let steps = 0;
    while (jobs.size) {
      const [id, next] = [...jobs].sort((a, b) => a[1].at - b[1].at)[0];
      if (next.at > until) break;
      assert.ok(++steps < 10000, 'unexpected busy loop');
      now = next.at;
      jobs.delete(id);
      next.fn(now);
    }
    now = until;
  }
  const window = {}, document = { hidden: false, hasFocus: () => focused };
  const listen = (target, type, fn) => {
    if (target === window || target === document) handlers.set(type, fn);
    controller.signal.addEventListener('abort', () => handlers.delete(type), { once: true });
  };
  const layer = () => {
    const state = { width: 0, height: 0, paints: 0 };
    const context = new Proxy({ clearRect() { state.paints++; } },
      { get(target, key) { return target[key] ?? (() => {}); } });
    return Object.assign(state, { getContext: () => context });
  };
  const canvas = layer(), cursor = layer();
  const source = readFileSync(new URL('../src/effects.js', import.meta.url), 'utf8');
  const mount = runInNewContext(source + '\nmountStudioEffects', {
    window, document, performance: { now: () => now }, innerWidth: 1600, innerHeight: 900,
    requestAnimationFrame: fn => schedule(fn, 1000 / 60), cancelAnimationFrame: id => jobs.delete(id),
    setTimeout: schedule, clearTimeout: id => jobs.delete(id)
  });
  const effects = mount({ shell: { dataset: { mode: 'dark' } }, host: {}, canvas, cursor,
    signal: controller.signal, listen, reduced: { matches: false }, playback: () => playbackChecks++ });
  function emit(name, params = {}) {
    handlers.get(name)?.({ target: {}, isTrusted: true, clientX: 10, clientY: 12, buttons: 0, button: 0, detail: 1, ...params });
  }
  return { effects, canvas, cursor, advance, jobs, controller, emit, document,
    checks: () => playbackChecks, focus(value) { focused = value; emit(value ? 'focus' : 'blur'); } };
}

test('low power goes idle precisely after 15s, wakes on input and always pauses when unfocused', () => {
  const f = fakeWindow();
  const settings = { ...DEFAULTS, powerMode: 'eco', particles: true, pauseOnBlur: false };
  f.effects.update(settings, false);
  assert.equal(f.canvas.width, 1000);
  f.advance(10000);
  assert.ok(f.canvas.paints > 80 && f.canvas.paints <= 151);
  f.emit('pointermove');
  f.advance(14999);
  assert.equal(f.effects.canPlay(), true, 'timeout follows the latest activity');
  f.advance(1);
  assert.equal(f.effects.canPlay(), false);
  assert.equal(f.checks(), 1);
  assert.equal(f.jobs.size, 0);
  const frozen = f.canvas.paints;
  f.advance(60000);
  assert.equal(f.canvas.paints, frozen);
  f.emit('wheel');
  assert.equal(f.effects.canPlay(), true);
  assert.equal(f.checks(), 2);
  f.advance(100);
  assert.ok(f.canvas.paints > frozen);
  f.focus(false);
  assert.equal(f.effects.canPlay(), false);
  assert.equal(f.jobs.size, 0);
  f.focus(true);
  assert.equal(f.effects.canPlay(), true);
  f.controller.abort();
  assert.equal(f.jobs.size, 0);
  assert.equal(f.canvas.width, 0);
  assert.equal(f.cursor.width, 0);
});

test('normal mode idles particles at 45s without pausing video, keeps just one clock and discards hidden effects', () => {
  const f = fakeWindow();
  const opt = { ...DEFAULTS, particles: true, clickEffect: 'ripple' };
  for (let i = 0; i < 50; i++) f.effects.update(opt, false);
  assert.equal(f.jobs.size, 2, 'one paint and one idle timer');
  f.advance(45001);
  assert.equal(f.jobs.size, 0);
  assert.equal(f.effects.canPlay(), true);
  assert.ok(f.canvas.paints > 800 && f.canvas.paints <= 1351);
  f.emit('click');
  f.advance(50);
  assert.ok(f.cursor.paints > 0);
  f.document.hidden = true;
  f.emit('visibilitychange');
  assert.equal(f.jobs.size, 0);
  assert.equal(f.effects.canPlay(), false);
  assert.equal(f.cursor.width, 0);
  f.document.hidden = false;
  f.emit('visibilitychange');
  f.effects.update(opt, true);
  assert.equal(f.jobs.size, 0);
  f.effects.update(opt, false);
  f.advance(20);
  assert.equal(f.effects.canPlay(), true);
  f.controller.abort();
  assert.equal(f.jobs.size, 0);
});

test('pointer-only effects allocate on demand, ignore drag and synthetic input, and release after the last particle', () => {
  const f = fakeWindow();
  const opt = { ...DEFAULTS, pointerTrail: true, clickEffect: 'fireworks' };
  assert.equal(f.effects.update(opt, false), false);
  f.emit('click', { isTrusted: false });
  f.emit('pointermove', { buttons: 1 });
  f.emit('click', { target: { closest: () => true } });
  f.emit('click', { detail: 0 });
  assert.equal(f.jobs.size, 0);
  assert.equal(f.cursor.width, 0);
  for (let i = 0; i < 50; ++i) f.emit('click');
  assert.equal(f.jobs.size, 1);
  f.advance(200);
  assert.ok(f.cursor.paints > 0);
  f.advance(800);
  assert.equal(f.jobs.size, 0);
  assert.equal(f.cursor.width, 0);
  f.emit('pointermove');
  f.advance(30);
  assert.ok(f.cursor.width > 0);
  f.effects.update({ ...opt, powerMode: 'still' }, false);
  assert.equal(f.cursor.width, 0);
  assert.equal(f.effects.canPlay(), false);
  assert.equal(f.jobs.size, 0);
  f.controller.abort();
  f.emit('click');
  assert.equal(f.jobs.size, 0);
});

test('applying a legacy look resets newer mouse effects but preserves dock position', async t => {
  const dir = workspace(t);
  const store = createStore(dir);
  const id = '331f7bc9-1203-4715-a73f-037de9361a3b';
  writeFileSync(join(dir, 'library.json'), JSON.stringify({ version: 1, folders: [], files: [], favorites: [], recent: [],
    looks: [{ id, name: '旧设置', settings: { theme: 'glass', particles: true, backdrop: 'tide' }, media: null }] }),
  { mode: 0o600 });
  store.save({ clickEffect: 'fireworks', pointerTrail: true, effect: 'snow', x: 0.7 });
  const studio = createStudio({ store, service: () => ({ close() {} }) });
  t.after(() => studio.close());
  await studio.action('library', { op: 'applyLook', id });
  assert.equal(store.get().theme, 'glass');
  assert.equal(store.get().particles, true);
  assert.equal(store.get().effect, 'glow');
  assert.equal(store.get().pointerTrail, false);
  assert.equal(store.get().clickEffect, 'off');
  assert.equal(store.get().x, 0.7);
});

test('glass input defaults are translucent and explicit masks are absolute even for clear and adaptive', t => {
  const dir=workspace(t);
  const palette=runInNewContext(readFileSync(new URL('../src/appearance.js',import.meta.url),'utf8')+'\nstudioPalette');
  writeFileSync(join(dir,'config.json'), JSON.stringify({theme:'glass',inputMask:100}));
  const store=createStore(dir);
  assert.equal(palette(store.get(),true,1).inputMask,82);
  for (const theme of ['glass','daylight','galaxy','clear']) {
    for (const backdrop of ['none','tide','file']) {
      const base={...DEFAULTS,theme,backdrop,adaptive:true};
      assert.equal(palette(base,false,1).inputMask,theme==='clear'?40:82);
      assert.equal(palette({...base,inputMask:58},false,1).inputMask,58);
      assert.equal(palette({...base,inputMaskExplicit:true,inputMask:100},false,1).inputMask,100);
    }
  }
  store.save({inputMask:100,inputMaskExplicit:true});
  assert.equal(palette(createStore(dir).get(),true,1).inputMask,100);
  assert.equal(palette(DEFAULTS,true).inputMask,100);
});
