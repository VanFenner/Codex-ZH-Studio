import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { appendFileSync, mkdirSync, renameSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { workspace } from './fixtures.mjs';
import { ROOT } from '../src/constants.mjs';
import { createTokenReader } from '../src/tokens.mjs';

const local = (day, hour = 10) => new Date(2026, 11, day, hour).toISOString();
const meta = (id, props) => ({ type: 'session_meta', payload: { id, session_id: 'same-root', ...props } });
const context = model => ({ type: 'turn_context', payload: { model, cwd: '/private/path' } });
const usage = n => ({ input_tokens: n - 2, output_tokens: 2, cached_input_tokens: 2,
  cache_write_input_tokens: 1, reasoning_output_tokens: 1, total_tokens: n });
function count(ordinal, n, total, day = 23, hour) {
  return { type: 'event_msg', timestamp: local(day, hour), ordinal, payload: {
    type: 'token_count', info: { last_token_usage: n == null ? null : usage(n),
      total_token_usage: total == null ? undefined : { total_tokens: total } },
    rate_limits: { normal_model_slug: 'not-a-model-source', private: 'mock-private' }
  } };
}
const encode = rows => rows.map(row => JSON.stringify(row)).join('\n') + '\n';

function fixture(t) {
  const home = workspace(t);
  const now = new Date(2026, 11, 23, 19);
  const reader = createTokenReader({ home, now: () => now });
  function put(name, rows, dir = 'sessions/2026/12/23') {
    const path = join(home, dir, name);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, encode(rows));
    return path;
  }
  return { reader, home, put, now };
}

test('recursive active, flat archive, local calendar, model attribution and no nested double counting', async t => {
  const { reader, put, home } = fixture(t);
  put('a.jsonl', [meta('a'), context('gpt-mock'), count(1, 20, 20, 16, 23), count(3, 10, 30, 17, 0),
    context('other'), count(7, 13, 43, 23, 0), { type: 'event_msg', payload: { type: 'token_count', info: null } },
    { type: 'response_item', payload: { text: 'private-body', type: 'token_count', info: { last_token_usage: usage(901) } } }]);
  put('b.jsonl', [meta('b'), count(1, 5, 5)], 'archived_sessions');
  put('skip.jsonl', [count(1, 999)], 'archived_sessions/nested');
  put('skip.txt', [count(1, 888)]);
  const report = await reader.read();
  assert.equal(report.files, 2);
  assert.equal(report.events, 4);
  assert.equal(report.threads, 2);
  assert.deepEqual(report.total, { input_tokens: 40, cached_input_tokens: 8, cache_write_input_tokens: 4,
    output_tokens: 8, reasoning_output_tokens: 4, total_tokens: 48 });
  assert.equal(report.today.total_tokens, 18);
  assert.equal(report.week.total_tokens, 28);
  assert.deepEqual(report.days.map(d => d.total_tokens), [10, 0, 0, 0, 0, 0, 18]);
  assert.deepEqual(report.models.map(m => [m.model, m.total_tokens]), [['gpt-mock', 30], ['other', 13], ['未标注', 5]]);
  const text = JSON.stringify(report);
  for (const bad of [home, 'private-body', 'same-root', 'mock-private', 'not-a-model-source', '/private/path']) {
    assert.equal(text.includes(bad), false);
  }
});

test('deduplicate copies by thread and ordinal, identical cumulative notifications and unnumbered copies', async t => {
  const { reader, put } = fixture(t);
  const a = [meta('one'), count(1, 10, 10), count(2, 10, 10), count(3, 10, 20), count(3, 10, 20),
    count(undefined, 10, 30), count(undefined, 10, 30)];
  put('a.jsonl', a);
  put('copy.jsonl', a, 'archived_sessions');
  put('other.jsonl', [meta('two'), count(1, 10, 10)]);
  const report = await reader.read();
  assert.equal(report.total.total_tokens, 40);
  assert.equal(report.events, 4);
  assert.ok(report.quality.duplicates >= 8);
});

