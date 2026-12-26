/**
 * トークンバケット方式の帯域制限。
 * bytesPerSec <= 0 の場合は無制限として即座に consume() が解決する。
 *
 * 取得した分は先に差し引き、残量がマイナスになったら、その分が補充されるまで待つ。
 * 1回の量が1秒分の上限を超えても (低い制限値と大きなセグメントの組み合わせ)、待ち時間が延びるだけで必ず進む。
 */
export class RateLimiter {
  private tokens: number;
  private lastRefill: number;

  constructor(private readonly bytesPerSec: number) {
    this.tokens = bytesPerSec;
    this.lastRefill = Date.now();
  }

  /** signal が中断されたら、待たずに戻る */
  async consume(bytes: number, signal?: AbortSignal): Promise<void> {
    if (this.bytesPerSec <= 0) return;
    this.refill();
    this.tokens -= bytes;
    if (this.tokens >= 0 || signal?.aborted) return;
    const waitMs = (-this.tokens / this.bytesPerSec) * 1000;
    await new Promise<void>((resolve) => {
      const done = (): void => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', done);
        resolve();
      };
      const timer = setTimeout(done, waitMs);
      signal?.addEventListener('abort', done);
    });
  }

  private refill(): void {
    const now = Date.now();
    const elapsedSec = (now - this.lastRefill) / 1000;
    this.tokens = Math.min(this.bytesPerSec, this.tokens + elapsedSec * this.bytesPerSec);
    this.lastRefill = now;
  }
}
