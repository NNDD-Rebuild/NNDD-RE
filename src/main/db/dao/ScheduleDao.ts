import type { Schedule } from '@shared/types';
import { NnddDatabase } from '../Database';
import { Q } from '../schema';

interface ScheduleRow {
  id: string;
  name: string;
  targetType: string | null;
  targetMyListUrl: string;
  targetId: string | null;
  daysOfWeek: string;
  time: string;
  enabled: number;
  lastRun: number | null;
  makeSubfolder: number | null;
  activeSince: number | null;
}

/**
 * スケジュール DAO
 * 元: src/org/mineap/nndd/download/ScheduleManager.as
 *
 * スケジュールはニコニコのアカウントごとに持つ (実行時に使う Cookie がアカウントのものなので)。
 */
export class ScheduleDao {
  constructor(private readonly db: NnddDatabase) {}

  list(account: string): Schedule[] {
    const rows = this.db.prepare(Q.SELECT_SCHEDULES).all(account) as ScheduleRow[];
    return rows.map((r) => ({
      id: r.id,
      name: r.name,
      targetType: (r.targetType as Schedule['targetType']) || 'mylist',
      targetMyListUrl: r.targetMyListUrl,
      targetId: r.targetId ?? '',
      daysOfWeek: r.daysOfWeek.split(',').filter((x) => x).map(Number),
      time: r.time,
      enabled: r.enabled === 1,
      makeSubfolder: r.makeSubfolder === 1,
      lastRun: r.lastRun ? new Date(r.lastRun * 1000) : null,
      activeSince: r.activeSince ? new Date(r.activeSince * 1000) : null
    }));
  }

  /**
   * 追加・更新する。activeSince は引数の値を使わず、ここで決める
   * (追加したとき、実行日時を変えたとき、有効に戻したときに現在時刻。それ以外は前の値)。
   * 更新では lastRun も前の値を保つ (編集中に実行された記録を、編集を始めたときの古い値で戻さないため)
   */
  upsert(account: string, s: Schedule): void {
    const prev = this.list(account).find((x) => x.id === s.id);
    const unchanged =
      prev &&
      prev.time === s.time &&
      prev.daysOfWeek.join(',') === s.daysOfWeek.join(',') &&
      (prev.enabled || !s.enabled);
    const activeSince = (unchanged && prev.activeSince) || new Date();
    const lastRun = prev ? prev.lastRun : s.lastRun;
    this.db
      .prepare(Q.INSERT_SCHEDULE)
      .run(
        s.id,
        account,
        s.name,
        s.targetType || 'mylist',
        s.targetMyListUrl,
        s.targetId || null,
        s.daysOfWeek.join(','),
        s.time,
        s.enabled ? 1 : 0,
        lastRun ? lastRun.getTime() / 1000 : null,
        s.makeSubfolder ? 1 : 0,
        activeSince.getTime() / 1000
      );
  }

  /** 最終実行時刻だけ更新する (実行中に編集された他の項目を上書きしない。削除済みなら何もしない) */
  setLastRun(account: string, id: string, lastRun: Date): void {
    this.db.prepare(Q.UPDATE_SCHEDULE_LAST_RUN).run(lastRun.getTime() / 1000, account, id);
  }

  remove(account: string, id: string): void {
    this.db.prepare(Q.DELETE_SCHEDULE).run(account, id);
  }

  /** そのアカウントの全スケジュールを削除 */
  clearAll(account: string): void {
    this.db.prepare(Q.DELETE_ALL_SCHEDULE).run(account);
  }
}
