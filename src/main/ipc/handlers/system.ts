import path from 'node:path';
import { pathToFileURL } from 'node:url';
import fs from 'node:fs';
import { ipcMain, dialog, shell, app, screen, clipboard, BrowserWindow } from 'electron';
import { IpcChannel, type LogExportOptions, type LogExportRange } from '@shared/types';
import {
  buildLogExportPreview,
  deleteLogExport,
  sendLogExport,
  syncLogExportHistory
} from '../../util/LogExport';
import { listLogUploads } from '../../util/LogExportHistory';
import { isNicoVideoUrl } from '@shared/utils/videoId';
import { ConnectionDiag } from '../../nicovideo';
import { NicoContext } from '../../nicovideo/NicoContext';
import { openLink, openInAppBrowser } from '../../util/ExternalLinkOpener';
import { isPathAllowed } from '../../player/LocalVideoProtocol';
import { isSameOrInsideDir } from '../../util/pathInside';
import { MaintenanceMonitor } from '../../nicovideo/MaintenanceMonitor';
import { MovieCache } from '../../nicovideo/video/MovieCache';
import { BinaryInstaller } from '../../util/BinaryInstaller';
import { DEFAULT_CONFIG, getConfigStore } from '../../config/ConfigStore';
import { requestRelaunch } from '../../util/relaunch';
import { getUpdateManager } from '../../update/UpdateManager';
import {
  createLogger,
  readLogTail,
  clearLog,
  getLogFilePath
} from '../../util/Logger';
import type { IpcHandlerContext } from './context';

const log = createLogger('IPC');

/** OS の既定アプリで開いてよいファイル (画面から開くのは、ログとニコニコ市場の HTML)。プログラムは実行させない */
const OPENABLE_EXTS = new Set(['.html', '.htm', '.log', '.txt', '.xml', '.json']);

/** 画面からの要求で開いてよい場所か。アプリが使うフォルダ (保存先・ライブラリの動画のフォルダ・設定やログ) の中に限る */
async function isOpenableLocalPath(p: string): Promise<boolean> {
  if (!path.isAbsolute(p)) return false;
  const dumpDir = getConfigStore().get('developer').apiDumpPath;
  // 許可フォルダそのものも開けるように、その中のファイルとして判定する
  if (!isPathAllowed(path.join(p, '_')) && !(dumpDir && isSameOrInsideDir(dumpDir, p))) return false;
  const stat = await fs.promises.stat(p).catch(() => null);
  // 無い・未接続のものは openPath がエラーの文を返す
  return !stat || (stat.isDirectory() ? !/\.app$/i.test(p) : OPENABLE_EXTS.has(path.extname(p).toLowerCase()));
}

/**
 * システム (SYS_*)・接続診断 (DIAG_*)・ログ (LOG_*)・自動更新 (UPDATE_*)・
 * 外部バイナリ管理 (BINARY_*)・メインウィンドウ制御 (WIN_*)。
 */
