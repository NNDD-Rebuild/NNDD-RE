import type { BrowserWindow } from 'electron';
import type { LibraryManager } from '../db/LibraryManager';
import { IpcChannel, type NgListItem } from '@shared/types';
import { createLogger } from '../util/Logger';
import { getConfigStore } from '../config/ConfigStore';
import { AccountManager } from '../nicovideo/auth/AccountManager';
import { installIpcRegistry } from './ipcRegistry';
import {
  DownloadManager,
  type EnqueueOptions
} from '../downloader/DownloadManager';
import { MyListAutoDownloader } from '../downloader/MyListAutoDownloader';
import { SeriesAutoDownloader } from '../downloader/SeriesAutoDownloader';
import { FollowUserAutoDownloader } from '../downloader/FollowUserAutoDownloader';
import { ChannelWatcher } from '../downloader/ChannelWatcher';
import { LiveFollowNotifier } from '../nicovideo/live/LiveFollowNotifier';
import { LiveRecordScheduler } from '../nicovideo/live/LiveRecordScheduler';
import { MylistRenewScheduler } from '../downloader/MylistRenewScheduler';
import { ScheduleManager } from '../downloader/ScheduleManager';
import type { OpenPlayerParams } from '../player/PlayerManager';
import type { TrayManager } from '../tray/TrayManager';
import type { BackupManager } from '../githubSync/BackupManager';
import type { IpcHandlerContext } from './handlers/context';
import { registerDownloadHandlers } from './handlers/download';
import { registerLibraryHandlers } from './handlers/library';
import { registerBrowseHandlers } from './handlers/browse';
import { registerAuthHandlers, startSessionCheck } from './handlers/auth';
import { registerBackupHandlers } from './handlers/backup';
import { registerVideoHandlers } from './handlers/video';
import { registerCommentHandlers } from './handlers/comment';
import { registerConfigHandlers } from './handlers/config';
import { registerSystemHandlers } from './handlers/system';
import { registerPlayerHandlers } from './handlers/player';
import { registerLiveHandlers } from './handlers/live';
import { registerHttpHandlers } from './handlers/http';
import { registerNavigationHandlers } from './handlers/navigation';
import { registerImageHandlers } from './handlers/image';
import { registerHonkeImportHandlers } from './handlers/honkeImport';
import { registerTelemetryHandlers } from './handlers/telemetry';

const log = createLogger('IPC');

/**
 * IPC ハンドラー登録。
 * 元: AS3 では各 Manager がアプリケーションオブジェクト経由でアクセスしていたが、
 * Electron では preload経由でメインプロセスに問い合わせる構造。
 *
 * ハンドラ本体はドメインごとに handlers/*.ts に分けてあり、ここでは共有する依存
 * (IpcHandlerContext) を組み立てて各 registerXxxHandlers を呼ぶだけにする。
 * チャンネルの登録漏れ・二重登録は `npm run check:ipc` で確認できる。
 */
/** `nndd-re-cmd://` プロトコルハンドラ等、IPC以外の経路から呼び出すための最小API */
const NG_TYPE_LABEL: Record<NgListItem['type'], string> = {
  word: 'NGワード',
  wordExact: 'NGワード (完全一致)',
  userId: 'NGユーザーID',
  command: 'NGコマンド',
  permitId: '許可ID'
};

export interface CmdApi {
  openPlayer: (params: OpenPlayerParams) => Promise<void>;
  enqueueDownload: (opts: EnqueueOptions) => ReturnType<DownloadManager['enqueue']>;
  navigateMylist: (mylistId: string) => void;
  /** NG コメントを追加する (nndd-re-cmd://ngAdd)。追加できたら true、登録済みなら false。通知も出す */
  addNgComment: (item: NgListItem) => boolean;
  /** 録画中 (放送開始待ち・保存中を含む) の番組の表示名 */
  activeRecordings: () => string[];
  /** アプリの終了前に、録画をすべて止めて保存が終わるまで待つ */
  stopRecordingsForQuit: () => Promise<void>;
  /** アプリの終了前に、実行中のダウンロードを止めてDLリストを保存する */
  suspendDownloadsForQuit: () => Promise<void>;
}

