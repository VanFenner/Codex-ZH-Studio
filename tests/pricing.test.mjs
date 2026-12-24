import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync, readFileSync, statSync, symlinkSync, unlinkSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { workspace } from './fixtures.mjs';
import { officialRate, newQuote, addRequest } from '../src/pricing.mjs';
import { createStore } from '../src/config.mjs';
import { createStudio } from '../src/daemon.mjs';
import { createTokenReader, usageCSV } from '../src/tokens.mjs';

function fixture(t) {
  const home = workspace(t);
  const dir = join(home, 'dict');
  mkdirSync(join(home, 'sessions'));
  const put = (name, model, rows) => writeFileSync(join(home, 'sessions', name + '.jsonl'),
    [{ type: 'turn_context', payload: { model } }, ...rows].map(r => JSON.stringify(r)).join('\n'));
  const open = () => createStudio({ store: createStore(dir), tokens: createTokenReader({ home }),
    service: () => ({ close() {} }) });
  return { home, dir, put, open };
}
function event(ordinal, input, cache = 0, output = 10) {
  return { type: 'event_msg', ordinal, timestamp: new Date().toISOString(), payload: { type: 'token_count', info: {
    last_token_usage: { input_tokens: input, output_tokens: output, cached_input_tokens: cache,
      reasoning_output_tokens: output, total_tokens: input + output }
  } } };
}

test('official rates use exact model or dated snapshot and never guess a provider, size or reviewer', () => {
  assert.deepEqual(officialRate('OpenAI/GPT-6.3-Astra-2026-12-01'), officialRate('gpt-6.3-astra'));
  assert.deepEqual(officialRate('gpt-6.2-sol').long, { input: 4, cache: 0.2, output: 15 });
  assert.deepEqual(officialRate('gpt-6.1-sol').short, { input: 2, cache: 0.1, output: 10 });
  assert.equal(officialRate('gpt-5.1-codex-mini').short.cache, 0.025);
  assert.equal(officialRate('gpt-5.3-codex').long, null);
  for (const label of ['codex-auto-review', '未标注', 'gpt-6.3-astra-mini', 'gpt-6.3-astra-2026-02-31',
    'other/gpt-6.2-sol', 'gpt-6.1-sol-fast', 'constructor', 'gpt-6.3-astra-extra', 'toString']) {
    assert.equal(officialRate(label), null);
  }
});

test('long tier checks each deduplicated input including cache, then prices the entire request once', async t => {
  const { home, put } = fixture(t);
  const big = event(2, 272001, 272000, 100);
  put('first', 'gpt-6.3-astra', [event(1, 272000, 200000, 1000), big, big, event(3, 100, 10, 200)]);
  put('second', 'gpt-6.2-sol', [event(1, 140000), event(2, 140000)]);
  put('review', 'codex-auto-review', [event(1, 300000)]);
  put('unknown', 'other/gpt-6.2-sol', [event(1, 500)]);
  const r = await createTokenReader({ home }).read();
  const q = r.models.find(m => m.model === 'gpt-6.3-astra').pricing;
  assert.equal(q.longRequests, 1);
  assert.equal(q.shortRequests, 2);
  assert.equal(q.longCost, (16 + 272000 * 0.8 + 6000) / 1e6);
  assert.ok(Math.abs(q.shortCost - (72000 * 8 + 200000 * 0.4 + 40000 + 90 * 8 + 4 + 8000) / 1e6) < 1e-12);
  assert.equal(r.estimate.longRequests, 1);
  assert.equal(r.estimate.pricedModels, 2);
  assert.ok(Math.abs(r.estimate.usd - q.usd - 0.5602) < 1e-12);
  assert.equal(r.estimate.missing, 300520);
  assert.equal(r.estimate.covered + r.estimate.missing, r.total.total_tokens);
  assert.equal(r.quality.duplicates, 1);
  assert.doesNotMatch(usageCSV(r), /longRequests|shortCost|价格|USD/);
  assert.deepEqual((await createTokenReader({ home }).read()).estimate, r.estimate);
});

test('no inference of long tier from deltas, no invented cache rate, flat models remain flat', () => {
  const item = { input_tokens: 300000, cached_input_tokens: 10, output_tokens: 100, total_tokens: 300100 };
  const long = newQuote('gpt-6.3-astra');
  const pro = newQuote('gpt-5.4-pro');
  const flat = newQuote('gpt-5.3-codex');
  addRequest(long, item, true);
  addRequest(pro, item, false);
  addRequest(flat, item, false);
  assert.equal(long.covered, 0);
  assert.equal(pro.covered, 0);
  assert.equal(flat.longRequests, 0);
  assert.equal(flat.covered, item.total_tokens);
  addRequest(pro, { ...item, cached_input_tokens: 0 }, false);
  assert.equal(pro.longCost, 18.027);
});

