import type { MyListAutoDownloader } from './MyListAutoDownloader';
import { getConfigStore } from '../config/ConfigStore';
import { createLogger } from '../util/Logger';

const log = createLogger('MylistRenew');

const MIN_INTERVAL_MIN = 15;
/** 1日。長すぎると setTimeout の上限を超えて連続実行になる */
const MAX_INTERVAL_MIN = 24 * 60;
const MIN_LIST_DELAY_SEC = 1;
const MAX_LIST_DELAY_SEC = 600;
/** 起動直後は、ログイン状態の復元やほかの通信と重なるので少し待つ */
const STARTUP_DELAY_MS = 15_000;

function clamp(value: unknown, min: number, max: number, fallback: number): number {
  return Math.min(max, Math.max(min, Number(value) || fallback));
}

/**
 * 登録しているマイリストを自動で更新する (未再生の件数の更新だけ。ダウンロードはしない)。
 * 元: src/org/mineap/nndd/myList/MyListRenewScheduler.as
 */
export class MylistRenewScheduler {
  private timer: NodeJS.Timeout | null = null;

  constructor(private readonly autoDl: MyListAutoDownloader) {}

  /** 起動時に1回呼ぶ。設定が「起動時だけ」「一定間隔」なら、少し待ってから更新する */
  start(): void {
    if (getConfigStore().get('mylistRenew').mode !== 'off') this.schedule(STARTUP_DELAY_MS);
  }

  /** 設定の変更を反映する。次の更新は、今から設定した間隔が過ぎた後 */
  apply(): void {
    this.stop();
    this.scheduleNext();
  }

  stop(): void {
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
    this.autoDl.cancelBackgroundRenew();
  }

  private scheduleNext(): void {
    const { mode, intervalMin } = getConfigStore().get('mylistRenew');
    if (mode === 'interval') this.schedule(clamp(intervalMin, MIN_INTERVAL_MIN, MAX_INTERVAL_MIN, 30) * 60_000);
  }

  private schedule(delayMs: number): void {
    const timer = setTimeout(() => void this.run(timer), delayMs);
    this.timer = timer;
  }

  private async run(timer: NodeJS.Timeout): Promise<void> {
    try {
      const delaySec = clamp(getConfigStore().get('mylistRenew').listDelaySec, MIN_LIST_DELAY_SEC, MAX_LIST_DELAY_SEC, 1);
      const results = Object.values(await this.autoDl.renewAll(false, { background: true, delayMs: delaySec * 1000 }));
      log.info(`renewed ${results.length} mylists (failed: ${results.filter((r) => r.error).length})`);
    } catch (e) {
      log.warn('renew failed:', e);
    }
    // 更新が終わってから次を予約する (時間がかかっても重ならない)。途中で設定が変わっていたら、予約はそちらに任せる
    if (this.timer === timer) this.scheduleNext();
  }
}