test('keep valid last usage with zero or missing cumulative counters and normalize string ordinals', async t => {
  const { reader, put } = fixture(t);
  put('a.jsonl', [meta('a'), count('1', 8, 0), count(1, 8, 0), count('2', 12, 0), count(3, null, 25),
    count(4, 6), count(5, 9), count('6', 11, 55), count(7, 11, 55)]);
  const result = await reader.read();
  assert.equal(result.total.total_tokens, 46);
  assert.equal(result.events, 5);
  assert.equal(result.quality.duplicates, 2);
  assert.equal(result.quality.deltas, 0);
});

test('tokens CLI uses only the temporary HOME and prints a sanitized aggregate', t => {
  const home = workspace(t);
  const active = join(home, '.codex', 'sessions', '2026', '12', '23');
  const archive = join(home, '.codex', 'archived_sessions');
  mkdirSync(active, { recursive: true });
  mkdirSync(archive);
  writeFileSync(join(active, 'mock-active.jsonl'), encode([meta('private-root'), context('mock-model'), count(1, 9, 9)]));
  writeFileSync(join(archive, 'mock-archive.jsonl'), encode([meta('private-archive'), count(1, 4, 4)]));
  const guard = `import { homedir } from 'node:os';
    import { pathToFileURL } from 'node:url';
    if (homedir() !== process.env.HOME || homedir() !== process.env.MOCK_HOME) throw Error('temporary home required');
    await import(pathToFileURL(process.argv[1]).href);`;
  const raw = execFileSync(process.execPath, ['--input-type=module', '-e', guard, join(ROOT, 'cli.mjs'), 'tokens'],
    { cwd: home, env: { HOME: home, MOCK_HOME: home }, timeout: 10000, encoding: 'utf8' });
  const report = JSON.parse(raw);
  assert.equal(report.files, 2);
  assert.equal(report.total.total_tokens, 13);
  assert.doesNotMatch(raw, /mock-private|private-root|private-archive|\.jsonl|rate_limits/);
  assert.ok(!raw.includes(home));
  const csv = execFileSync(process.execPath, ['--input-type=module', '-e', guard, join(ROOT, 'cli.mjs'), 'tokens', '--csv'],
    { cwd: home, env: { HOME: home, MOCK_HOME: home }, timeout: 10000, encoding: 'utf8' });
  assert.ok(csv.startsWith('\ufeff'));
  assert.match(csv, /"汇总","总计".*"13"/);
  assert.match(csv, /"模型","mock-model"/);
  assert.doesNotMatch(csv, /private-root|private-archive|\.jsonl|rate_limits/);
  assert.ok(!csv.includes(home));
});

test('fork and subagent inherited prefixes are excluded while independent work survives', async t => {
  const { reader, put } = fixture(t);
  put('1.jsonl', [meta('root'), count(1, 13, 13)]);
  put('2.jsonl', [meta('fork', { forked_from_id: 'root', forked_from_ordinal_exclusive: 5 }),
    count(3, 13, 13, 22), count(5, 8, 21)]);
  put('3.jsonl', [meta('agent', { parent_thread_id: 'root', subagent_history_start_ordinal: 8 }),
    count(1, 13, 13), count(7, 15, 28), count(8, 6, 34)]);
  put('4.jsonl', [meta('old', { source: { subagent: { thread_spawn: { parent_thread_id: 'fork' } } } }),
    count(1, 13, 13), count(2, 8, 21), count(3, 12, 33)]);
  put('5.jsonl', [meta('other', { history_base: { thread_id: 'missing', end_ordinal_exclusive: 10 } }),
    count(9, 100, 100), count(10, 9, 109)]);
  const report = await reader.read();
  assert.equal(report.total.total_tokens, 48);
  assert.equal(report.events, 5);
  assert.equal(report.quality.inherited, 6);
});