export function registerIpcHandlers(
  library: LibraryManager,
  trayManager: TrayManager | null | undefined,
  mainWindowGetter: (() => BrowserWindow | null) | undefined,
  ensureMainWindow: () => BrowserWindow | null,
  backupManager: BackupManager
): CmdApi {
  // ブラウザ版プレイヤー用に ipcMain.handle の登録内容を記録する (以降の handle より前に呼ぶ)
  installIpcRegistry();

  // 本家NNDD移行の案内ダイアログ: 新規ユーザー (統計同意が未回答) にだけ初回に出す。既存ユーザーには出さない
  {
    const store = getConfigStore();
    if (store.get('honkeImportPrompt') === 'pending') {
      store.set('honkeImportPrompt', store.get('telemetry').consent === 'unknown' ? 'unasked' : 'dismissed');
    }
  }

  // --- ダウンロードマネージャ (シングルトン) ---
  const dlManager = new DownloadManager(library);
  const autoDl = new MyListAutoDownloader(library, dlManager);
  const seriesAutoDl = new SeriesAutoDownloader(library, dlManager);
  const followUserAutoDl = new FollowUserAutoDownloader(library, dlManager);
  // マルチアカウント導入前に作ったデータ (マイリスト・プレイリスト・スケジュール・録画予約) は、
  // 最初にログインしたアカウントへ一度だけ引き継ぐ。以降は新規データがアカウントごとに分かれる
  AccountManager.onActiveChange((account) => {
    const store = getConfigStore();
    if (!account) return;
    if (!store.get('accountScopeAdopted')) {
      library.adoptUnscopedData(account);
      store.set(
        'liveRecordReservations',
        (store.get('liveRecordReservations') ?? []).map((r) => (r.account === undefined ? { ...r, account } : r))
      );
      store.set('accountScopeAdopted', true);
      log.info(`adopted pre-account local data to account ${account}`);
    }
    // コメントNG・ニコ動視聴履歴は後からアカウント別になったので、引き継ぎは別に一度だけ行う
    if (!store.get('accountScopeAdoptedNgHistory')) {
      library.adoptUnscopedData(account, 'ngHistory');
      store.set('accountScopeAdoptedNgHistory', true);
      log.info(`adopted pre-account NG list / nico history to account ${account}`);
    }
  });

  const scheduler = new ScheduleManager(library, autoDl, seriesAutoDl, followUserAutoDl);
  scheduler.start();
  const mylistRenewScheduler = new MylistRenewScheduler(autoDl);
  mylistRenewScheduler.start();
  const channelWatcher = new ChannelWatcher(library, trayManager);
  channelWatcher.start();
  const liveFollowNotifier = new LiveFollowNotifier();
  liveFollowNotifier.apply();
  const liveRecordScheduler = new LiveRecordScheduler(dlManager, trayManager, () => {
    const win = mainWindowGetter?.();
    if (win && !win.isDestroyed()) win.webContents.send(IpcChannel.LIVE_RECORD_RESERVATIONS_CHANGED);
  });
  liveRecordScheduler.start();

  const ctx: IpcHandlerContext = {
    library,
    trayManager,
    mainWindowGetter,
    ensureMainWindow,
    backupManager,
    dlManager,
    autoDl,
    mylistRenewScheduler,
    liveFollowNotifier
  };

  registerDownloadHandlers(ctx);
  registerLibraryHandlers(ctx);
  registerBrowseHandlers(ctx);
  registerAuthHandlers();
  registerBackupHandlers(ctx);
  const { openPlayer } = registerVideoHandlers(ctx);
  const { addNgComment } = registerCommentHandlers(ctx);
  registerConfigHandlers(ctx);
  registerSystemHandlers(ctx);
  registerPlayerHandlers();
  registerLiveHandlers(liveRecordScheduler);
  // 設定で有効なら内蔵 HTTP サーバーをここで自動起動する
  registerHttpHandlers(ctx);
  const { navigateMylist } = registerNavigationHandlers(ctx);
  registerImageHandlers();
  registerHonkeImportHandlers(ctx);
  registerTelemetryHandlers();

  // 前回の終了時などに保存できなかった録画を保存し直し、DLリストに残っていた項目を始める (完了通知を出すため、ハンドラー登録後に行う)
  dlManager.recoverRecordings();

  // セッションの定期チェック (起動直後に1回 + 30分ごと)
  startSessionCheck(ctx);

  log.info('IPC handlers registered');

  return {
    openPlayer,
    enqueueDownload: (opts) => {
      const item = dlManager.enqueue({ ...opts, source: 'cmd' });
      // 録画中の番組は重ねて登録されず、進行中の録画が返る
      if (opts.record && opts.fromStart && !item.recordFromStart) {
        trayManager?.notify(
          '最初からの録画を始められません',
          `${item.videoName || item.videoId}: すでに録画中です。DLリストで今の録画を停止してから、もう一度お試しください`
        );
      }
      return item;
    },
    navigateMylist,
    activeRecordings: () => dlManager.activeRecordings(),
    stopRecordingsForQuit: () => dlManager.stopRecordingsForQuit(),
    suspendDownloadsForQuit: () => dlManager.suspendForQuit(),
    addNgComment: (item) => {
      const added = addNgComment(item);
      const label = NG_TYPE_LABEL[item.type];
      trayManager?.notify(
        added ? 'NGリストに追加しました' : 'NGリストに登録済みです',
        `${label}: ${item.value}`
      );
      return added;
    }
  };
}
