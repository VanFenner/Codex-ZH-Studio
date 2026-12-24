import { spawn } from 'node:child_process';
import { homedir } from 'node:os';
import { KEYCHAIN_SERVICE } from './constants.mjs';
import { fail, MAX_AUTH, validId, zeroBuffer } from './account-policy.mjs';

// JXA sees CFString constants as Ref objects. Bridge them to distinct NSString
// keys, and bind CFTypeRef* to an Objective-C object output parameter.
function keychainBridge() {
  ObjC.import('Foundation');
  ObjC.import('Security');
  ObjC.bindFunction('CFRetain', ['id', ['void *']]);
  ObjC.bindFunction('SecItemCopyMatching', ['int', ['id', 'id *']]);
  ObjC.bindFunction('SecItemAdd', ['int', ['id', 'void *']]);
  ObjC.bindFunction('SecItemUpdate', ['int', ['id', 'id']]);
  ObjC.bindFunction('SecItemDelete', ['int', ['id']]);
}

function nativeSecurity() {
  return {
    interaction(enable) { return $.SecKeychainSetUserInteractionAllowed(enable); },
    lookup(query) {
      const result = Ref();
      const status = Number($.SecItemCopyMatching(query, result));
      return { status, value: status === 0 ? result[0] : null };
    },
    add(query) { return $.SecItemAdd(query, null); },
    update(query, attrs) { return $.SecItemUpdate(query, attrs); },
    remove(query) { return $.SecItemDelete(query); }
  };
}

// Raw data enters via stdin and leaves via a dedicated binary pipe. The script
// has no file path or generic service selector. stdout carries one OSStatus.
function vaultOperation(args, api, service) {
  const [op, id, interaction] = args;
  if (args.length !== 3 || !/^[a-f0-9-]{36}$/.test(id) || !/^[01]$/.test(interaction)) return -50;
  const mode = api.interaction(interaction === '1');
  if (Number(mode) !== 0) return mode;
  const key = ref => $.CFRetain(ref);
  const query = $.NSMutableDictionary.alloc.init;
  query.setObjectForKey(key($.kSecClassGenericPassword), key($.kSecClass));
  query.setObjectForKey($(service), key($.kSecAttrService));
  query.setObjectForKey($(id), key($.kSecAttrAccount));
  // Synchronizable is intentionally omitted. Only local, non-sync items match.
  if (op === 'get' || op === 'probe') {
    query.setObjectForKey(key($.kSecMatchLimitOne), key($.kSecMatchLimit));
    query.setObjectForKey($(true), key(op === 'get' ? $.kSecReturnData : $.kSecReturnAttributes));
    const result = api.lookup(query);
    if (op === 'get' && Number(result.status) === 0) {
      if (!result.value || !Number(result.value.length) || result.value.length > 262144) return -50;
      const output = $.NSFileHandle.alloc.initWithFileDescriptorCloseOnDealloc(3, false);
      output.writeData(result.value);
    }
    return result.status;
  }
  if (op === 'remove') return api.remove(query);
  if (op !== 'add' && op !== 'update') return -50;
  const bytes = $.NSFileHandle.fileHandleWithStandardInput.readDataToEndOfFile;
  if (!Number(bytes.length) || bytes.length > 262144) return -50;
  if (op === 'add') {
    query.setObjectForKey(bytes, key($.kSecValueData));
    return api.add(query);
  }
  const attrs = $.NSMutableDictionary.alloc.init;
  attrs.setObjectForKey(bytes, key($.kSecValueData));
  return api.update(query, attrs);
}

export const JXA_BRIDGE = keychainBridge.toString() + '\n' + vaultOperation.toString();
export const KEYCHAIN_SCRIPT = JXA_BRIDGE + '\n' + nativeSecurity.toString() +
  '\nfunction run(args) { try { keychainBridge(); return String(vaultOperation(args, nativeSecurity(), ' +
  JSON.stringify(KEYCHAIN_SERVICE) + ')); } catch (_) { return "-1"; } }';

export function runKeychain(args, input) {
  return new Promise((resolve, reject) => {
    const child = spawn('/usr/bin/osascript', ['-l', 'JavaScript', '-e', KEYCHAIN_SCRIPT, ...args], {
      env: { PATH: '/usr/bin:/bin', HOME: homedir() }, stdio: ['pipe', 'pipe', 'ignore', 'pipe'],
      timeout: 60000
    });
    const chunks = [];
    let length = 0, status = '', bad = false;
    const error = () => { bad = true; };
    for (const source of [child, child.stdin, child.stdout, child.stdio[3]]) source.on('error', error);
    child.stdout.on('data', b => {
      if (b.length > 32 || status.length > 32) bad = true;
      else status += b.toString('ascii');
    });
    child.stdio[3].on('data', b => {
      length += b.length;
      if (length > MAX_AUTH) { bad = true; zeroBuffer(b); }
      else chunks.push(b);
    });
    child.on('close', code => {
      try {
        if (bad || code !== 0 || !/^-?\d{1,10}\n?$/.test(status)) return reject(Error('keychain transport'));
        resolve({ status: Number(status), bytes: length ? Buffer.concat(chunks) : null });
      } finally { for (const b of chunks) zeroBuffer(b); }
    });
    child.stdin.end(input ?? undefined);
  });
}

export function createKeychain(invoke = runKeychain) {
  async function action(op, id, allowInteraction, input) {
    if (!validId(id) || typeof allowInteraction !== 'boolean') fail('invalid');
    if (['update', 'add'].includes(op) && (!Buffer.isBuffer(input) || !input.length || input.length > MAX_AUTH)) {
      fail('invalid');
    }
    let result;
    try { result = await invoke([op, id, allowInteraction ? '1' : '0'], input); }
    catch { fail('vault'); }
    const { status, bytes } = result;
    if (status === 0 && op === 'get' && Buffer.isBuffer(bytes) && bytes.length && bytes.length <= MAX_AUTH) return bytes;
    zeroBuffer(bytes);
    if (status === -25300 && ['get', 'probe', 'remove'].includes(op)) return null;
    if ([-25308, -25293, -128, -25291].includes(status)) fail('vaultLocked');
    if (status !== 0 || op === 'get') fail('vault');
    return true;
  }
  return {
    probe: (id, allowInteraction = false) => action('probe', id, allowInteraction),
    get: (id, allowInteraction) => action('get', id, allowInteraction),
    write: (id, bytes, replacing) => action(replacing ? 'update' : 'add', id, true, bytes),
    remove: id => action('remove', id, true)
  };
}
