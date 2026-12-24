import { fileURLToPath } from 'node:url';
import { homedir } from 'node:os';
import { join } from 'node:path';

export const ROOT = fileURLToPath(new URL('../', import.meta.url));
export const HOST = '127.0.0.1';
export const CDP_PORT = 9224;
export const MEDIA_PORT = 9225;
export const LABEL = 'com.codex.zh-studio';
export const LOG_PATH = join(homedir(), 'Library', 'Logs', 'codex-zh.log');
export const KEYCHAIN_SERVICE = 'codex-zh-studio-account';
export const BUNDLE_ID = 'com.openai.codex';
export const APPS = new Set([
  '/Applications/ChatGPT.app/Contents/MacOS/ChatGPT',
  '/Applications/Codex.app/Contents/MacOS/Codex'
]);
export const WORLD = 'com.codex.zh-studio.visual';
export const BINDING = '__codexZhRequest';
export const SLOT = '__codexZhStudio';
