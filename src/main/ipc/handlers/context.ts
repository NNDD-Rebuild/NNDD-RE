import type { BrowserWindow } from 'electron';
import type { LibraryManager } from '../../db/LibraryManager';
import type { TrayManager } from '../../tray/TrayManager';
import type { BackupManager } from '../../githubSync/BackupManager';
import type { DownloadManager } from '../../downloader/DownloadManager';
import type { MyListAutoDownloader } from '../../downloader/MyListAutoDownloader';
import type { MylistRenewScheduler } from '../../downloader/MylistRenewScheduler';
import type { LiveFollowNotifier } from '../../nicovideo/live/LiveFollowNotifier';

/**
 * ドメイン別の IPC ハンドラ登録関数 (handlers/*.ts) が共有する依存。
 * registerIpcHandlers (registerIpc.ts) が組み立てて渡す。
 */
export interface IpcHandlerContext {
  library: LibraryManager;
  trayManager: TrayManager | null | undefined;
  mainWindowGetter: (() => BrowserWindow | null) | undefined;
  /** メインウィンドウを返す。閉じられていたら作り直す (ヘッドレス時・終了処理中は null) */
  ensureMainWindow: () => BrowserWindow | null;
  backupManager: BackupManager;
  /** ダウンロードキュー (シングルトン) */
  dlManager: DownloadManager;
  /** マイリスト差分DL */
  autoDl: MyListAutoDownloader;
  /** マイリストの自動更新 (設定変更時に apply し直す) */
  mylistRenewScheduler: MylistRenewScheduler;
  /** フォロー中放送者の放送開始通知 (設定変更時に apply し直す) */
  liveFollowNotifier: LiveFollowNotifier;
}
