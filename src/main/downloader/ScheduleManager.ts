import type { Schedule } from '@shared/types';
import { ScheduleTargetType } from '@shared/types';
import { LibraryManager } from '../db/LibraryManager';
import { MyListAutoDownloader } from './MyListAutoDownloader';
import { SeriesAutoDownloader } from './SeriesAutoDownloader';
import { FollowUserAutoDownloader } from './FollowUserAutoDownloader';
import { NicoEndpoint } from '@shared/constants/api';
import { NicoContext } from '../nicovideo/NicoContext';
import { AccountManager } from '../nicovideo/auth/AccountManager';
import { createLogger } from '../util/Logger';

const log = createLogger('Scheduler');

/** 失敗したスケジュールをやり直すまでの間隔 (分)。すべて失敗したら次の設定時刻まで待つ */
const RETRY_INTERVALS_MIN = [2, 5, 15, 30, 60];

/**
 * スケジュール実行マネージャ。
 *
 * 元: src/org/mineap/nndd/download/ScheduleManager.as
 *
 * - 起動時と1分ごとに現在時刻と曜日をチェック
 * - 前回実行以降に設定時刻を過ぎている有効なスケジュールがあれば、
 *   対象種別(マイリスト/シリーズ/フォロー投稿者)に応じた更新+自動DLを1件ずつ順番に発火
 * - 二重実行しないように lastRun を記録
 */
export class ScheduleManager {
  private intervalId: NodeJS.Timeout | null = null;
  private running = false;
  /** スケジュールID → 失敗した回数と、次にやり直す時刻 */
  private readonly retries = new Map<string, { count: number; nextAt: number }>();

  constructor(
    private readonly library: LibraryManager,
    private readonly mylistDownloader: MyListAutoDownloader,
    private readonly seriesDownloader: SeriesAutoDownloader,
    private readonly followUserDownloader: FollowUserAutoDownloader
  ) {}

  /** スケジュール監視を開始 */
  start(): void {
    this.stop();
    log.info('scheduler started');
    this.intervalId = setInterval(() => this.tick(), 60_000); // 1分毎
    // 初回は即座にチェック (起動時刻が分跨ぎだった場合の取り逃がし防止)
    this.tick();
  }

  stop(): void {
    if (this.intervalId !== null) {
      clearInterval(this.intervalId);
      this.intervalId = null;
    }
  }

  private async tick(): Promise<void> {
    // 前回の tick が実行中なら重ねない (スケジュールは1件ずつ順番に処理する)
    if (this.running) return;
    this.running = true;
    try {
      const now = new Date();
      // 実行に使う Cookie は今のアカウントのものなので、今のアカウントのスケジュールだけ実行する。
      // 実行中に切り替わっても、始めたアカウントの行として扱えるよう account を渡す
      const account = AccountManager.key;
      const schedules = this.library.scheduleDao.list(account);
      for (const s of schedules) {
        // 実行中にアカウントが切り替わったら、残りは元のアカウントに戻ったときに実行する (Cookie が別人のものになるため)
        if (AccountManager.key !== account) break;
        if (!this.isDue(s, now)) continue;
        if ((this.retries.get(s.id)?.nextAt ?? 0) > Date.now()) continue;
        await this.execute(account, s, now);
      }
    } finally {
      this.running = false;
    }
  }

  /**
   * 実行すべきか判定する。
   * - 直近の設定時刻 (対象曜日、現在時刻以前、最大7日前まで遡る) を求め、最終実行がそれより前なら実行する。
   *   前回実行から今回までの間に設定時刻を過ぎていれば、何日空いていても1回だけ実行する
   *   (起動していなかった・スリープ中だった分の取り逃がしを拾う)
   * - 追加・時刻の変更・有効化より前の設定時刻は、取り逃がしではないので実行しない
   */
  private isDue(s: Schedule, now: Date): boolean {
    if (!s.enabled) return false;
    const [h, m] = s.time.split(':').map(Number);
    if (!Number.isFinite(h) || !Number.isFinite(m)) return false;
    let latest: Date | null = null;
    for (let back = 0; back <= 7 && !latest; back++) {
      const d = new Date(now.getFullYear(), now.getMonth(), now.getDate() - back, h, m, 0, 0);
      if (d <= now && s.daysOfWeek.includes(d.getDay())) latest = d;
    }
    if (!latest) return false;
    // 設定時刻と同じ分のうちに追加した場合は実行するよう、分単位で比べる
    const activeSinceMin = s.activeSince ? Math.floor(s.activeSince.getTime() / 60_000) : 0;
    if (Math.floor(latest.getTime() / 60_000) < activeSinceMin) return false;
    return !s.lastRun || s.lastRun < latest;
  }

  /** 投稿者の表示名を取得する。通信に失敗したら例外にする (ID 名のフォルダに分かれて保存されないよう、後でやり直す) */
  private async resolveUserName(userId: string): Promise<string> {
    const res = await NicoContext.get().http.getJson<{ data?: { user?: { nickname?: string } } }>(
      NicoEndpoint.user(userId),
      { timeoutMs: 8000 }
    );
    return res.data?.user?.nickname || userId;
  }

  private async execute(account: string, s: Schedule, now: Date): Promise<void> {
    const targetType = s.targetType || ScheduleTargetType.MYLIST;
    log.info(`executing schedule: ${s.name} (${targetType})`);

    let failed = false;
    try {
      switch (targetType) {
        case ScheduleTargetType.SERIES: {
          if (!s.targetId) {
            log.warn(`schedule target series id missing: ${s.name}`);
            return;
          }
          const r = await this.seriesDownloader.renew(s.targetId, undefined, s.makeSubfolder);
          log.info(`schedule done: ${s.name} fetched=${r.fetched} queued=${r.queued}`);
          return;
        }
        case ScheduleTargetType.FOLLOW_USER: {
          if (!s.targetId) {
            log.warn(`schedule target user id missing: ${s.name}`);
            return;
          }
          const r = await this.followUserDownloader.renew(
            s.targetId,
            undefined,
            undefined,
            s.makeSubfolder ? await this.resolveUserName(s.targetId) : undefined
          );
          log.info(`schedule done: ${s.name} fetched=${r.fetched} queued=${r.queued}`);
          return;
        }
        case ScheduleTargetType.MYLIST:
        default: {
          const myList = this.library.myListDao
            .list(account)
            .find((ml) => ml.myListUrl === s.targetMyListUrl);
          if (!myList) {
            log.warn(`schedule target mylist not found: ${s.targetMyListUrl}`);
            return;
          }
          const r = await this.mylistDownloader.renew(myList, true, s.makeSubfolder, account);
          log.info(`schedule done: ${s.name} fetched=${r.fetched} queued=${r.queued}`);
          return;
        }
      }
    } catch (e) {
      log.warn(`schedule execution failed: ${s.name}`, e);
      failed = true;
    } finally {
      // 起動やスリープ復帰の直後は通信できないことがあるため、失敗したら実行済みにせず、間隔を空けてやり直す
      const count = this.retries.get(s.id)?.count ?? 0;
      if (failed && count < RETRY_INTERVALS_MIN.length) {
        this.retries.set(s.id, { count: count + 1, nextAt: Date.now() + RETRY_INTERVALS_MIN[count] * 60_000 });
      } else {
        this.retries.delete(s.id);
        this.library.scheduleDao.setLastRun(account, s.id, now);
      }
    }
  }
}