test('an explicit fork boundary takes precedence over approximate timestamp matches', async t => {
  const { reader, put } = fixture(t);
  put('parent.jsonl', [meta('parent'), count(1, 18, 18)]);
  put('fork.jsonl', [meta('fork', { forked_from_id: 'parent', forked_from_ordinal_exclusive: '3' }),
    count('3', 18, 18)]);
  put('child.jsonl', [meta('child', { parent_thread_id: 'parent', subagent_history_start_ordinal: 0 }),
    count(0, 18, 18)]);
  put('legacy.jsonl', [meta('legacy', { parent_thread_id: 'parent' }), count(1, 18, 18)]);
  const result = await reader.read();
  assert.equal(result.threads, 3);
  assert.equal(result.quality.inherited, 1);
  assert.equal(result.total.total_tokens, 54);
});

test('concurrent calls merge, warm cache honors date changes, modifications, archive moves and file disappearance', async t => {
  const { reader, put, now, home } = fixture(t);
  const a = put('a.jsonl', [meta('a'), count(1, 7, 7)]);
  put('b.jsonl', [meta('b'), count(1, 9, 9)]);
  const first = reader.read();
  assert.equal(reader.read(), first);
  assert.equal((await first).total.total_tokens, 16);
  now.setDate(24);
  const next = await reader.read();
  assert.equal(next.quality.reused, 2);
  assert.equal(next.today.total_tokens, 0);
  appendFileSync(a, encode([count(2, 6, 13, 24)]));
  const changed = await reader.read();
  assert.equal(changed.quality.reused, 1);
  assert.equal(changed.today.total_tokens, 6);
  mkdirSync(join(home, 'archived_sessions'));
  renameSync(a, join(home, 'archived_sessions', 'archive.jsonl'));
  assert.equal((await reader.read()).total.total_tokens, 22);
  renameSync(join(home, 'archived_sessions', 'archive.jsonl'), join(home, 'gone'));
  assert.equal((await reader.read()).total.total_tokens, 9);
});

test('fallback uses adjacent deltas only, skips local estimates, handles resets and invalid timestamps', async t => {
  const { reader, put } = fixture(t);
  const estimate = count(6, 555, 800);
  Object.assign(estimate.payload.info.last_token_usage, { input_tokens: 0, output_tokens: 0 });
  put('a.jsonl', [meta('a'), count(1, null, 100), count(2, null, 117), count(3, null, 4), count(4, 6, 10),
    { ...count(5, 8, 18), timestamp: 'unknown' }, estimate, count(7, -1, 21)]);
  const result = await reader.read();
  assert.equal(result.total.total_tokens, 31);
  assert.equal(result.today.total_tokens, 23);
  assert.equal(result.quality.undated, 1);
  assert.equal(result.quality.deltas, 1);
  assert.equal(result.quality.noUsage, 2);
  assert.equal(result.quality.estimates, 1);
  assert.equal(result.quality.malformed, 1);
});

test('does not follow symlinks or leave cached partial records behind', async t => {
  const { reader, home, put } = fixture(t);
  assert.equal((await reader.read()).files, 0);
  const other = put('outside.jsonl', [count(1, 500)], 'unused');
  const a = put('main.jsonl', [meta('main'), context('invalid model@mock')]);
  symlinkSync(other, join(home, 'sessions', 'skip.jsonl'));
  symlinkSync(join(home, 'unused'), join(home, 'archived_sessions'));
  appendFileSync(a, 'x'.repeat(8 * 1024 * 1024 + 100) + '\n');
  const line = JSON.stringify(count(1, 11, 11));
  appendFileSync(a, line.slice(0, -1));
  const partial = await reader.read();
  assert.equal(partial.total.total_tokens, 0);
  assert.equal(partial.quality.malformed, 1);
  assert.equal(partial.quality.oversized, 1);
  appendFileSync(a, '}');
  const complete = await reader.read();
  assert.equal(complete.total.total_tokens, 11);
  assert.equal(complete.models[0].model, '未标注');
});

