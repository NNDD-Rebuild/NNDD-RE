import { Notification } from 'electron';
import { getConfigStore } from '../../config/ConfigStore';
import { LivePlayerManager } from '../../player/LivePlayerManager';
import { createLogger } from '../../util/Logger';
import { NicoContext } from '../NicoContext';
import { AccountManager } from '../auth/AccountManager';
import type { LiveProgramSummary } from '@shared/types';
import { fetchFollowingPrograms } from './LiveListClient';

const log = createLogger('LiveFollowNotifier');

/** 1 回の確認で個別に通知する最大件数 (超えた分は 1 件にまとめる) */
const MAX_INDIVIDUAL = 5;
/** 放送中の一覧を取得するページ数の上限 (1 ページ目に収まらない分を 2 ページ目まで見る) */
const MAX_PAGES = 2;
/** 確認間隔の下限 (分) */
const MIN_INTERVAL_MIN = 1;
/** 確認間隔の上限 (分) */
const MAX_INTERVAL_MIN = 1440;

/**
 * フォロー中の放送者の番組が始まったら OS 通知を出す。
 * フォロー中 (放送中) の一覧を定期的に取得し、まだ見ていない番組を新しく始まったものとみなす。
 * 通知をクリックするとその番組を生放送プレイヤーで開く。
 */
export class LiveFollowNotifier {
  private timer: NodeJS.Timeout | null = null;
  /** アカウントごとの、これまでに見た番組ID (一覧から一時的に消えて戻った番組を、もう一度通知しない)。無いアカウントは未取得 (最初の取得は通知しない) */
  private seen = new Map<string, Set<string>>();
  private running = false;

  /** 設定に合わせて開始・停止する (設定変更時にも呼ぶ) */
  apply(): void {
    this.stop();
    const cfg = getConfigStore().get('live');
    if (!cfg?.followNotify) return;
    const intervalMin = Math.min(MAX_INTERVAL_MIN, Math.max(MIN_INTERVAL_MIN, Number(cfg.followNotifyIntervalMin) || 5));
    log.info(`live follow notifier started (interval=${intervalMin}min)`);
    this.timer = setInterval(() => void this.tick(), intervalMin * 60_000);
    void this.tick();
  }

  stop(): void {
    if (this.timer !== null) {
      clearInterval(this.timer);
      this.timer = null;
    }
    this.seen.clear();
  }

  /** 放送中のフォロー番組を先頭から MAX_PAGES ページ分取得する。どれかが失敗したら例外 (基準を更新しない) */
  private async fetchOnAir(): Promise<LiveProgramSummary[]> {
    const first = await fetchFollowingPrograms('onair', 0);
    const programs = [...first.programs];
    let nextOffset = first.nextOffset;
    for (let page = 1; page < MAX_PAGES && nextOffset !== undefined; page++) {
      const next = await fetchFollowingPrograms('onair', nextOffset);
      programs.push(...next.programs);
      nextOffset = next.nextOffset;
    }
    return programs;
  }

  private async tick(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      // 基準はアカウントごとに持つ (別アカウントに切り替えても、そのアカウントの既存の番組を新規扱いしない)
      const account = AccountManager.key;
      // 未ログインのときは取得できない
      if (!(await NicoContext.get().isLoggedIn())) return;
      const programs = await this.fetchOnAir();
      // 取得中に切り替わっていたら、取れた一覧は前のアカウントのものなので捨てる
      if (AccountManager.key !== account) return;
      const seen = this.seen.get(account);
      if (seen === undefined) {
        this.seen.set(account, new Set(programs.map((p) => p.programId)));
        return;
      }
      const started = programs.filter((p) => !seen.has(p.programId));
      for (const p of started) seen.add(p.programId);
      if (started.length === 0) return;
      log.info(`follow programs started: ${started.map((p) => p.programId).join(',')}`);
      if (!Notification.isSupported()) return;
      for (const p of started.slice(0, MAX_INDIVIDUAL)) {
        const n = new Notification({
          title: `${p.ownerName || 'フォロー中'} が生放送を開始`,
          body: p.title,
          silent: false
        });
        n.on('click', () => LivePlayerManager.get().open(p.programId));
        n.show();
      }
      if (started.length > MAX_INDIVIDUAL) {
        new Notification({
          title: 'フォロー中の生放送が始まりました',
          body: `ほか ${started.length - MAX_INDIVIDUAL} 件`,
          silent: false
        }).show();
      }
    } catch (e) {
      log.warn('live follow check failed', e);
    } finally {
      this.running = false;
    }
  }
}
