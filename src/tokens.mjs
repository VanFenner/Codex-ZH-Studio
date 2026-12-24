import { constants } from 'node:fs';
import { createHash } from 'node:crypto';
import { lstat, open, opendir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import { addRequest, BILLING_FROM, estimateReport, excludedModel, newQuote } from './pricing.mjs';

const FIELDS = ['input_tokens', 'cached_input_tokens', 'cache_write_input_tokens',
  'output_tokens', 'reasoning_output_tokens', 'total_tokens'];
const MAX_LINE = 8 * 1024 * 1024;
const number = v => Number.isSafeInteger(v) && v >= 0;
const order = v => {
  const n = typeof v === 'string' && /^\d{1,16}$/.test(v) ? Number(v) : v;
  return number(n) ? n : undefined;
};
const identifier = v => typeof v === 'string' && /^[\w.-]{1,128}$/.test(v) ? v : undefined;
const modelId = v => typeof v === 'string' && /^[a-z0-9][a-z0-9_.:+-]{0,62}(?:\/[a-z0-9][a-z0-9_.:+-]{0,50})?$/i.test(v) &&
  !/^(sk-|eyJ|bearer)/i.test(v) ? v : undefined;
const usage = () => Object.fromEntries(FIELDS.map(k => [k, 0]));
const add = (to, item) => { for (const k of FIELDS) to[k] += item[k]; };

function amounts(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return;
  const data = usage();
  for (const k of FIELDS) {
    if (raw[k] !== undefined && !number(raw[k])) return;
    data[k] = raw[k] ?? 0;
  }
  // Cached input and reasoning output are already part of input/output.
  if (raw.total_tokens === undefined) data.total_tokens = data.input_tokens + data.output_tokens;
  if (Number.isSafeInteger(data.total_tokens)) return data;
}

function parseMeta(out, p) {
  // A child's inherited history may contain the parent's complete header.
  // A filename fallback isn't authoritative. The first valid thread ID is.
  const id = identifier(p.id) ?? identifier(p.thread_id);
  if (out.identity && id && out.identity !== id) return;
  if (id) out.id = out.identity = id;
  out.internal ||= p.thread_source === 'guardian_review' || p.source?.subagent?.other === 'guardian' ||
    p.source?.internal === 'guardian';
  const base = identifier(p.history_base?.thread_id);
  const foreign = base && base !== out.id;
  out.parent ??= identifier(p.forked_from_id) ?? identifier(p.parent_thread_id) ??
    identifier(p.source?.subagent?.thread_spawn?.parent_thread_id) ?? (foreign ? base : undefined);
  // A paginated continuation can point at this very thread. Its earlier
  // pages remain billable. Logical fork boundaries trump storage offsets.
  out.boundary ??= order(p.subagent_history_start_ordinal) ?? order(p.forked_from_ordinal_exclusive) ??
    (foreign ? order(p.history_base.end_ordinal_exclusive) : undefined);
  out.model = modelId(p.model) ?? out.model;
}

function collect(out, line) {
  // Discard unrelated records before parsing whenever possible. No original
  // line, prompt, path, account, tool output or rate limit enters the cache.
  if (!line.includes('"token_count"') && !line.includes('"turn_context"') &&
      !line.includes('"session_meta"') && !line.includes('"task_started"') && !line.includes('"turn_started"')) return;
  let record;
  try { record = JSON.parse(line.toString('utf8')); } catch { out.malformed++; return; }
  const p = record?.payload;
  if (!p || typeof p !== 'object') return;
  if (record.type === 'session_meta') return parseMeta(out, p);
  if (record.type === 'turn_context' || (record.type === 'event_msg' &&
      (p.type === 'task_started' || p.type === 'turn_started'))) {
    out.model = modelId(p.model) ?? modelId(p.collaboration_mode?.settings?.model) ?? out.model;
    return;
  }
  if (record.type !== 'event_msg' || p.type !== 'token_count' || !p.info) return;
  const { last_token_usage: raw, total_token_usage: sum } = p.info;
  const last = amounts(raw), total = amounts(sum);
  if ((raw != null && !last) || (sum != null && !total)) { out.malformed++; return; }
  if (!last && !total) return;
  const when = typeof record.timestamp === 'string' ? Date.parse(record.timestamp) : NaN;
  const ord = record.ordinal ?? p.ordinal;
  const ordinal = order(ord);
  // A local context estimate can have positive total_tokens with explicitly
  // zero input and output. It is not a new provider usage record.
  const estimate = raw?.input_tokens === 0 && raw?.output_tokens === 0 && last?.total_tokens > 0;
  // A zero placeholder cannot establish or replace a cumulative baseline.
  const counter = total?.total_tokens ? total : undefined;
  const detailed = u => number(u?.input_tokens) && number(u?.output_tokens);
  out.rows.push({ ordinal, when, last, total: counter, estimate, detailed: detailed(raw), totalDetailed: detailed(sum),
    model: modelId(p.model) ?? modelId(p.info.model) ?? out.model ?? '未标注' });
}

async function parseFile(handle, stat, fallback, saved, quality) {
  const { size, dev, ino } = stat;
  let out = { id: fallback, rows: [], malformed: 0, oversized: 0 };
  let start = 0, hash = createHash('sha256');
  const stream = (from, to) => handle.createReadStream({ start: from, end: to - 1, autoClose: false });
  // Never trust growth alone. Verify the complete old prefix without
  // retaining any raw lines before reusing parsed rows and model context.
  if (saved?.complete && saved.size > 0 && saved.size < size && saved.dev === dev && saved.ino === ino) {
    for await (const buf of stream(0, saved.size)) hash.update(buf);
    if (hash.copy().digest('hex') === saved.digest) {
      out = { ...saved.data, rows: saved.data.rows.slice() };
      start = saved.size;
      quality.appended++;
    } else hash = createHash('sha256');
  }
  let pieces = [], length = 0;
  function part(buf, finish) {
    length += buf.length;
    if (length <= MAX_LINE && buf.length) pieces.push(buf);
    if (!finish) return;
    if (length > MAX_LINE) out.oversized++;
    else if (length) {
      const bytes = pieces.length === 1 ? pieces[0] : Buffer.concat(pieces, length);
      collect(out, bytes);
    }
    pieces = [];
    length = 0;
  }
  if (size) for await (const buf of stream(start, size)) {
    hash.update(buf);
    let pos = 0, end;
    while ((end = buf.indexOf(10, pos)) !== -1) {
      part(buf.subarray(pos, end), true);
      pos = end + 1;
    }
    part(buf.subarray(pos), false);
  }
  const complete = length === 0;
  if (!complete) part(Buffer.alloc(0), true);
  return { data: out, complete, size, dev, ino, digest: hash.digest('hex') };
}

async function discover(dir, recurse, files, quality) {
  try {
    const stat = await lstat(dir);
    if (stat.isSymbolicLink() || !stat.isDirectory()) { quality.skipped++; return; }
    for await (const entry of await opendir(dir)) {
      const path = join(dir, entry.name);
      if (recurse && entry.isDirectory()) await discover(path, true, files, quality);
      else if (entry.isFile() && entry.name.endsWith('.jsonl')) files.push(path);
    }
  } catch (error) {
    if (error.code !== 'ENOENT') quality.skipped++;
  }
}

function localDay(date) {
  const two = n => String(n).padStart(2, '0');
  return [date.getFullYear(), two(date.getMonth() + 1), two(date.getDate())].join('-');
}

function difference(now, prev, counted, beforeRepeat) {
  if (!prev || !now || now.total_tokens <= prev.total_tokens) return;
  // A repeated notification can be stale. Credit the preceding last-only
  // rows too if this increase covers them. A smaller increase cannot
  // include that whole batch, so use only the unambiguous later rows.
  const remaining = now.total_tokens - prev.total_tokens - (counted?.total_tokens ?? 0);
  const carried = beforeRepeat && beforeRepeat.total_tokens <= remaining ? beforeRepeat : null;
  const delta = usage();
  for (const k of FIELDS) {
    if (now[k] < prev[k]) return;
    // Sparse cumulative reports may provide only total_tokens.
    delta[k] = Math.max(0, now[k] - prev[k] - (counted?.[k] ?? 0) - (carried?.[k] ?? 0));
  }
  if (delta.total_tokens) return delta;
}

function fingerprint(row) {
  if (!Number.isFinite(row.when)) return null;
  return [row.when, ...FIELDS.map(k => row.last?.[k] ?? '-'), row.total?.total_tokens ?? '-'].join('/');
}

function billable(item) {
  return item.total_tokens === item.input_tokens + item.output_tokens &&
    item.cached_input_tokens <= item.input_tokens && item.reasoning_output_tokens <= item.output_tokens;
}

// A partial copy can precede its full record in either directory. Rank
// direct observations first and never let a local estimate win a collision.
function rank(row) {
  if (row.estimate) return -1;
  return (row.last?.total_tokens ? (row.detailed && billable(row.last) ? 32 : 16) : 0) +
    (row.total ? 8 : 0) + (row.totalDetailed ? 4 : 0) +
    (row.model !== '未标注' ? 2 : 0) + Number(Number.isFinite(row.when));
}

function prefer(a, b) {
  const diff = rank(a) - rank(b);
  return diff ? diff > 0 : JSON.stringify(a) < JSON.stringify(b);
}

// Group by thread, not session_id (which can be shared by child agents).
// Only compare fingerprints across known ancestor relationships.
function aggregate(files, now, quality) {
  const groups = new Map();
  for (const file of files) {
    quality.malformed += file.malformed;
    quality.oversized += file.oversized;
    let group = groups.get(file.id);
    if (!group) {
      group = { id: file.id, parent: file.parent, events: new Map(), history: new Set() };
      groups.set(file.id, group);
    }
    group.parent ??= file.parent;
    group.internal ||= file.internal;
    for (const row of file.rows) {
      const fp = fingerprint(row);
      if (fp && !row.estimate) group.history.add(fp);
      // Without a timestamp or ordinal, only this row has this identity.
      // The same array index in another rollout says nothing about equality.
      const key = row.ordinal !== undefined ? 'o' + row.ordinal : fp ?? row;
      const inherited = row.ordinal !== undefined && file.boundary !== undefined
        ? row.ordinal < file.boundary : undefined;
      const previous = group.events.get(key);
      if (previous) {
        quality.duplicates++;
        if (inherited !== undefined) previous.inherited = (previous.inherited ?? true) && inherited;
        if (!prefer(row, previous.row)) continue;
      }
      group.events.set(key, { row, fp, inherited: previous?.inherited ?? inherited });
    }
  }
  function fromParent(group, fp) {
    if (!fp) return false;
    const visited = new Set([group.id]);
    for (let p = groups.get(group.parent); p && !visited.has(p.id); p = groups.get(p.parent)) {
      if (p.history.has(fp)) return true;
      visited.add(p.id);
    }
    return false;
  }
  const history = new Map(), months = new Map();
  const d = new Date(now.getFullYear(), now.getMonth() - 11, 1, 12);
  const end = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 12);
  for (; d <= end; d.setDate(d.getDate() + 1)) {
    const date = localDay(d), month = date.slice(0, 7);
    history.set(date, { date, ...usage() });
    if (!months.has(month)) months.set(month, { date: month, activeDays: 0, ...usage() });
  }
  const calendar = [...history.values()], trend = calendar.slice(-30), days = trend.slice(-7);
  const total = usage(), today = usage(), week = usage(), last30 = usage(), models = new Map();
  const todayKey = localDay(now), currentMonth = todayKey.slice(0, 7);
  const rate = v => v.input_tokens && v.cached_input_tokens <= v.input_tokens ?
    v.cached_input_tokens / v.input_tokens : null;
  let events = 0, threads = 0;
  for (const group of groups.values()) {
    let prev, interim, prior, counted = false, prevDetailed = false, prevWhen;
    const rows = [...group.events.values()];
    if (rows.every(item => item.row.ordinal !== undefined)) {
      rows.sort((a, b) => a.row.ordinal - b.row.ordinal);
    } else {
      // Active logs are discovered before archives. Sort the dated slots
      // stably without inventing a timestamp for an undated observation.
      const dated = rows.filter(item => Number.isFinite(item.row.when))
        .sort((a, b) => a.row.when - b.row.when);
      let index = 0;
      for (let i = 0; i < rows.length; i++) {
        if (Number.isFinite(rows[i].row.when)) rows[i] = dated[index++];
      }
    }
    for (const { row, fp, inherited } of rows) {
      const before = prev, credited = interim, beforeRepeat = prior;
      const beforeWhen = prevWhen;
      const detailed = row.last?.total_tokens ? row.detailed : prevDetailed && row.totalDetailed;
      if (!row.estimate && row.total) {
        if (before?.total_tokens === row.total.total_tokens) {
          if (interim) add(prior ??= usage(), interim);
        } else prior = undefined;
        prev = row.total;
        prevDetailed = row.totalDetailed;
        prevWhen = row.when;
        interim = undefined;
      }
      // Only infer inheritance when the rollout lacks an explicit answer.
      if (inherited ?? (group.parent && fromParent(group, fp))) { quality.inherited++; continue; }
      if (row.estimate) { quality.estimates++; continue; }
      if (before && row.total && before.total_tokens === row.total.total_tokens) {
        quality.duplicates++;
        continue;
      }
      let item = row.last;
      if (!item?.total_tokens) {
        item = difference(row.total, before, credited, beforeRepeat);
        if (!item) { quality.noUsage++; continue; }
        quality.deltas++;
      } else if (before && !row.total) add(interim ??= usage(), item);
      add(total, item);
      events++;
      counted = true;
      const day = Number.isFinite(row.when) ? localDay(new Date(row.when)) : null;
      if (!day) quality.undated++;
      const name = group.internal ? 'codex-auto-review' : row.model;
      if (!models.has(name)) {
        const bucket = () => ({ ...usage(), billingTokens: 0, pricedUsage: usage(), pricing: newQuote(name) });
        models.set(name, { model: name, ...bucket(), events: 0, today: bucket(), week: bucket(),
          last30: bucket(), month: bucket(), excluded: excludedModel(name) });
      }
      const model = models.get(name);
      model.events++;
      // Preserve the original history for usage, deduplication and counters.
      // Never assign a cross-midnight aggregate delta to a new billing day.
      const inRange = !!day && day >= BILLING_FROM && day <= todayKey && row.when <= now.getTime();
      const valid = detailed && billable(item) && (row.last?.total_tokens ||
        (Number.isFinite(beforeWhen) && localDay(new Date(beforeWhen)) === day));
      if (inRange && !valid) quality.unpriced++;
      function credit(bucket) {
        add(bucket, item);
        if (!inRange) return;
        bucket.billingTokens += item.total_tokens;
        if (!valid) return;
        add(bucket.pricedUsage, item);
        addRequest(bucket.pricing, item, !row.last?.total_tokens);
      }
      credit(model);
      const daily = history.get(day);
      if (!daily) continue;
      const month = months.get(day.slice(0, 7));
      if (!daily.total_tokens) month.activeDays++;
      add(daily, item);
      add(month, item);
      if (day.startsWith(currentMonth)) credit(model.month);
      if (day >= trend[0].date) { add(last30, item); credit(model.last30); }
      if (day >= days[0].date) { add(week, item); credit(model.week); }
      if (day === todayKey) { add(today, item); credit(model.today); }
    }
    if (counted) threads++;
  }
  const ranking = [...models.values()].map(item => ({ ...item, cacheHitRate: rate(item) }))
    .sort((a, b) => b.total_tokens - a.total_tokens || a.model.localeCompare(b.model));
  return { total, today, week, days, last30, trend, history: calendar, months: [...months.values()],
    cacheHitRate: rate(total), activeDays30: trend.filter(day => day.total_tokens).length,
    models: ranking, estimate: estimateReport(ranking), estimates: Object.fromEntries(
      ['today', 'week', 'last30', 'month'].map(s => [s, estimateReport(ranking.map(m => m[s]))])),
    threads, events, files: files.length, asOf: now.toISOString(), quality };
}