test('estimates, zero placeholders and missing counters never erase the reliable cumulative baseline', async t => {
  const { reader, put } = fixture(t);
  const estimate = count(2, 555, 800);
  Object.assign(estimate.payload.info.last_token_usage, { input_tokens: 0, output_tokens: 0 });
  put('baseline.jsonl', [
    meta('one'), count(1, 10, 10), estimate, count(3, 10, 10), // duplicate despite the estimate
    count(4, 6, 0), count(5, 10, 10), // positive last, placeholder counter, duplicate
    count(6, null, 0), count(7, null, 15), // zero-only placeholder, then a delta of five
    count(8, 4), count(9, 10, 15)
  ]);
  const report = await reader.read();
  assert.equal(report.total.total_tokens, 25);
  assert.equal(report.events, 4);
  assert.equal(report.quality.estimates, 1);
  assert.equal(report.quality.duplicates, 3);
  assert.equal(report.quality.deltas, 1);
  assert.equal(report.quality.noUsage, 1);
});

test('partial session metadata retains the last safe model and unkeyed events cannot collide across files', async t => {
  const { reader, put, home } = fixture(t);
  const event = n => ({ ...count(undefined, n), timestamp: undefined });
  put('active.jsonl', [meta('same'), context('model-one'), meta('same'), event(11)]);
  put('archive.jsonl', [meta('same', { model: 'model-two' }), meta('same', { model: 'sk-private' }), event(13)],
    'archived_sessions');
  for (const reused of [0, 2]) {
    const report = await reader.read();
    assert.equal(report.total.total_tokens, 24);
    assert.deepEqual(report.models.map(m => [m.model, m.total_tokens]), [['model-two', 13], ['model-one', 11]]);
    assert.equal(report.quality.undated, 2);
    assert.equal(report.quality.duplicates, 0);
    assert.equal(report.quality.reused, reused);
    assert.ok(!JSON.stringify(report).includes(home));
    assert.doesNotMatch(JSON.stringify(report), /sk-private|\.jsonl/);
  }
});

test('subtract already counted last-only events from a later cumulative fallback, including cache and reasoning', async t => {
  const { reader, put } = fixture(t);
  const all = n => ({ input_tokens: 4*n, cached_input_tokens: 2*n, output_tokens: n, reasoning_output_tokens: n, total_tokens: 5*n });
  const row = (i, last, total, day = 23) => {
    const event = count(i, null, null, day);
    event.payload.info = { last_token_usage: last, total_token_usage: total };
    return event;
  };
  put('one.jsonl', [meta('one'), context('first'), row(1, all(2), all(2), 22),
    row(2, all(1), null, 22), context('second'), row(3, null, all(4))]);
  const r = await reader.read();
  assert.equal(r.total.total_tokens, 20);
  assert.deepEqual(r.today, { ...all(1), cache_write_input_tokens: 0 });
  assert.deepEqual(r.models.map(m => [m.model, m.total_tokens]), [['first', 15], ['second', 5]]);
  assert.equal(r.quality.deltas, 1);
});

test('fully covered deltas, multiple missing counters, rollover and new baselines do not count twice', async t => {
  const { reader, put } = fixture(t);
  put('one.jsonl', [meta('one'), count(1, 10, 10), count(2, 5), count(3, null, 20),
    count(4, 4, 0), count(5, 6), count(6, null, 30), count(7, null, 32),
    count(8, 5), count(9, null, 3), count(10, null, 7)]);
  const r = await reader.read();
  assert.equal(r.total.total_tokens, 41);
  assert.equal(r.quality.deltas, 3);
  assert.equal(r.events, 8);
});

test('a repeated snapshot while a counter is missing cannot make the next delta double count', async t => {
  const { reader, put } = fixture(t);
  put('mock.jsonl', [meta('repeat'), count(1, 10, 10), count(2, 5),
    count(3, 10, 10), count(4, 10, 10), count(5, 3), count(6, null, 20)]);
  const report = await reader.read();
  assert.equal(report.total.total_tokens, 20);
  assert.equal(report.quality.duplicates, 2);
  assert.equal(report.quality.deltas, 1);
});

