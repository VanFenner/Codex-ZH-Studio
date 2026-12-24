// USD / million text tokens, Standard processing. Source and model pages:
// https://developers.openai.com/api/docs/pricing/
// https://developers.openai.com/api/docs/models/{model}
// Each triple is uncached input, cached input, output. Null means unavailable.
export const PRICE_DATE = '2026-12-24';
// First billable local calendar day. Never advance this when updating prices.
export const BILLING_FROM = '2026-12-24';
export const SHORT_LIMIT = 272000;
// Offline reference, USD to CNY. CFETS central parity, 2026-12-23.
export const FX = Object.freeze({ rate: 6.7081, date: '2026-12-23' });
const table = new Map();
for (const [id, ...prices] of [
  ['gpt-6.3-astra', 8, 0.4, 40, 16, 0.8, 60],
  ['gpt-6.2-sol', 2, 0.1, 10, 4, 0.2, 15],
  ['gpt-6.1-terra', 1, 0.05, 5, 2, 0.1, 7.5],
  ['gpt-6-luna', 0.1, 0.01, 0.5, 0.2, 0.02, 0.75],
  ['gpt-6.2-astra', 8, 0.4, 40, 16, 0.8, 60],
  ['gpt-6-astra', 10, 1, 50, 20, 2, 75],
  ['gpt-6.1-sol', 2, 0.1, 10, 4, 0.2, 15],
  ['gpt-6-sol', 2, 0.2, 10, 4, 0.4, 15],
  ['gpt-5.6-sol', 5, 0.5, 30, 10, 1, 45],
  ['gpt-5.6-terra', 2, 0.2, 12, 4, 0.4, 18],
  ['gpt-5.6-luna', 0.2, 0.02, 1.2, 0.4, 0.04, 1.8],
  ['gpt-5.5', 5, 0.5, 30, 10, 1, 45],
  ['gpt-5.5-pro', 30, null, 180, 60, null, 270],
  ['gpt-5.4', 2.5, 0.25, 15, 5, 0.5, 22.5],
  ['gpt-5.4-pro', 30, null, 180, 60, null, 270],
  ['gpt-5.4-mini', 0.75, 0.075, 4.5],
  ['gpt-5.4-nano', 0.2, 0.02, 1.25],
  ['gpt-5.2', 1.75, 0.175, 14],
  ['gpt-5.2-pro', 21, null, 168],
  ['gpt-5.1', 1.25, 0.125, 10],
  ['gpt-4.1', 2, 0.5, 8],
  ['gpt-4.1-mini', 0.4, 0.1, 1.6],
  ['gpt-4o', 2.5, 1.25, 10],
  ['gpt-4o-mini', 0.15, 0.075, 0.6],
  ['gpt-5.3-codex', 1.75, 0.175, 14],
  ['gpt-5.2-codex', 1.75, 0.175, 14],
  ['gpt-5.1-codex', 1.25, 0.125, 10],
  ['gpt-5.1-codex-max', 1.25, 0.125, 10],
  ['gpt-5.1-codex-mini', 0.25, 0.025, 2],
  ['gpt-5-codex', 1.25, 0.125, 10],
  ['gpt-5', 1.25, 0.125, 10],
  ['gpt-5-mini', 0.25, 0.025, 2],
  ['gpt-5-nano', 0.05, 0.005, 0.4],
]) {
  const triple = ([input, cache, output]) => Object.freeze({ input, cache, output });
  const short = triple(prices);
  const long = prices.length === 6 ? triple(prices.slice(3)) : null;
  table.set(id, Object.freeze({ id, short, long, limit: long ? SHORT_LIMIT : null }));
}

export function officialRate(name) {
  if (typeof name !== 'string') return null;
  const id = name.toLowerCase().replace(/^openai\//, '');
  if (table.has(id)) return table.get(id);
  const dated = /^(.+)-(20\d\d-\d\d-\d\d)$/.exec(id);
  if (!dated || !Number.isFinite(Date.parse(dated[2])) ||
      new Date(dated[2]).toISOString().slice(0, 10) !== dated[2]) return null;
  return table.get(dated[1]) ?? null;
}

export function excludedModel(name) {
  return name === '未标注' || /^(?:openai\/)?codex-auto-review(?:-|$)/i.test(name);
}

export function newQuote(name) {
  const rate = officialRate(name);
  if (!rate) return null;
  return { ...rate, covered: 0, shortRequests: 0, longRequests: 0, shortCost: 0, longCost: 0, usd: 0, saved: 0 };
}

// Called only after validity, duplicate and inheritance checks. A cumulative
// difference may cover multiple calls, so it cannot determine the context tier.
export function addRequest(quote, item, delta) {
  if (!quote || delta && quote.long) return;
  const long = quote.long && item.input_tokens > quote.limit;
  const p = long ? quote.long : quote.short;
  const cached = item.cached_input_tokens;
  if (p.cache === null && cached) return;
  const amount = ((item.input_tokens - cached) * p.input + cached * (p.cache ?? 0) +
    item.output_tokens * p.output) / 1e6;
  quote.covered += item.total_tokens;
  quote.saved += cached * (p.input - (p.cache ?? p.input)) / 1e6;
  if (long) { quote.longRequests++; quote.longCost += amount; }
  else { if (!delta) quote.shortRequests++; quote.shortCost += amount; }
  quote.usd = quote.shortCost + quote.longCost;
}

export function estimateReport(models) {
  const result = { asOf: PRICE_DATE, from: BILLING_FROM, currency: 'USD', tier: 'standard', usd: 0, covered: 0,
    missing: 0, longRequests: 0, pricedModels: 0, saved: 0, fx: FX };
  for (const m of models) {
    const q = m.pricing;
    result.missing += m.billingTokens - (q?.covered ?? 0);
    if (!q?.covered) continue;
    result.covered += q.covered;
    result.usd += q.usd;
    result.saved += q.saved;
    result.longRequests += q.longRequests;
    result.pricedModels++;
  }
  return { ...result, cny: result.usd * result.fx.rate, savedCny: result.saved * result.fx.rate };
}
