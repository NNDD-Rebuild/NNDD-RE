import type { MyList, RssTypeValue } from '@shared/types';
import { NnddDatabase } from '../Database';
import { Q } from '../schema';

interface MyListRow {
  id: number;
  url: string;
  name: string;
  type: string;
  isDir: number;
  lastRenewed: number | null;
  icon: string | null;
  parentUrl: string | null;
}

/**
 * マイリスト永続化 DAO
 * 元: src/org/mineap/nndd/myList/MyListManager.as (XMLファイル管理だったが、DB化)
 *
 * マイリスト登録はニコニコのアカウントごとに持つ。account は AccountManager.key (未ログインは空文字)。
 * 非同期の処理 (スケジュール実行など) は、開始時点の account を控えて渡すこと。
 */
export class MyListDao {
  /** @param onUnplayedChange 未再生の件数が変わりうる変更をしたときに呼ぶ */
  constructor(
    private readonly db: NnddDatabase,
    private readonly onUnplayedChange: () => void = () => {}
  ) {}

  list(account: string): MyList[] {
    const rows = this.db.prepare(Q.SELECT_MYLISTS).all(account) as MyListRow[];
    const unplayed = this.unplayedCounts(account);
    return rows.map((r) => ({
      myListUrl: r.url,
      myListName: r.name,
      type: r.type as RssTypeValue,
      isDir: r.isDir === 1,
      unPlayVideoCount: unplayed[r.url] ?? 0,
      myListVideoIds: {},
      icon: r.icon,
      parentUrl: r.parentUrl
    }));
  }

  /** parentUrl が undefined なら既存の所属フォルダを維持する。登録済みなら、中の動画の記録 (videoIds) も維持する */
  upsert(account: string, myList: MyList): void {
    const parentUrl =
      myList.parentUrl !== undefined
        ? myList.parentUrl
        : ((this.db.prepare(Q.SELECT_MYLIST_PARENT).get(account, myList.myListUrl) as
            | { parentUrl: string | null }
            | undefined)?.parentUrl ?? null);
    this.db
      .prepare(Q.INSERT_MYLIST)
      .run(
        account,
        myList.myListUrl,
        myList.myListName,
        myList.type,
        myList.isDir ? 1 : 0,
        myList.unPlayVideoCount,
        Date.now() / 1000,
        myList.icon ?? null,
        parentUrl
      );
    this.onUnplayedChange();
  }

  updateName(account: string, url: string, name: string): void {
    this.db.prepare(Q.UPDATE_MYLIST_NAME).run(name, account, url);
  }

  /**
   * 登録先 (URL と種別) と表示名を変える。所属フォルダとアイコンは維持し、このマイリストを対象にしたスケジュールも付け替える。
   * 中の動画の記録は別のリストのものなので消す
   */
  updateSource(account: string, url: string, next: { url: string; name: string; type: RssTypeValue }): void {
    this.db.transaction(() => {
      if (this.db.prepare(Q.SELECT_MYLIST_PARENT).get(account, next.url)) {
        throw new Error('変更後の URL は、すでに登録されています');
      }
      this.db.prepare(Q.UPDATE_MYLIST_SOURCE).run(next.url, next.name, next.type, account, url);
      this.db.prepare(Q.UPDATE_SCHEDULE_TARGET_MYLIST).run(next.url, account, url);
    });
    this.onUnplayedChange();
  }

  /** 更新の結果だけを記録する。更新中に削除・改名・移動されていても、元に戻さない */
  updateRenewed(account: string, url: string, videoIds: string[]): void {
    this.db.prepare(Q.UPDATE_MYLIST_RENEWED).run(Date.now() / 1000, account, url);
    this.setVideoIds(account, url, videoIds);
  }

  /** 中の動画を全件で置き換える。登録していないマイリストなら何もしない */
  setVideoIds(account: string, url: string, videoIds: string[]): void {
    this.db.prepare(Q.UPDATE_MYLIST_VIDEO_IDS).run(JSON.stringify([...new Set(videoIds)]), account, url);
    this.onUnplayedChange();
  }

  /** 一部のページだけ取得したとき、知らない動画を足す。全件をまだ取得していないマイリストなら何もしない */
  addVideoIds(account: string, url: string, videoIds: string[]): void {
    const known = this.videoIds(account, url);
    if (!known) return;
    const merged = new Set([...known, ...videoIds]);
    if (merged.size > known.length) this.setVideoIds(account, url, [...merged]);
  }

  /** マイリストから外した動画を、中の動画の記録からも外す */
  removeVideoIds(account: string, url: string, videoIds: string[]): void {
    const known = this.videoIds(account, url);
    if (known) this.setVideoIds(account, url, known.filter((id) => !videoIds.includes(id)));
  }

  /** 覚えている中の動画。まだ全件を取得していなければ null */
  videoIds(account: string, url: string): string[] | null {
    const row = this.db.prepare(Q.SELECT_MYLIST_VIDEO_IDS).get(account, url) as { videoIds: string | null } | undefined;
    return row?.videoIds ? (JSON.parse(row.videoIds) as string[]) : null;
  }

  /** 未再生の動画の数 (url → 件数)。0 件のものと、中の動画をまだ取得していないものは含まない */
  unplayedCounts(account: string): Record<string, number> {
    const rows = this.db.prepare(Q.SELECT_MYLIST_UNPLAYED).all(account) as { url: string; count: number }[];
    return Object.fromEntries(rows.map((r) => [r.url, r.count]));
  }

  updateIcon(account: string, url: string, icon: string | null): void {
    this.db.prepare(Q.UPDATE_MYLIST_ICON).run(icon, account, url);
  }

  /** 削除。フォルダの場合、中身はルートへ移す */
  remove(account: string, url: string): void {
    this.db.transaction(() => {
      this.db.prepare(Q.RELEASE_MYLIST_CHILDREN).run(account, url);
      this.db.prepare(Q.DELETE_MYLIST).run(account, url);
    });
    this.onUnplayedChange();
  }

  /** 所属フォルダを変更 (null でルート) */
  move(account: string, url: string, parentUrl: string | null): void {
    this.db.prepare(Q.UPDATE_MYLIST_PARENT).run(parentUrl, account, url);
  }

  /** そのアカウントの全マイリスト登録を削除 */
  clearAll(account: string): void {
    this.db.prepare(Q.DELETE_ALL_MYLIST).run(account);
    this.onUnplayedChange();
  }
}
