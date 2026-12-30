import type { MyList } from '@shared/types';
import { LibraryManager } from '../db/LibraryManager';
import { DownloadManager } from './DownloadManager';
import { fetchAllMylistLikeItems } from '../nicovideo/mylist/MylistFetcher';
import { AccountManager } from '../nicovideo/auth/AccountManager';
import { createLogger } from '../util/Logger';
import { toUserFriendlyErrorMessage } from '@shared/utils/errorMessage';

const log = createLogger('MyListAutoDL');

/**
 * マイリスト自動ダウンロード。
 * 元: src/org/mineap/nndd/myList/MyListRenewScheduler.as
 *     + RenewDownloadManager.as
 *
 *  - 指定マイリストの動画一覧を取得
 *  - ライブラリにまだ存在しない動画を抽出
 *  - DownloadManager にエンキュー
 */
export class MyListAutoDownloader {
  /** 実行中の手動の一括更新・一括DLの数 */
  private manualRuns = 0;
  /** 実行中の自動更新。別のものに変わったら、そこで止まる */
  private backgroundRun: symbol | null = null;

  constructor(
    private readonly library: LibraryManager,
    private readonly downloader: DownloadManager
  ) {}

  /**
   * 1つのマイリストを更新し、新規動画があれば DL キューに追加する。
   * @param enqueue false なら一覧の再取得と、中の動画の記録 (未再生数の元) の更新だけ行い、DL キューには追加しない
   * @param makeSubfolder true ならマイリスト名のサブフォルダに保存する
   * @param account マイリストの持ち主のアカウント (長い処理の途中で切り替わっても、始めたアカウントの行を更新する)
   * @returns { fetched: 取得した動画数, queued: DLキューに追加した数 }
   */
  async renew(
    myList: MyList,
    enqueue = true,
    makeSubfolder = false,
    account: string = AccountManager.key
  ): Promise<{ fetched: number; queued: number }> {
    const items = await fetchAllMylistLikeItems(myList.myListUrl, myList.type);
    let queued = 0;

    // ライブラリ内に既にある動画はスキップ
    const knownKeys = this.library.videoDao.listKeys();

    for (const item of enqueue ? items : []) {
      if (knownKeys.has(item.videoId)) continue;
      this.downloader.enqueue({
        videoId: item.videoId,
        subDir: makeSubfolder ? myList.myListName : undefined,
        source: 'mylist_auto'
      });
      queued++;
    }

    this.library.myListDao.updateRenewed(account, myList.myListUrl, items.map((it) => it.videoId));

    log.info(
      `mylist renew: ${myList.myListName} fetched=${items.length} queued=${queued}`
    );
    return { fetched: items.length, queued };
  }

  /**
   * 全マイリストを順次更新。途中でアカウントが切り替わったら、残りは更新しない (Cookie が別人のものになるため)
   * @param enqueue false なら DL キューには追加しない
   * @param opts.background 自動更新か。手動の一括更新の実行中は何もせず、途中で手動の一括更新が始まったら譲る
   * @param opts.delayMs 1つ更新するごとに空ける時間
   */
  async renewAll(
    enqueue = true,
    { background = false, delayMs = 0 }: { background?: boolean; delayMs?: number } = {}
  ): Promise<
    Record<string, { fetched: number; queued: number; error?: string }>
  > {
    const out: Record<
      string,
      { fetched: number; queued: number; error?: string }
    > = {};
    if (background && this.manualRuns > 0) return out;
    const run = background ? Symbol('backgroundRun') : null;
    this.backgroundRun = run;
    const account = AccountManager.key;
    const mylists = this.library.myListDao.list(account).filter((m) => !m.isDir);
    if (!background) this.manualRuns++;
    for (const [i, ml] of mylists.entries()) {
      if (i > 0 && delayMs > 0) await new Promise((resolve) => setTimeout(resolve, delayMs));
      if ((background && this.backgroundRun !== run) || AccountManager.key !== account) break;
      try {
        const r = await this.renew(ml, enqueue, false, account);
        out[ml.myListUrl] = r;
      } catch (e) {
        log.warn(`renew failed: ${ml.myListUrl}`, e);
        out[ml.myListUrl] = {
          fetched: 0,
          queued: 0,
          error: toUserFriendlyErrorMessage(e)
        };
      }
    }
    if (!background) this.manualRuns--;
    return out;
  }

  /** 実行中の自動更新を、今のマイリストまでで止める (手動の一括更新は止めない) */
  cancelBackgroundRenew(): void {
    this.backgroundRun = null;
  }
}