function stamp(s) { return [s.dev, s.ino, s.size, s.mtimeMs, s.ctimeMs].join('/'); }

export function createTokenReader({ home = join(homedir(), '.codex'), now = () => new Date() } = {}) {
  let cache = new Map(), running;
  async function scan() {
    const quality = { skipped: 0, malformed: 0, oversized: 0, undated: 0, duplicates: 0, inherited: 0,
      noUsage: 0, estimates: 0, deltas: 0, reused: 0, appended: 0, unpriced: 0 };
    const entries = [], next = new Map(), files = [];
    await discover(join(home, 'sessions'), true, entries, quality);
    await discover(join(home, 'archived_sessions'), false, entries, quality);
    for (const path of entries) {
      let handle;
      try {
        const current = await lstat(path);
        if (!current.isFile() || current.nlink !== 1) { quality.skipped++; continue; }
        const saved = cache.get(path);
        if (saved?.stamp === stamp(current)) {
          quality.reused++;
          next.set(path, saved);
          files.push(saved.data);
          continue;
        }
        handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
        const s = await handle.stat();
        if (!s.isFile() || s.ino !== current.ino || s.dev !== current.dev || s.nlink !== 1) {
          quality.skipped++;
          continue;
        }
        const id = basename(path).match(/([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\.jsonl$/i)?.[1] ?? path;
        const parsed = await parseFile(handle, s, id, saved, quality);
        files.push(parsed.data);
        if (stamp(s) === stamp(await handle.stat())) next.set(path, { stamp: stamp(s), ...parsed });
      } catch { quality.skipped++; }
      finally { if (handle) await handle.close().catch(() => {}); }
    }
    cache = next;
    return aggregate(files, now(), quality);
  }
  return {
    read() {
      if (!running) running = scan().finally(() => { running = null; });
      return running;
    }
  };
}

// Spreadsheet-friendly aggregate export. No thread id, path, transcript,
// login information or pricing data is included.
export function usageCSV(report) {
  const cell = value => {
    const s = String(value);
    const text = /^\s*[=+\-@]/.test(s) ? "'" + s : s;
    return '"' + text.replaceAll('"', '""') + '"';
  };
  const rows = [['分类', '日期或模型', '输入', '其中缓存输入', '其中缓存写入', '输出', '其中推理输出', '总用量', '缓存命中率']];
  const row = (kind, label, data) => {
    const hit = data.input_tokens && data.cached_input_tokens <= data.input_tokens ?
      (100 * data.cached_input_tokens / data.input_tokens).toFixed(2) + '%' : '';
    rows.push([kind, label, ...FIELDS.map(k => data[k]), hit]);
  };
  row('汇总', '总计', report.total);
  row('汇总', '今日', report.today);
  row('汇总', '近7天', report.week);
  row('汇总', '近30天', report.last30);
  for (const m of report.models) row('模型', m.model, m);
  for (const m of report.months) row('月', m.date, m);
  for (const d of report.history) row('日', d.date, d);
  return '\ufeff' + rows.map(cols => cols.map(cell).join(',')).join('\r\n') + '\r\n';
}
