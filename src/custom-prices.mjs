import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { diskStamp, writePrivateJson } from './config.mjs';
import { excludedModel, officialRate } from './pricing.mjs';

const file = 'prices.json';
const validFx = n => Number.isFinite(n) && n > 0 && n <= 100 && Number(n.toFixed(6)) === n;
const withinLimit = data => Object.keys(data).length <= (Object.hasOwn(data, 'usdCny') ? 513 : 512);
const key = name => createHash('sha256').update(name).digest('hex');
const valid = value => value && typeof value === 'object' && !Array.isArray(value) &&
  Object.keys(value).length === 3 && ['input', 'cache', 'output'].every(k =>
    Object.hasOwn(value, k) && Number.isFinite(value[k]) && value[k] >= 0 && value[k] <= 1e6 &&
    Number(value[k].toFixed(6)) === value[k]);
const editable = m => !!m?.pricedUsage?.total_tokens && !excludedModel(m.model) && !officialRate(m.model);
function read(dir) {
  const folder = lstatSync(dir, { throwIfNoEntry: false });
  if (folder && (!folder.isDirectory() || folder.uid !== process.getuid() || folder.mode & 0o022)) throw Error('unsafe');
  const path = join(dir, file), stamp = diskStamp(path);
  if (stamp === 'absent') return { data: {}, stamp };
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const s = fstatSync(fd);
    if (!s.isFile() || s.nlink !== 1 || s.uid !== process.getuid() || s.mode & 0o077 || s.size > 131072 ||
        [s.dev, s.ino, s.size, s.ctimeMs, s.mtimeMs].join('/') !== stamp) throw Error('unsafe');
    const data = JSON.parse(readFileSync(fd, 'utf8'));
    if (!data || Array.isArray(data) || typeof data !== 'object' || !withinLimit(data) ||
        Object.entries(data).some(([k, v]) => k === 'usdCny' ? !validFx(v) : !/^[0-9a-f]{64}$/.test(k) || !valid(v)) ||
        diskStamp(path) !== stamp) throw Error('invalid prices');
    return { data, stamp };
  } finally { closeSync(fd); }
}

// Only an index into this mount's last explicit report may identify a model.
// No paths or model labels from the renderer are ever written to disk.
export function createCustomPrices(dir) {
  const versions = new WeakMap();
  return {
    attach(report) {
      if (!report.models?.length) return report;
      const result = { ...report, models: report.models.map(m => ({ ...m })) };
      try {
        const { data, stamp } = read(dir);
        versions.set(result, stamp);
        if (data.usdCny) result.usdCny = data.usdCny;
        for (const m of result.models) if (editable(m)) m.customPrice = data[key(m.model)] ?? null;
      } catch { result.priceError = true; }
      return result;
    },
    save(report, payload) {
      const { index, asOf, rates } = payload;
      const fx = Object.hasOwn(payload, 'usdCny');
      if (!report || !versions.has(report) || !Object.hasOwn(payload, 'asOf') || !report.asOf ||
          asOf !== report.asOf || Object.keys(payload).length !== (fx ? 2 : 3)) throw Error('invalid price request');
      if (fx) {
        if (payload.usdCny !== null && !validFx(payload.usdCny)) throw Error('invalid rate');
      } else if (!Number.isSafeInteger(index) || index < 0 || !editable(report.models[index]) ||
          !(rates === null || valid(rates))) throw Error('invalid price request');
      const { data, stamp } = read(dir);
      if (versions.get(report) !== stamp) throw Error('stale prices');
      const k = fx ? 'usdCny' : key(report.models[index].model);
      const value = fx ? payload.usdCny : rates;
      if (value === null) delete data[k];
      else data[k] = value;
      if (!withinLimit(data)) throw Error('price conflict');
      writePrivateJson(dir, file, data, stamp);
      versions.set(report, diskStamp(join(dir, file)));
      return true;
    }
  };
}
