import { parentPort } from 'node:worker_threads';
import fs from 'node:fs';
import path from 'node:path';

interface WriteRequest {
  id: number;
  filePath: string;
  buffer: ArrayBuffer;
  maxBytes: number;
}

interface WriteResponse {
  id: number;
  ok: boolean;
  error?: string;
  evicted?: string[];
}

/** 上限を超えたら、上限のこの割合になるまで消す (満杯のまま保存するたびに全件を調べ直さないための余裕) */
const EVICT_TO_RATIO = 0.9;

/** フォルダごとの合計サイズ。最初の保存で全件を調べ、以降は保存した分を足す (多めにずれるが、上限を超えたときに調べ直す) */
const totals = new Map<string, number>();

function listFiles(dir: string): { path: string; name: string; size: number; mtime: number }[] {
  const entries = [];
  for (const name of fs.readdirSync(dir)) {
    const p = path.join(dir, name);
    const stat = fs.statSync(p, { throwIfNoEntry: false });
    if (stat?.isFile()) entries.push({ path: p, name, size: stat.size, mtime: stat.mtimeMs });
  }
  return entries;
}

function evictIfNeeded(dir: string, addedBytes: number, maxBytes: number): string[] {
  const known = totals.get(dir);
  if (known !== undefined) totals.set(dir, known + addedBytes);
  if (maxBytes <= 0 || (known !== undefined && known + addedBytes <= maxBytes)) return [];
  const evicted: string[] = [];
  try {
    const entries = listFiles(dir);
    let total = entries.reduce((s, e) => s + e.size, 0);
    if (total > maxBytes) {
      entries.sort((a, b) => a.mtime - b.mtime);
      for (const entry of entries) {
        if (total <= maxBytes * EVICT_TO_RATIO) break;
        try {
          fs.unlinkSync(entry.path);
          evicted.push(entry.name);
          total -= entry.size;
        } catch { /* 使用中等で消せないファイルは次回の掃除に回す */ }
      }
    }
    totals.set(dir, total);
  } catch { /* ディレクトリが読めなければ何も消さない */ }
  return evicted;
}

parentPort?.on('message', (msg: WriteRequest) => {
  try {
    // 途中で終了しても書きかけをキャッシュ済みとみなさないよう、別名で書いてから名前を変える
    const tmp = `${msg.filePath}.tmp`;
    fs.writeFileSync(tmp, Buffer.from(msg.buffer));
    fs.renameSync(tmp, msg.filePath);
    const evicted = evictIfNeeded(path.dirname(msg.filePath), msg.buffer.byteLength, msg.maxBytes);
    const res: WriteResponse = { id: msg.id, ok: true, evicted };
    parentPort?.postMessage(res);
  } catch (e) {
    const res: WriteResponse = { id: msg.id, ok: false, error: String(e) };
    parentPort?.postMessage(res);
  }
});
