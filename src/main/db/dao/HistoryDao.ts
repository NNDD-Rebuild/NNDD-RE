import type { HistoryItem } from '@shared/types';
import { NnddDatabase } from '../Database';
import { Q } from '../schema';
import { toStorableImageUrl } from '../../util/imageOrigin';

interface HistoryRow {
  id: number;
  videoId: string;
  title: string;
  thumbnailUrl: string;
  watchedAt: number;
  isLocal: number;
  watchSeconds: number | null;
}

/**
 * 視聴履歴 DAO
 * 元: src/org/mineap/nndd/history/HistoryManager.as
 */
export class HistoryDao {
  constructor(private readonly db: NnddDatabase) {}

  list(limit = 1000): HistoryItem[] {
    const rows = this.db.prepare(Q.SELECT_HISTORY).all(limit) as HistoryRow[];
    return rows.map((r) => ({
      id: r.id,
      videoId: r.videoId,
      title: r.title,
      thumbnailUrl: r.thumbnailUrl,
      watchedAt: new Date(r.watchedAt * 1000),
      isLocal: r.isLocal === 1,
      watchSeconds: r.watchSeconds ?? 0
    }));
  }

  /** バックアップ用: 上限付きで全件相当を取得 (既定5000件、Gistサイズ超過を避ける安全弁) */
  listAll(limit = 5000): HistoryItem[] {
    const rows = this.db.prepare(Q.SELECT_HISTORY_ALL).all(limit) as HistoryRow[];
    return rows.map((r) => ({
      videoId: r.videoId,
      title: r.title,
      thumbnailUrl: r.thumbnailUrl,
      watchedAt: new Date(r.watchedAt * 1000),
      isLocal: r.isLocal === 1,
      watchSeconds: r.watchSeconds ?? 0
    }));
  }

  add(item: HistoryItem): void {
    this.db
      .prepare(Q.INSERT_HISTORY)
      .run(
        item.videoId,
        item.title,
        toStorableImageUrl(item.thumbnailUrl),
        item.watchedAt.getTime() / 1000,
        item.isLocal ? 1 : 0,
        item.watchSeconds ?? 0
      );
  }

  /** 無いものだけ追加する (動画と視聴日時が同じなら同じ履歴とみなす)。追加した件数を返す */
  addMissing(items: HistoryItem[]): number {
    const keyOf = (videoId: string, ms: number): string => `${videoId}\0${Math.round(ms)}`;
    const rows = this.db.prepare(Q.SELECT_HISTORY_KEYS).all() as { videoId: string; watchedAt: number }[];
    const known = new Set(rows.map((r) => keyOf(r.videoId, r.watchedAt * 1000)));
    let added = 0;
    for (const item of items) {
      const key = keyOf(item.videoId, item.watchedAt.getTime());
      if (known.has(key)) continue;
      known.add(key);
      this.add(item);
      added++;
    }
    return added;
  }

  /** 1件削除 (history.id 指定) */
  remove(id: number): void {
    this.db.prepare(Q.DELETE_HISTORY_BY_ID).run(id);
  }

  clear(): void {
    this.db.prepare(Q.DELETE_HISTORY).run();
  }

  /** 再生済みバッジ表示用バッチ判定 */
  existsBatch(videoIds: string[]): Set<string> {
    if (videoIds.length === 0) return new Set();
    // history.videoId には索引が無く、1件ずつ引くと件数分の全表走査になる (履歴は再生のたびに増える)。
    // 1回の走査で視聴済み集合を作って照合する
    const watched = new Set(
      this.db.prepare('SELECT DISTINCT videoId FROM history;').pluck().all() as string[]
    );
    return new Set(videoIds.filter((id) => watched.has(id)));
  }
}
