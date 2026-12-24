import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export function workspace(t) {
  const dir = mkdtempSync(join(tmpdir(), 'czs-'));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));
  return dir;
}

export function mockVideo(dir, name = 'media.mp4') {
  const path = join(dir, name);
  const bytes = Buffer.alloc(1024, 99);
  bytes.write('ftypisom', 4);
  writeFileSync(path, bytes);
  return path;
}

export function candidate(id = 'C0DE') {
  return { id, type: 'page', url: 'app://-/index.html',
    webSocketDebuggerUrl: 'ws://127.0.0.1:9224/devtools/page/' + id };
}
