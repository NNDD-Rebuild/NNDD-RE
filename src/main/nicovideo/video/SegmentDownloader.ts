import fs from 'node:fs';
import path from 'node:path';
import type { HlsSegment } from '@shared/types';
import { type HlsFetcher, nicoHlsFetcher } from './HlsFetcher';
import { Aes128Decryptor } from './Aes128Decryptor';
import type { SegmentKeyLoader } from './segmentKeys';
import { createLogger } from '../../util/Logger';
import { RateLimiter } from '../../util/RateLimiter';
import { getConfigStore } from '../../config/ConfigStore';

const log = createLogger('SegmentDownloader');

export interface SegmentDownloadOptions {
  /** 保存先ディレクトリ */
  outputDir: string;
  /** AES-128 鍵バイナリ (暗号化時のみ) */
  key?: Buffer;
  /** AES-128 IV (暗号化時のみ) */
  iv?: Buffer;
  /** 並列数 (デフォルト 3) */
  concurrency?: number;
  /** リトライ回数 (デフォルト 3) */
  maxRetries?: number;
  /** リトライ間隔 (ms, デフォルト 5000) */
  retryWaitMs?: number;
  /** 進捗コールバック。bytes は今回受信した大きさ (取得済みで受信しなかったものは 0) */
  onProgress?: (done: number, total: number, bytes: number) => void;
  /** AbortController で中断可能 */
  signal?: AbortSignal;
  /** 帯域制限 (downloadAll 内で全ワーカー共有、未指定なら設定値から自動生成) */
  rateLimiter?: RateLimiter;
  /** 取得手段 (未指定ならニコニコのCookie付きHTTP) */
  fetcher?: HlsFetcher;
}

export interface SegmentDownloadAllOptions extends Omit<SegmentDownloadOptions, 'key' | 'iv'> {
  /** セグメントごとの復号鍵 */
  keys: SegmentKeyLoader;
  /** 先頭セグメントのメディアシーケンス番号 (IV が無いときに使う) */
  mediaSequence: number;
}

/**
 * HLS セグメントを並列ダウンロードし、復号後にディスク保存する。
 * 元: Niconicome V3 SegmentDownloader.cs
 *
 * 復号後のセグメントは {outputDir}/{segment.filename} に書く。
 * 既にファイルが存在する場合はスキップ (レジューム対応)。
 */
export class SegmentDownloader {
  /**
   * 単一セグメントをダウンロード+復号して保存。戻り値は受信した大きさ (取得済みなら 0)。
   */
  static async downloadOne(
    seg: HlsSegment,
    opts: SegmentDownloadOptions
  ): Promise<number> {
    const dest = path.join(opts.outputDir, seg.filename);
    if (fs.existsSync(dest) && fs.statSync(dest).size > 0) {
      // 既にダウンロード済み
      return 0;
    }

    const maxRetries = opts.maxRetries ?? 3;
    const retryWait = opts.retryWaitMs ?? 5000;
    let lastErr: unknown = null;

    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      if (opts.signal?.aborted) {
        throw new Error('aborted');
      }
      try {
        const ciphertext = await (opts.fetcher ?? nicoHlsFetcher).getBinary(seg.url, opts.signal);
        await opts.rateLimiter?.consume(ciphertext.length, opts.signal);
        const plaintext =
          opts.key && opts.iv
            ? Aes128Decryptor.decrypt(ciphertext, opts.key, opts.iv)
            : ciphertext;
        // 書きかけを取得済みとみなさないよう、別名で書いてから名前を変える
        const tmp = `${dest}.tmp`;
        await fs.promises.writeFile(tmp, plaintext);
        await fs.promises.rename(tmp, dest);
        return ciphertext.length;
      } catch (e) {
        if (opts.signal?.aborted) throw new Error('aborted');
        lastErr = e;
        log.warn(
          `segment ${seg.filename} download attempt ${attempt + 1}/${maxRetries + 1} failed:`,
          e
        );
        if (attempt < maxRetries) {
          await this.delay(retryWait, opts.signal);
        }
      }
    }
    throw new Error(
      `動画データを受信できませんでした (${maxRetries + 1}回試行): ${lastErr instanceof Error ? lastErr.message : String(lastErr)}`,
      { cause: lastErr }
    );
  }

  /**
   * セグメント群を並列ダウンロード。1 つでも取得できなければ残りを止め、すべて止まってから例外にする。
   * 中断されたときも例外にする。
   */
  static async downloadAll(
    segments: HlsSegment[],
    opts: SegmentDownloadAllOptions
  ): Promise<void> {
    fs.mkdirSync(opts.outputDir, { recursive: true });

    if (!opts.rateLimiter) {
      const rateLimitMbps = getConfigStore().get('downloadRateLimitMbps') ?? 0;
      if (rateLimitMbps > 0) {
        opts = { ...opts, rateLimiter: new RateLimiter((rateLimitMbps * 1_000_000) / 8) };
      }
    }

    const stop = new AbortController();
    const signal = opts.signal ? AbortSignal.any([opts.signal, stop.signal]) : stop.signal;
    const segOpts: SegmentDownloadOptions = { ...opts, signal };

    const concurrency = Math.max(1, opts.concurrency ?? 3);
    let done = 0;
    let idx = 0;
    const total = segments.length;

    const worker = async (): Promise<void> => {
      while (true) {
        if (signal.aborted) return;
        const i = idx++;
        if (i >= segments.length) return;
        const { key, iv } = await opts.keys.load(segments[i], opts.mediaSequence + i);
        const bytes = await this.downloadOne(segments[i], { ...segOpts, key, iv });
        done++;
        opts.onProgress?.(done, total, bytes);
      }
    };

    let failure: { error: unknown } | null = null;
    await Promise.all(
      Array.from({ length: concurrency }, () =>
        worker().catch((error) => {
          failure ??= { error };
          stop.abort();
        })
      )
    );
    if (opts.signal?.aborted) throw new Error('aborted');
    const failed = failure as { error: unknown } | null;
    if (failed) throw failed.error;
  }

  /** 待つ。中断されたら早く戻る */
  private static delay(ms: number, signal?: AbortSignal): Promise<void> {
    return new Promise((resolve) => {
      if (signal?.aborted) return resolve();
      const done = (): void => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', done);
        resolve();
      };
      const timer = setTimeout(done, ms);
      signal?.addEventListener('abort', done);
    });
  }
}