test('custom price survives a new service, stays out of settings, rejects cross-window and unsafe input', async t => {
  const { put, dir, open } = fixture(t);
  put('a', 'local-model', [event(1, 15)]);
  put('b', 'gpt-6.2-sol', [event(1, 12)]);
  put('c', 'codex-auto-review', [event(1, 2)]);
  const studio = open(), a = {}, b = {};
  const run = (action, payload, source = a) => studio.action(action, payload, () => true, source);
  const rates = { input: 1.7, cache: 0, output: 3 };
  const file = join(dir, 'prices.json');
  const result = await run('tokens', {});
  const update = { index: 0, asOf: result.asOf, rates };
  assert.equal(existsSync(file), false);
  await assert.rejects(run('price', update, b));
  const other = await run('tokens', {}, b);
  for (const change of [{ index: 2 }, { index: 1 }, { index: -1 }, { path: dir }, { asOf: 'bad' },
    ...[-1, Infinity, NaN, 0.0000001, 1000001, '5'].map(input => ({ rates: { ...rates, input } }))]) {
    await assert.rejects(run('price', { ...update, ...change }));
  }
  await run('price', update);
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.doesNotMatch(readFileSync(file, 'utf8'), /local-model|jsonl|token/);
  assert.doesNotMatch(JSON.stringify(studio.snapshot()), /local-model|customPrice/);
  await assert.rejects(run('price', { ...update, asOf: other.asOf }, b));
  await studio.close();
  const fresh = open();
  const next = await fresh.action('tokens', {});
  assert.deepEqual(next.models[0].customPrice, rates);
  assert.doesNotMatch(usageCSV(next), /1\.7|customPrice/);
  await fresh.action('price', { index: 0, asOf: next.asOf, rates: null });
  assert.equal((await fresh.action('tokens', {})).models[0].customPrice, null);
  await fresh.close();
});

test('an unsafe custom price file cannot disable official estimates or be overwritten', async t => {
  const { dir, put, open, home } = fixture(t);
  put('a', 'local-model', [event(1, 50)]);
  put('b', 'gpt-6.1-sol', [event(1, 15)]);
  const instance = open();
  mkdirSync(dir, { recursive: true });
  const file = join(dir, 'prices.json'), outside = join(home, 'other');
  writeFileSync(outside, 'private');
  symlinkSync(outside, file);
  for (const pass of [1, 2]) {
    if (pass === 2) { unlinkSync(file); writeFileSync(file, '{"corrupt":true}', { mode: 0o600 }); }
    const r = await instance.action('tokens', {});
    assert.equal(r.priceError, true);
    assert.equal(r.estimate.pricedModels, 1);
    await assert.rejects(instance.action('price', { index: 0, asOf: r.asOf, rates: null }));
    assert.equal(readFileSync(outside, 'utf8'), 'private');
  }
  await instance.close();
});

test('FX and manual rates share freshness but never leak into CSV, settings or other mounts', async t => {
  const { put, dir, open } = fixture(t);
  put('local', 'my-local-model', [event(1, 400000, 250000, 3000)]);
  const s = open(), a = {}, b = {};
  const send = (source, action, data = {}) => s.action(action, data, () => true, source);
  const { asOf } = await send(a, 'tokens');
  const rates = { input: 4, cache: 1, output: 12 };
  for (const usdCny of [0, 101, '7.2', NaN, -5, 1.0000001, Infinity, {}]) {
    await assert.rejects(send(a, 'price', { asOf, usdCny }));
  }
  await assert.rejects(send(a, 'price', {asOf, usdCny: 7, index: 0}));
  await assert.rejects(send(b, 'price', {asOf, usdCny: 7}));
  const before = await send(b, 'tokens');
  await send(a, 'price', {asOf, index: 0, rates});
  await send(a, 'price', {asOf, usdCny: 7.123456});
  await assert.rejects(send(b, 'price', {asOf: before.asOf, usdCny: 7}));
  assert.equal(statSync(join(dir,'prices.json')).mode & 0o777,0o600);
  await s.close();
  const fresh = open(), report = await fresh.action('tokens', {});
  assert.equal(report.usdCny,7.123456);
  assert.deepEqual(report.models[0].customPrice,rates);
  assert.doesNotMatch(JSON.stringify(fresh.snapshot()) + usageCSV(report), /usdCny|7\.123456/);
  await fresh.action('price', {asOf:report.asOf, usdCny:null});
  const after = await fresh.action('tokens', {});
  assert.equal(after.usdCny,undefined);
  assert.deepEqual(after.models[0].customPrice,rates);
  await fresh.close();
});