test('rolling 30 local dates, calendar months, cache ratios and per-model windows share one deduplicated base', async t => {
  const { reader, put, now } = fixture(t);
  const date = (ordinal, at, n) => ({ ...count(ordinal, n), timestamp: new Date(...at).toISOString() });
  now.setFullYear(2028, 2, 1);
  const rows = [meta('not-for-export'), context('mock-a'),
    date(1, [2027, 0, 1], 9), date(2, [2028, 1, 1], 8), date(3, [2028, 1, 29, 23, 59], 12),
    context('mock-b'), date(4, [2028, 2, 1, 0], 20), { ...count(5, 4), timestamp: 'undated' }];
  put('one.jsonl', rows);
  put('two.jsonl', rows, 'archived_sessions');
  const report = await reader.read();
  assert.equal(report.total.total_tokens, 53);
  assert.equal(report.week.total_tokens, 32);
  assert.equal(report.last30.total_tokens, 40);
  assert.equal(report.trend.length, 30);
  assert.equal(report.trend[0].date, '2028-02-01');
  assert.equal(report.trend.at(-1).date, '2028-03-01');
  assert.equal(report.months.length, 12);
  assert.equal(report.months.at(-2).date, '2028-02');
  assert.equal(report.months.at(-2).total_tokens, 20);
  assert.equal(report.months.at(-2).activeDays, 2);
  assert.equal(report.months.at(-1).total_tokens, 20);
  assert.equal(report.history.find(d => d.date === '2028-02-29').total_tokens, 12);
  assert.equal(report.cacheHitRate, 10 / 43);
  assert.equal(report.models[0].events, 3);
  assert.equal(report.models[0].last30.total_tokens, 20);
  assert.equal(report.models[1].today.total_tokens, 20);
  assert.equal(report.quality.undated, 1);
  assert.equal(report.activeDays30, 3);
  assert.doesNotMatch(JSON.stringify(report), /not-for-export|\.jsonl|private-body/);
});

test('sparse deltas and inconsistent cache records cannot be billed as regular model input', async t => {
  const { reader, put } = billingFixture(t);
  const over = count(4, 5, 25);
  over.payload.info.last_token_usage.cached_input_tokens = 99;
  put('usage.jsonl', [context('safe-model'), count(1, 10, 10), count(2, null, 20), over]);
  const r = await reader.read();
  assert.equal(r.total.total_tokens, 25);
  assert.equal(r.models[0].pricedUsage.total_tokens, 10);
  assert.equal(r.models[0].pricedUsage.input_tokens, 8);
  assert.equal(r.models[0].cacheHitRate, null);
  assert.equal(r.cacheHitRate, null);
  assert.equal(r.quality.unpriced, 2);
});

test('valid append avoids reparsing old events and changed prefixes or partial lines fall back safely', async t => {
  const { reader, put } = fixture(t);
  const path = put('events.jsonl', [meta('one'), context('mock-a'), count(1, 11, 11)]);
  await reader.read();
  appendFileSync(path, encode([count(2, 10, 21)]));
  const appended = await reader.read();
  assert.equal(appended.total.total_tokens, 21);
  assert.equal(appended.quality.appended, 1);
  assert.equal(appended.models[0].model, 'mock-a');
  writeFileSync(path, encode([meta('one'), context('mock-b'), count(1, 14, 14), count(2, 10, 24), count(3, 7, 31)]));
  const changed = await reader.read();
  assert.equal(changed.total.total_tokens, 31);
  assert.equal(changed.quality.appended, 0);
  assert.equal(changed.models[0].model, 'mock-b');
  appendFileSync(path, JSON.stringify(count(4, 4, 35)).slice(0, -1));
  await reader.read();
  appendFileSync(path, '}\n');
  const repaired = await reader.read();
  assert.equal(repaired.quality.appended, 0);
  assert.equal(repaired.quality.malformed, 0);
  assert.equal(repaired.total.total_tokens, 35);
});

test('first thread identity and child boundary survive a copied parent header', async t => {
  const { reader, put } = fixture(t);
  put('parent.jsonl', [meta('parent'), count(1, 1100), count(2, 1100)]);
  put('child.jsonl', [meta('child', { parent_thread_id: 'parent', subagent_history_start_ordinal: 2 }),
    meta('parent'), count(1, 1100), count(2, 1100)]);
  const r = await reader.read();
  assert.equal(r.threads, 2);
  assert.equal(r.total.total_tokens, 3300);
  assert.equal(r.quality.inherited, 1);
});

