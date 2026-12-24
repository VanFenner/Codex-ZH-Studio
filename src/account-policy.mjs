import { createHash } from 'node:crypto';

export const MAX_AUTH = 256 * 1024;
export const MAX_REQUEST = 2048;
export const ACCOUNT_OPS = ['list', 'refresh', 'save', 'rename', 'remove', 'switch', 'add-new'];
export const validId = value => typeof value === 'string' &&
  /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(value);
const errors = Object.freeze({
  invalid: '账号参数无效，请检查编号与别名。',
  alias: '别名须为 1–24 个字，限文字、数字、空格、括号、短横线和下划线。请勿填写密钥。',
  duplicate: '已有同名档案，请换一个别名。',
  confirm: '请确认本次操作及其影响。',
  busy: '另一项账号操作正在进行，请稍后重试。',
  verifyFirst: '请刷新登录状态后再移除其他账号的存档。',
  unsafe: '文件路径、归属或权限不安全，已停止操作。',
  metadata: '账号清单格式或权限异常，已保留原文件。',
  storage: '仅支持默认目录中的单账号文件存储。请核对 Codex 存储设置。',
  unsupported: '登录格式不受支持。请使用单账号 ChatGPT 登录，保留其他登录方式的原始数据。',
  signedOut: '没有可保存的本地登录，请先在官方客户端登录。',
  missing: '找不到该账号档案，请刷新清单。',
  vaultMissing: '钥匙串没有该档案。请在原账号登录后重新存档。',
  vaultLocked: '钥匙串待授权。请手动刷新或重试。',
  vault: '钥匙串操作失败。请检查本机权限和钥匙串状态。',
  mismatch: '档案与账号标识不匹配，已停止操作。',
  changed: '当前登录或应用状态已经变化，请核对后重试。',
  running: '请先手动完全退出 Codex，或明确选择确认并重启。',
  app: '无法核实本机 Codex 应用身份或进程状态。',
  quit: 'Codex 尚未正常退出，未改动当前登录。',
  cdpBusy: '无法确认 9224 已释放，已停止启动。请等待端口释放后手动打开 Codex。',
  write: '未能完成登录文件写入，已保留或恢复原登录。',
  launch: '重新打开 Codex 失败，请核对原登录后手动打开。',
  recovery: '无法确认恢复状态。请暂停切换，核对客户端和本机登录，不要删除存档。',
  cancelled: '操作来源已失效，已取消。',
  unavailable: '账号服务不可用，请核对本机配置。'
});
export class AccountError extends Error {
  constructor(code) {
    const key = Object.hasOwn(errors, code) ? code : 'unavailable';
    super(errors[key]);
    this.code = key;
  }
}
export function fail(code) { throw new AccountError(code); }
export function publicError(error) {
  const e = new AccountError(error instanceof AccountError ? error.code : 'unavailable');
  return { ok: false, code: e.code, message: e.message };
}
export const zeroBuffer = data => { if (Buffer.isBuffer(data)) data.fill(0); };
export const plainObject = obj => !!obj && typeof obj === 'object' && !Array.isArray(obj) &&
  Object.getPrototypeOf(obj) === Object.prototype;
export const exact = (obj, allowed) => plainObject(obj) && Object.keys(obj).every(key => allowed.includes(key));
export function checkAlias(alias) {
  if (typeof alias !== 'string' || !/^[\p{L}\p{M}\p{N} ()（）_-]{1,24}$/u.test(alias) ||
      alias !== alias.trim() || !/[\p{L}\p{N}]/u.test(alias) || /^(sk-|eyJ|bearer |token |password |secret |api[_ -]?key)/i.test(alias)) fail('alias');
  return alias;
}
export const aliasKey = s => s.normalize('NFKC').replace(/\s+/g, ' ').toLowerCase();

