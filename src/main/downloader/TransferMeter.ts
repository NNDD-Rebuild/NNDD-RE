/** 速度を求める範囲 (ms)。短いと数字が揺れ、長いと変化に追いつかない */
const WINDOW_MS = 8000;
/** 測り始めてからこの時間 (ms) が経つまでは、数字が大きく揺れるので出さない */
const MIN_ELAPSED_MS = 1000;

/** 秒 → M:SS / H:MM:SS */
function formatRemaining(sec: number): string {
  const s = Math.max(1, Math.ceil(sec));
  const pad = (n: number): string => String(n).padStart(2, '0');
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  return h > 0 ? `${h}:${pad(m)}:${pad(s % 60)}` : `${m}:${pad(s % 60)}`;
}

function formatSpeed(bytesPerSec: number): string {
  const mb = bytesPerSec / 1024 / 1024;
  return mb >= 1 ? `${mb.toFixed(1)} MB/s` : `${Math.round(bytesPerSec / 1024)} KB/s`;
}

/** セグメントの受信量から、ダウンロードの速度と残り時間を求める */
export class TransferMeter {
  /** 時刻と、その時点までの受信量。先頭が速度を測る起点 */
  private history: Array<{ at: number; total: number }> = [];
  private total = 0;
  private segments = 0;

  /** 測り直す (映像 → 音声のように、1 個あたりの大きさが変わるとき) */
  reset(): void {
    this.history = [{ at: Date.now(), total: 0 }];
    this.total = 0;
    this.segments = 0;
  }

  /**
   * 1 個受信した。bytes が 0 (前回までに取得済み) のものは、速度にも平均の大きさにも数えない。
   * 表示用の文字列 (`5.2 MB/s 残り 1:20`) を返す。まだ分からなければ空文字
   */
  add(bytes: number, remainingSegments: number): string {
    if (this.history.length === 0) this.reset();
    const now = Date.now();
    if (bytes > 0) {
      this.total += bytes;
      this.segments++;
      this.history.push({ at: now, total: this.total });
      while (this.history.length > 2 && this.history[1].at <= now - WINDOW_MS) this.history.shift();
    }
    const base = this.history[0];
    const elapsed = now - base.at;
    const received = this.total - base.total;
    if (received <= 0 || elapsed < MIN_ELAPSED_MS) return '';
    const bytesPerSec = received / (elapsed / 1000);
    const speed = formatSpeed(bytesPerSec);
    if (remainingSegments <= 0) return speed;
    const remainingSec = ((this.total / this.segments) * remainingSegments) / bytesPerSec;
    return `${speed} 残り ${formatRemaining(remainingSec)}`;
  }
}