test('a valid event always wins over estimates and sparse copies in either discovery order', async t => {
  for (const reverse of [false, true]) {
    const { reader, put } = billingFixture(t);
    const partial = count(1, 0);
    partial.payload.info.last_token_usage = { total_tokens: 750, input_tokens: 0, output_tokens: 0 };
    const valid = count(1, 1100);
    const rows = [partial, valid];
    if (reverse) rows.reverse();
    for (const [i, item] of rows.entries()) put('copy.jsonl', [meta('same'), context('gpt-6.2-sol'), item],
      i ? 'archived_sessions' : 'sessions');
    for (let scan = 0; scan < 2; scan++) {
      const r = await reader.read();
      assert.equal(r.total.total_tokens, 1100);
      assert.equal(r.estimate.covered, 1100);
      assert.equal(r.quality.duplicates, 1);
    }
  }
});

test('turn_started changes price and internal reviewer headers exclude only the reviewer thread', async t => {
  const { reader, put } = billingFixture(t);
  const start = (type, model) => ({ type: 'event_msg', payload: { type, model } });
  put('a.jsonl', [meta('work'), start('task_started','gpt-6.3-astra'), count(1, 1100),
    start('turn_started','gpt-6.2-sol'), count(2,1100)]);
  for (const [i, hints] of [{ thread_source: 'guardian_review' }, { source: { subagent: { other: 'guardian' } } },
    { source: { internal: 'guardian' } }].entries()) {
    put(i+'.jsonl', [meta('check'+i,hints), context('gpt-6.3-astra'), count(1,1100)]);
  }
  const r=await reader.read();
  assert.equal(r.models.find(m=>m.model==='gpt-6.3-astra').total_tokens,1100);
  assert.equal(r.models.find(m=>m.model==='gpt-6.2-sol').total_tokens,1100);
  assert.equal(r.estimate.covered,2200);
  assert.equal(r.estimate.missing,3300);
  assert.equal(r.total.total_tokens,5500);
});

test('missing input/output values preserve totals but cannot be billed as explicit zero', async t => {
  const { reader, put } = billingFixture(t);
  const rows=[{ input_tokens: 1000000 }, { output_tokens: 12 }, { input_tokens: 1000000, output_tokens: 0 }]
    .map((u,i)=>{const v=count(i,0); v.payload.info.last_token_usage=u;return v;});
  put('a.jsonl',[meta('a'),context('gpt-6.3-astra'),...rows]);
  const r=await reader.read();
  assert.equal(r.estimate.usd,16);
  assert.equal(r.estimate.missing,1000012);
  assert.equal(r.quality.unpriced,2);
});

test('calendar periods bill only their dated requests with cache savings at the applicable tier', async t => {
  const { reader, put } = billingFixture(t);
  const event = (n, d, input) => {
    const v=count(n,0);
    v.timestamp = d ? new Date(2026, 11, d, 12).toISOString() : 'invalid';
    v.payload.info.last_token_usage = {input_tokens:input, cached_input_tokens:100000,output_tokens:0};
    return v;
  };
  put('a.jsonl',[meta('p'), context('gpt-6.3-astra'), event(1,23,300000),event(2,17,100000),
    event(3,16,100000),event(4,-3,100000),event(5,-7,100000),event(6,null,100000)]);
  const r=await reader.read();
  const b=r.estimates;
  for (const [period,n] of [[b.today,0],[b.week,1],[b.month,2],[b.last30,3],[r.estimate,4]]) {
    assert.equal(period.covered,300000+n*100000);
    assert.ok(Math.abs(period.usd-(3.28+n*0.04))<1e-10);
    assert.ok(Math.abs(period.saved-(1.52+n*0.76))<1e-10);
    assert.equal(period.longRequests,1);
    assert.equal(period.cny,period.usd*6.7081);
    assert.equal(period.savedCny,period.saved*6.7081);
  }
  assert.equal(r.quality.undated,1);
});