export function checkAction(op, args) {
  if (!ACCOUNT_OPS.includes(op)) fail('invalid');
  const allowed = {
    list: [], refresh: [], save: ['alias'], rename: ['id', 'alias'], remove: ['id', 'confirm'],
    switch: ['id', 'confirm', 'relaunch'], 'add-new': ['confirm', 'relaunch']
  }[op];
  if (!exact(args, allowed)) fail('invalid');
  if (allowed.includes('id') && !validId(args.id)) fail('invalid');
  if (op === 'rename' || Object.hasOwn(args, 'alias')) checkAlias(args.alias);
  if (allowed.includes('confirm') && args.confirm !== true) fail('confirm');
  if (Object.hasOwn(args, 'relaunch') && typeof args.relaunch !== 'boolean') fail('invalid');
}

const nonempty = value => typeof value === 'string' && value.length > 0 && !/\s/.test(value);
const identityPart = value => nonempty(value) && value.length <= 256 && !/[\0-\x1f\x7f]/.test(value);

// The local ID token is used only for deduplication and a masked display hint.
// Claims are not proof of identity or an authorization decision.
export function inspectLogin(bytes) {
  if (!Buffer.isBuffer(bytes) || !bytes.length || bytes.length > MAX_AUTH) fail('unsupported');
  let decoded;
  try {
    const data = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
    if (!exact(data, ['auth_mode', 'OPENAI_API_KEY', 'tokens', 'last_refresh', 'agent_identity',
      'personal_access_token', 'bedrock_api_key', 'bedrock_access_keys']) ||
      (data.auth_mode != null && data.auth_mode !== 'chatgpt') || data.OPENAI_API_KEY != null ||
      data.agent_identity != null || data.personal_access_token != null ||
      data.bedrock_api_key != null || data.bedrock_access_keys != null) fail('unsupported');
    const t = data.tokens;
    if (!exact(t, ['id_token', 'access_token', 'refresh_token', 'account_id', 'oauth_provenance', 'login_owner_id']) ||
        !nonempty(t.access_token) || !nonempty(t.refresh_token) || !nonempty(t.id_token)) fail('unsupported');
    const parts = t.id_token.split('.');
    if (parts.length !== 3 || !/^[A-Za-z0-9_-]+$/.test(parts[1])) fail('unsupported');
    decoded = Buffer.from(parts[1], 'base64url');
    const claims = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(decoded));
    const auth = claims['https://api.openai.com/auth'];
    const email = claims.email ?? claims['https://api.openai.com/profile']?.email;
    const user = auth?.chatgpt_user_id || auth?.user_id || claims.sub;
    const workspace = t.account_id || auth?.chatgpt_account_id;
    if (!identityPart(user) || !identityPart(workspace) ||
        (t.account_id && auth?.chatgpt_account_id && t.account_id !== auth.chatgpt_account_id)) fail('unsupported');
    const identity = createHash('sha256').update('czs:chatgpt:v1\0').update(user).update('\0').update(workspace).digest('hex');
    const partsEmail = typeof email === 'string' && /^([a-z0-9])[^@\s]*@([a-z0-9])[^@\s]*$/i.exec(email);
    return { identity, email: partsEmail ? partsEmail[1] + '•••@' + partsEmail[2] + '•••' : '' };
  } catch { fail('unsupported'); }
  finally { zeroBuffer(decoded); }
}

export function validateRecords(records) {
  if (!Array.isArray(records) || records.length > 256) fail('metadata');
  const seen = new Set();
  const date = v => typeof v === 'string' && Number.isFinite(Date.parse(v)) && new Date(v).toISOString() === v;
  for (const a of records) {
    if (!exact(a, ['id', 'email', 'alias', 'identity', 'createdAt', 'updatedAt']) ||
        !validId(a.id) || typeof a.email !== 'string' || !/^(?:[a-z0-9]•••@[a-z0-9]•••)?$/i.test(a.email) ||
        typeof a.identity !== 'string' || !/^[a-f0-9]{64}$/.test(a.identity) ||
        !date(a.createdAt) || !date(a.updatedAt)) fail('metadata');
    try { checkAlias(a.alias); } catch { fail('metadata'); }
    for (const key of ['id-' + a.id, 'identity-' + a.identity, 'alias-' + aliasKey(a.alias)]) {
      if (seen.has(key)) fail('metadata');
      seen.add(key);
    }
  }
  return records;
}
