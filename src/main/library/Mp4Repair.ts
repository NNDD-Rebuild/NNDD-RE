import fs from 'node:fs';
import path from 'node:path';
import type { Mp4RepairProgress, Mp4RepairResult } from '@shared/types';
import { normalizeMp4EditLists } from '../nicovideo/video/Mp4EditListFix';
import { createLogger } from '../util/Logger';
import { toUserFriendlyErrorMessage } from '@shared/utils/errorMessage';

const log = createLogger('Mp4Repair');

/** ダウンロード中のファイルを触らないよう、更新からこの時間以内のものは対象外にする */
const RECENT_MS = 60_000;

const yieldToEventLoop = (): Promise<void> => new Promise((r) => setImmediate(r));

export interface RepairLibraryMp4Options {
  rootDir: string;
  /** true なら書き換えず、直す必要があるファイルを数えるだけ */
  dryRun: boolean;
  signal?: AbortSignal;
  onProgress?: (progress: Mp4RepairProgress) => void;
}

/**
 * ライブラリ内の mp4 を、本家 NNDD で再生できる形に直す (mediabunny 出力の edit list の補正)。
 * 書き換えるのは moov のみで、更新日時は保たれる。
 */
export async function repairLibraryMp4(opts: RepairLibraryMp4Options): Promise<Mp4RepairResult> {
  const { rootDir, dryRun, signal, onProgress } = opts;
  const result: Mp4RepairResult = { dryRun, scanned: 0, targets: [], failed: [], cancelled: false };

  // 1. mp4 を列挙 (総数を出すため先に数える)
  const files: string[] = [];
  const stack = [rootDir];
  while (stack.length > 0 && !signal?.aborted) {
    const dir = stack.pop() as string;
    try {
      for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, ent.name);
        if (ent.isDirectory()) stack.push(full);
        else if (ent.isFile() && path.extname(ent.name).toLowerCase() === '.mp4') files.push(full);
      }
    } catch (e) {
      result.failed.push({ path: dir, error: toUserFriendlyErrorMessage(e) });
    }
    onProgress?.({ total: null, done: 0, targets: 0, current: dir });
    await yieldToEventLoop();
  }

  // 2. 1 件ずつ調べる / 直す
  let lastSentAt = 0;
  for (const full of files) {
    if (signal?.aborted) break;
    result.scanned++;
    try {
      if (Date.now() - fs.statSync(full).mtimeMs >= RECENT_MS && normalizeMp4EditLists(full, dryRun)) {
        result.targets.push(full);
      }
    } catch (e) {
      result.failed.push({ path: full, error: toUserFriendlyErrorMessage(e) });
    }
    const now = Date.now();
    if (now - lastSentAt >= 100 || result.scanned === files.length) {
      lastSentAt = now;
      onProgress?.({ total: files.length, done: result.scanned, targets: result.targets.length, current: full });
      // main プロセスを止めないよう、イベントループに戻す
      await yieldToEventLoop();
    }
  }
  result.cancelled = signal?.aborted === true;
  log.info('mp4 の本家互換修復', {
    dryRun,
    cancelled: result.cancelled,
    scanned: result.scanned,
    targets: result.targets.length,
    failed: result.failed.length
  });
  return result;
}