function billingFixture(t) {
  const fixtureData = fixture(t);
  fixtureData.now.setFullYear(2027);
  return { ...fixtureData, put(name, rows, folder) {
    const dated = rows.map(row => {
      if (!Number.isFinite(Date.parse(row.timestamp))) return row;
      const when = new Date(row.timestamp);
      when.setFullYear(2027);
      return { ...row, timestamp: when.toISOString() };
    });
    return fixtureData.put(name, dated, folder);
  } };
}

test('billing starts at local 2026-12-24 midnight and never moves on restart or day rollover', async t => {
  const { home, put, now, reader } = fixture(t);
  now.setDate(24);
  const yesterday = count(1, 1000, 1000);
  yesterday.timestamp = new Date(2026,11,23,23,59,59,999).toISOString();
  const midnight = count(2, 1100, 2100,24,0);
  put('day.jsonl',[meta('one'), context('gpt-6.3-astra'), yesterday, midnight,
    { ...count(3, 100, 2200), timestamp:'invalid' },count(4,1200,3400,25,2)]);
  const r=await reader.read();
  assert.equal(r.total.total_tokens,3400);
  assert.equal(r.estimate.from,'2026-12-24');
  assert.equal(r.estimate.covered,1100);
  assert.equal(r.estimate.missing,0);
  for (const part of Object.values(r.estimates)) assert.equal(part.covered,1100);
  assert.equal(r.models[0].pricedUsage.total_tokens,1100);
  assert.equal(r.models[0].billingTokens,1100);
  now.setDate(25);
  const next=await reader.read();
  assert.equal(next.estimate.covered,2300);
  assert.equal(next.estimates.today.covered,1200);
  assert.deepEqual((await createTokenReader({home, now:()=>now}).read()).estimate,next.estimate);
});

test('a new history page does not remove the original thread and fork boundaries have priority',async t=>{
  const {reader,put} = billingFixture(t);
  put('a.jsonl',[meta('same'),count(1,10),count(2,20)]);
  put('b.jsonl',[meta('same',{history_base:{thread_id:'same',end_ordinal_exclusive:3}}),count(3,30)]);
  put('c.jsonl',[meta('same',{history_base:{thread_id:'physical',end_ordinal_exclusive:4}}),count(4,40)]);
  put('d.jsonl',[meta('fork',{forked_from_id:'same',forked_from_ordinal_exclusive:2,
    history_base:{thread_id:'same',end_ordinal_exclusive:5}}),count(1,10),count(2,50)]);
  const r=await reader.read();
  assert.equal(r.total.total_tokens,150);
  assert.equal(r.quality.inherited,1);
});

test('cross-day deltas remain in the usage report but do not charge older input to today',async t=>{
  const {reader, put, now} = fixture(t);
  now.setDate(24);
  const a=count(1,100,100,23),b=count(2,null,200,24);
  a.payload.info.total_token_usage=usage(100);
  b.payload.info.total_token_usage=usage(200);
  put('delta.jsonl',[context('gpt-5.3-codex'),a,b]);
  const r=await reader.read();
  assert.equal(r.total.total_tokens,200);
  assert.equal(r.estimate.covered,0);
  assert.equal(r.estimate.missing,100);
});

test('unnumbered totals across active and archived files are ordered by valid timestamps', async t => {
  for (const reverse of [true,false]) {
    const {reader,put}=fixture(t);
    const early=count(undefined,10,10,23,8);
    const later=count(undefined,null,23,23,10);
    const middle=count(undefined,5,null,23,9);
    put('a.jsonl',[meta('same'),...(reverse?[later]:[early,middle])]);
    put('b.jsonl',[meta('same'),...(reverse?[early,middle]:[later])],'archived_sessions');
    const r=await reader.read();
    assert.equal(r.total.total_tokens,23);
    assert.equal(r.quality.deltas,1);
    assert.equal(r.events,3);
  }
});
