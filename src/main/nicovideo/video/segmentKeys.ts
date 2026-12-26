import type { HlsKeyInfo, HlsSegment } from '@shared/types';
import type { HlsFetcher } from './HlsFetcher';

/** セグメントの復号に使う鍵と IV。暗号化されていなければ両方 undefined */
export interface SegmentKey {
  key?: Buffer;
  iv?: Buffer;
}

/**
 * セグメントごとの復号鍵を用意する (同じ鍵は 1 回だけ取得する)。
 * 鍵はプレイリストの途中で切り替わることがあるため、セグメントに付いた鍵の情報を使う。
 */
export class SegmentKeyLoader {
  private readonly keys = new Map<string, Promise<Buffer>>();

  constructor(
    private readonly fetcher: HlsFetcher,
    private readonly signal?: AbortSignal
  ) {}

  /** @param seq セグメントのメディアシーケンス番号 */
  async load(seg: HlsSegment, seq: number): Promise<SegmentKey> {
    if (!seg.key) return {};
    const key = await this.loadKey(seg.key);
    // IV が無い暗号化 HLS は、仕様上メディアシーケンス番号を IV にする
    return { key, iv: seg.key.iv ? parseIv(seg.key.iv) : sequenceIv(seq) };
  }

  /** 使う鍵を先に全て取得する */
  async preload(segments: HlsSegment[]): Promise<void> {
    for (const seg of segments) if (seg.key) await this.loadKey(seg.key);
  }

  private loadKey(info: HlsKeyInfo): Promise<Buffer> {
    let key = this.keys.get(info.url);
    if (!key) {
      key = this.fetcher.getBinary(info.url, this.signal);
      this.keys.set(info.url, key);
      // 失敗した結果は残さず、次に使うときに取り直す
      key.catch(() => this.keys.delete(info.url));
    }
    return key;
  }
}

/** "0xABCD..." 形式の IV を 16 バイトにする */
function parseIv(ivHex: string): Buffer {
  return Buffer.from(ivHex.trim().replace(/^0x/i, '').padStart(32, '0'), 'hex');
}

/** HLS 仕様の既定 IV: メディアシーケンス番号を 128bit ビッグエンディアンにしたもの */
function sequenceIv(seq: number): Buffer {
  const iv = Buffer.alloc(16);
  iv.writeBigUInt64BE(BigInt(seq), 8);
  return iv;
}