export function registerSystemHandlers(ctx: IpcHandlerContext): void {
  const { library, mainWindowGetter } = ctx;

  // --- システム ---
  ipcMain.handle(IpcChannel.SYS_GET_VERSION, () => {
    return app.getVersion();
  });

  ipcMain.handle(IpcChannel.SYS_RELAUNCH, () => {
    requestRelaunch();
    return true;
  });

  ipcMain.handle(IpcChannel.SYS_GET_APP_INFO, () => ({
    version: app.getVersion(),
    userData: app.getPath('userData'),
    libraryRoot: library.rootDir,
    dbPath: path.join(library.systemDir, 'library.db'),
    cookiePath: NicoContext.get().cookieStore.filePath,
    logPath: getLogFilePath(),
    cacheDir: MovieCache.cacheDir(),
  }));

  // クリップボードの動画URL (DLリストの入力欄に入れるため。元: 本家の copyFromClipboradToDlUrl)
  ipcMain.handle(IpcChannel.SYS_CLIPBOARD_VIDEO_URL, () => {
    const text = clipboard.readText().trim();
    return isNicoVideoUrl(text) ? text : null;
  });

  // 動画保存先ドライブの空き容量 (DLリスト・ライブラリ画面の下部表示用。元: 本家の updateDownloadStatusBar)
  ipcMain.handle(IpcChannel.SYS_GET_FREE_SPACE, async () => {
    for (const dir of [library.videoDir, library.rootDir]) {
      try {
        const st = await fs.promises.statfs(dir);
        return { freeBytes: st.bavail * st.bsize, totalBytes: st.blocks * st.bsize };
      } catch {
        // 保存先が未作成・切断中のときは次の候補へ
      }
    }
    return null;
  });

  ipcMain.handle(
    IpcChannel.SYS_CHOOSE_DIRECTORY,
    async (e, defaultPath?: string) => {
      const win = BrowserWindow.fromWebContents(e.sender);
      const result = await dialog.showOpenDialog(win ?? undefined!, {
        properties: ['openDirectory', 'createDirectory'],
        defaultPath
      });
      if (result.canceled || result.filePaths.length === 0) return null;
      return result.filePaths[0];
    }
  );

  ipcMain.handle(
    IpcChannel.SYS_CHOOSE_FILE,
    async (e, filters?: Electron.FileFilter[]) => {
      const win = BrowserWindow.fromWebContents(e.sender);
      const result = await dialog.showOpenDialog(win ?? undefined!, {
        properties: ['openFile'],
        filters
      });
      if (result.canceled || result.filePaths.length === 0) return null;
      return result.filePaths[0];
    }
  );

  ipcMain.handle(IpcChannel.SYS_OPEN_PATH, async (_e, p: string) => {
    // http(s) URL は openPath (ローカルファイル用) に渡すとネイティブ層で不正動作するため openLink で開く
    if (/^https?:\/\//i.test(p)) {
      await openLink(p);
      return '';
    }
    if (!(await isOpenableLocalPath(p))) {
      log.warn('open path denied:', p);
      return '開けない場所です';
    }
    return shell.openPath(p);
  });

  // --- 内蔵ブラウザウィンドウで開く ---
  ipcMain.handle(IpcChannel.SYS_OPEN_IN_BROWSER, async (_e, url: string) => {
    if (path.isAbsolute(url)) {
      if (!(await isOpenableLocalPath(url))) {
        log.warn('open in browser denied:', url);
        return false;
      }
      // ローカルファイルは Cookie 共有不要
      const browserWin = new BrowserWindow({
        width: 960,
        height: 720,
        title: url,
        autoHideMenuBar: true,
        webPreferences: { nodeIntegration: false, contextIsolation: true, sandbox: true }
      });
      // 「#」「%」を含む名前や NAS (\\server\share) のパスも開けるように変換する
      void browserWin.loadURL(pathToFileURL(url).href);
      browserWin.show();
      return true;
    }
    void openInAppBrowser(url);
    return true;
  });

  // --- メンテナンス検知 ---
  MaintenanceMonitor.setProbe((url) =>
    NicoContext.get().http.fetch(url, { timeoutMs: 15000 })
  );
  MaintenanceMonitor.onChange((state) => {
    const mainWin = mainWindowGetter?.();
    if (mainWin && !mainWin.isDestroyed()) {
      mainWin.webContents.send(IpcChannel.MAINTENANCE_CHANGED, state);
    }
  });
  ipcMain.handle(IpcChannel.MAINTENANCE_GET, () => MaintenanceMonitor.get());

  // --- 接続診断 ---
  ipcMain.handle(IpcChannel.DIAG_RUN, async () => {
    return ConnectionDiag.runAll();
  });

  // --- ログ ---
  ipcMain.handle(IpcChannel.LOG_READ, (_e, bytes?: number) =>
    readLogTail(bytes ?? 64 * 1024)
  );
  ipcMain.handle(IpcChannel.LOG_CLEAR, () => {
    clearLog();
    return true;
  });
  ipcMain.handle(IpcChannel.LOG_GET_PATH, () => getLogFilePath());
  ipcMain.handle(IpcChannel.LOG_EXPORT_PREVIEW, (_e, range: LogExportRange, options: LogExportOptions) =>
    buildLogExportPreview(range, options)
  );
  ipcMain.handle(IpcChannel.LOG_EXPORT_SEND, (_e, previewId: string) =>
    sendLogExport(previewId)
  );
  ipcMain.handle(IpcChannel.LOG_EXPORT_HISTORY, () => listLogUploads());
  ipcMain.handle(IpcChannel.LOG_EXPORT_SYNC, () => syncLogExportHistory());
  ipcMain.handle(IpcChannel.LOG_EXPORT_DELETE, (_e, id: string) => deleteLogExport(id));

  // --- 自動更新 ---
  ipcMain.handle(IpcChannel.UPDATE_CHECK, async () => {
    return getUpdateManager().check();
  });
  ipcMain.handle(IpcChannel.UPDATE_DOWNLOAD, async () => {
    return getUpdateManager().download();
  });
  ipcMain.handle(IpcChannel.UPDATE_INSTALL, () => {
    getUpdateManager().install();
    return true;
  });

  // バイナリ管理
  ipcMain.handle(IpcChannel.BINARY_STATUS, async () => {
    const [ytDlp, ffmpeg] = await Promise.all([
      BinaryInstaller.checkYtDlp(),
      BinaryInstaller.checkFfmpeg(),
    ]);
    return {
      ytDlp, ffmpeg,
      canAutoInstallFfmpeg: BinaryInstaller.canAutoInstallFfmpeg(),
      hasWinget: await BinaryInstaller.checkWinget(),
      platform: process.platform,
      localPaths: {
        ytDlp: BinaryInstaller.ytDlpLocalPath(),
        ffmpeg: BinaryInstaller.ffmpegLocalPath(),
      }
    };
  });

  ipcMain.handle(IpcChannel.BINARY_INSTALL_YT_DLP, async (event) => {
    const status = await BinaryInstaller.checkYtDlp();
    await BinaryInstaller.installYtDlp(status.found, (pct) => {
      event.sender.send(IpcChannel.BINARY_INSTALL_PROGRESS, { tool: 'yt-dlp', pct });
    });
  });

  ipcMain.handle(IpcChannel.BINARY_INSTALL_FFMPEG, async (event) => {
    const status = await BinaryInstaller.checkFfmpeg();
    await BinaryInstaller.installFfmpegSuite(status.found, (pct) => {
      event.sender.send(IpcChannel.BINARY_INSTALL_PROGRESS, { tool: 'ffmpeg', pct });
    });
  });

  // ウィンドウ制御 (カスタムタイトルバー)
  ipcMain.handle(IpcChannel.WIN_IS_MAXIMIZED, () => mainWindowGetter?.()?.isMaximized() ?? false);
  ipcMain.on(IpcChannel.WIN_MINIMIZE, () => mainWindowGetter?.()?.minimize());
  ipcMain.on(IpcChannel.WIN_MAXIMIZE_TOGGLE, () => {
    const win = mainWindowGetter?.();
    if (!win) return;
    win.isMaximized() ? win.unmaximize() : win.maximize();
  });
  ipcMain.handle(IpcChannel.WIN_RESET_BOUNDS, () => {
    const win = mainWindowGetter?.();
    if (!win) return false;
    if (win.isFullScreen()) win.setFullScreen(false);
    if (win.isMaximized()) win.unmaximize();
    const { width, height } = DEFAULT_CONFIG.ui.window;
    // 画面の外に出ているときは、いちばん近い画面の中央に戻す
    const area = screen.getDisplayMatching(win.getBounds()).workArea;
    const w = Math.min(width, area.width);
    const h = Math.min(height, area.height);
    const bounds = {
      x: area.x + Math.round((area.width - w) / 2),
      y: area.y + Math.round((area.height - h) / 2),
      width: w,
      height: h
    };
    win.setBounds(bounds);
    getConfigStore().set('ui.window', { ...bounds, maximized: false });
    return true;
  });
  ipcMain.on(IpcChannel.WIN_CLOSE, () => mainWindowGetter?.()?.close());
}
