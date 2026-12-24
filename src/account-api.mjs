import { request } from 'node:http';
import { ACCOUNT_OPS, MAX_REQUEST, checkAction, publicError, fail } from './account-policy.mjs';
import { HOST, MEDIA_PORT } from './constants.mjs';

function reply(res, status, data) {
  if (res.destroyed) return;
  const message = JSON.stringify(data);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(message) });
  res.end(message);
}

// The caller already verified host, absence of Origin and the per-run bearer.
// Only fixed operations and typed metadata cross this boundary.
export async function serveAccount(req, res, accounts, active) {
  const op = req.url.slice('/accounts/'.length);
  if (!accounts || !ACCOUNT_OPS.includes(op)) return res.writeHead(404).end();
  if (req.method !== (op === 'list' ? 'GET' : 'POST')) return res.writeHead(405).end();
  try {
    let args = {};
    if (req.headers['transfer-encoding'] || req.headers['content-encoding']) fail('invalid');
    const size = Number(req.headers['content-length'] ?? 0);
    if (!Number.isSafeInteger(size) || size < 0 || size > MAX_REQUEST || (op === 'list' && size !== 0)) fail('invalid');
    if (op !== 'list') {
      if (req.headers['content-type'] !== 'application/json' || !size) fail('invalid');
      let length = 0;
      const chunks = [];
      for await (const b of req) {
        length += b.length;
        if (length > size) fail('invalid');
        chunks.push(b);
      }
      try { args = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks))); }
      catch { fail('invalid'); }
    }
    checkAction(op, args);
    const result = await accounts.run(op, args, () => !res.destroyed && active(), { panel: true });
    reply(res, 200, result);
  } catch (error) {
    const data = publicError(error);
    const status = ['busy', 'changed', 'duplicate', 'running'].includes(data.code) ? 409 :
      ['invalid', 'alias', 'confirm'].includes(data.code) ? 400 :
      data.code === 'missing' ? 404 : data.code === 'vaultLocked' ? 403 : 422;
    reply(res, status, data);
  }
}

export function requestAccount({ socketPath, bearer, ticket }, op, args) {
  checkAction(op, args);
  const body = op === 'list' ? null : Buffer.from(JSON.stringify(args));
  return new Promise((resolve, reject) => {
    const headers = { Host: HOST + ':' + MEDIA_PORT, Authorization: 'Bearer ' + bearer, 'X-Studio-Request': ticket };
    if (body) Object.assign(headers, { 'Content-Type': 'application/json', 'Content-Length': body.length });
    const req = request({
      host: HOST, port: MEDIA_PORT, socketPath, path: '/accounts/' + op, method: body ? 'POST' : 'GET',
      headers, agent: false, signal: AbortSignal.timeout(410000)
    }, res => {
      const chunks = [];
      let length = 0;
      res.on('data', b => {
        length += b.length;
        if (length > 256 * 1024) res.destroy(Error('invalid response'));
        else chunks.push(b);
      });
      res.once('error', reject);
      res.once('end', () => {
        try {
          const data = JSON.parse(Buffer.concat(chunks));
          if (typeof data?.ok !== 'boolean') fail('unavailable');
          resolve(data);
        } catch { reject(Error('invalid account response')); }
      });
    });
    req.once('error', reject);
    req.end(body);
  });
}
