import { app, BrowserWindow, dialog, nativeTheme } from 'electron';
import { IpcChannel } from '@shared/types';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import { electronApp, optimizer, is } from '@electron-toolkit/utils';
import { LibraryManager } from './db/LibraryManager';
import { askBrokenDb, resolveDbLocation, type DbLocation } from './db/DbLocation';
import { getBrokenConfigPath, getConfigStore } from './config/ConfigStore';
import { applyConfigToMain } from './config/applyConfig';
import { registerIpcHandlers } from './ipc/registerIpc';
import { shutdownHttpServer } from './ipc/handlers/http';
import { createLogger, markSessionStart } from './util/Logger';
import { forwardRendererConsole } from './util/RendererConsole';
import { guardWindowNavigation } from './util/ExternalLinkOpener';
import { isHeadless } from './util/headless';
import { cancelRelaunch, relaunchOnQuit } from './util/relaunch';
import { NicoContext } from './nicovideo/NicoContext';
import { AccountManager } from './nicovideo/auth/AccountManager';
import { AuthManager } from './nicovideo/auth/AuthManager';
import { NicoHistoryClient } from './nicovideo';
import {
  registerScheme,
  registerProtocolHandler,
  autoConfigureAllowedRoots,
  setLibraryVideoDirs,
  setLibraryVideoDirSource
} from './player/LocalVideoProtocol';
import {
  startStreamServer,
  stopStreamServer
} from './player/StreamServer';
import { PlayerManager } from './player/PlayerManager';
import { revealWindow, visibleBoundsOrUndefined } from './util/windowBounds';
import { setupHlsSessionInterceptor } from './player/HlsSessionInterceptor';
import { TrayManager } from './tray/TrayManager';
import { BackupManager } from './githubSync/BackupManager';
import { getUpdateManager } from './update/UpdateManager';
import { NNDD_RE_CMD_SCHEME } from '../shared/constants/paths';
import { extractCmdUrlFromArgv, handleCmdUrl, parseCmdUrl } from './protocol/CmdProtocol';
import { handOffLogin } from './protocol/NnddLoginHandoff';
import type { CmdApi } from './ipc/registerIpc';
import { initTelemetry, saveTelemetryQueue, startTelemetry } from './telemetry/Telemetry';

const log = createLogger('Main');

// 開発用: `npm run dev:fresh` (= --fresh) は、設定・DB・Cookie を一時フォルダへ隔離して毎回まっさらな状態で起動する。
// 実データには触れない。初回起動の挙動 (統計同意・本家移行の案内など) の確認用。設定を読む前に切り替える
if (!app.isPackaged && process.argv.includes('--fresh')) {
  const freshRoot = path.join(os.tmpdir(), 'nndd-re-fresh');
  const userData = path.join(freshRoot, 'userData');
  const documents = path.join(freshRoot, 'Documents');
  fs.mkdirSync(userData, { recursive: true });
  app.setPath('userData', userData);
  // 起動中のものがあれば、そのデータを消さない。多重起動の判定に使うファイルも残す
  if (app.requestSingleInstanceLock()) {
    fs.rmSync(documents, { recursive: true, force: true });
    for (const name of fs.readdirSync(userData)) {
      if (!/^(Singleton|lockfile)/i.test(name)) fs.rmSync(path.join(userData, name), { recursive: true, force: true });
    }
  }
  fs.mkdirSync(documents, { recursive: true });
  app.setPath('documents', documents);
  log.info(`--fresh: data isolated in ${freshRoot}`);
}

let mainWindow: BrowserWindow | null = null;
let library: LibraryManager | null = null;
let trayManager: TrayManager | null = null;
let backupManager: BackupManager | null = null;
let cmdApi: CmdApi | null = null;
// before-quit 開始後は true。メインウィンドウの close でトレイ常駐に回さず、終了処理の二重実行も防ぐ。
let quitCleanupStarted = false;
// 終了処理がすべて終わったか。true になるまで、アプリを終了させない
let quitCleanupDone = false;
// 終了の確認ダイアログを表示中か (二重に出さない)
let quitDialogOpen = false;
// 終了のために録画を保存している途中か
let savingRecordings = false;

// Windows: setZoomFactor後にGPUデコード動画が黒くなるバグ対策 (Electron 33 / Chromium 130)
// setZoomFactorはniconico埋め込みプレイヤー (player.streamingMode: 'niconico') でのみ呼ばれるため、
// 通常再生 (native/hls) まで巻き込んでGPUデコードを無効化しないよう起動時のモードで絞る。
// (設定変更はアプリ再起動後から反映)
if (process.platform === 'win32' && getConfigStore().get('player').streamingMode === 'niconico') {
  app.commandLine.appendSwitch('disable-accelerated-video-decode');
  app.commandLine.appendSwitch('disable-features', 'D3D11VideoDecoder,D3D12VideoDecoder');
}
// 開発版だけ、動作確認で外から操作できるように DevTools のポートを開く (127.0.0.1 からのみ接続できる)
if (!app.isPackaged) {
  app.commandLine.appendSwitch('remote-debugging-port', '9222');
}

// 匿名統計 (Aptabase) の初期化は app ready より前に行う必要がある (SDK の制約)。
// initialize 自体は何も送らない。送信は同意済みのときだけ startTelemetry / track() が行う
initTelemetry();

// 動画・画像用のスキーム。app.whenReady() より前に登録が必要
registerScheme();

// 外部 (ブラウザ拡張等) からの起動用プロトコル (nndd-re-cmd://) を登録。
// 開発時 (electron-vite経由でelectronバイナリを直接起動) はexecPathがelectron.exe自体を
// 指すため、実行対象スクリプトを追加引数で明示する必要がある (Electron公式の推奨形)。
if (process.defaultApp) {
  if (process.argv.length >= 2) {
    app.setAsDefaultProtocolClient(NNDD_RE_CMD_SCHEME, process.execPath, [path.resolve(process.argv[1])]);
  }
} else {
  app.setAsDefaultProtocolClient(NNDD_RE_CMD_SCHEME);
}

// 多重起動防止: 2つ目のインスタンスは既存ウィンドウを復元して終了
const gotTheLock = app.requestSingleInstanceLock();
/** 起動処理が終わる前に、2つ目のインスタンスから届いたコマンド */
const pendingCmdUrls: string[] = [];

/**
 * NNDD へログイン情報を渡すためだけに起動したか。
 * true の間は、画面・ライブラリ・同期などを始めず、渡し終えたら終了する。途中で普通に起動されたら、通常の起動に移る
 */
let handoffOnly = false;
/** 起動処理が終わる前から行っている受け渡し */
const handoffs: Promise<void>[] = [];
let requestFullStart: () => void = () => undefined;
const fullStartRequested = new Promise<void>((resolve) => {
  requestFullStart = resolve;
});

/** 受け渡しのコマンドなら始めて true を返す */
function startHandoff(cmdUrl: string | null): boolean {
  const parsed = cmdUrl ? parseCmdUrl(cmdUrl) : null;
  if (parsed?.action !== 'sendLogin') return false;
  handoffs.push(handOffLogin(parsed));
  return true;
}

if (!gotTheLock) {
  // 何も始めていないので、終了処理 (保存・アップロードなど) は行わない
  quitCleanupStarted = true;
  quitCleanupDone = true;
  app.quit();
} else {
  markSessionStart();
  app.on('second-instance', (_event, argv) => {
    // Windows/Linux: nndd-re-cmd:// URL起動時、2つ目のインスタンスのargvに渡ってくる
    const cmdUrl = extractCmdUrlFromArgv(argv);
    if (handoffOnly) {
      if (startHandoff(cmdUrl)) return;
      requestFullStart();
    }
    // コマンド起動ではメインウィンドウを前面に出さない (動画再生中などに割り込まないため)。
    // 前面に出す必要があるコマンド (mylist 等) は handleCmdUrl 側で行う
    // 起動処理が終わる前 (cmdApi が無い間) は、これからウィンドウが出るので何もしない
    const win = !cmdUrl && cmdApi ? ensureMainWindow() : null;
    if (win) revealWindow(win);
    if (cmdUrl && cmdApi) handleCmdUrl(cmdUrl, cmdApi);
    else if (cmdUrl) pendingCmdUrls.push(cmdUrl);
  });
}

/**
 * メインウィンドウを返す。プレイヤーだけを残して閉じられていたら作り直す。
 * ヘッドレス時と終了処理中は作らない
 */
function ensureMainWindow(): BrowserWindow | null {
  if (!mainWindow && !isHeadless && !quitCleanupStarted) mainWindow = createMainWindow();
  return mainWindow;
}

function createMainWindow(): BrowserWindow {
  const config = getConfigStore();
  const winConfig = config.get('ui').window;
  const bgColor = config.get('ui').theme === 'light' ? '#f0f0f0' : '#1e1e1e';
  // モニターを外したなどで画面外になる位置は使わない (大きさだけ引き継ぐ)
  const { x, y, width, height } = winConfig;
  const pos = x !== undefined && y !== undefined ? visibleBoundsOrUndefined({ x, y, width, height }) : undefined;

  const win = new BrowserWindow({
    width: winConfig.width,
    height: winConfig.height,
    x: pos?.x,
    y: pos?.y,
    minWidth: 960,
    minHeight: 600,
    show: false,
    autoHideMenuBar: true,
    frame: true,
    backgroundColor: bgColor,
    title: 'NNDD-RE',
    webPreferences: {
      preload: path.join(__dirname, '../preload/index.js'),
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false
    }
  });

  // サムネイルホバー時のプレビュー再生 (常にゲスト扱い) が domand CDN に直接アクセスするため、
  // プレイヤーウィンドウと同様に CORS ヘッダー注入が必要
  setupHlsSessionInterceptor(win.webContents, true);

  if (winConfig.maximized) {
    win.maximize();
  }

  win.once('ready-to-show', () => {
    win.show();
  });

  // 閉じるボタンでもトレイ常駐 (設定で有効化されている場合)
  win.on('close', (e) => {
    const cfg = getConfigStore();
    if (cfg.get('tray').minimizeToTray && trayManager?.isActive() && !quitCleanupStarted) {
      e.preventDefault();
      win.hide();
      return;
    }
    // 録画中は、ウィンドウを閉じる前に終了の確認を出す (before-quit)
    if (!quitCleanupStarted && (cmdApi?.activeRecordings().length ?? 0) > 0) {
      e.preventDefault();
      app.quit();
    }
  });

  win.on('closed', () => {
    if (mainWindow === win) mainWindow = null;
    AuthManager.cancelMfaWait();
  });

  guardWindowNavigation(win);

  // レンダラーのコンソールログをメインプロセスのログに転送
  forwardRendererConsole(win.webContents, log, 'renderer');

  // ウィンドウサイズ・位置を保存
  const saveBounds = (): void => {
    if (!win.isMaximized()) {
      const b = win.getBounds();
      config.set('ui.window', {
        width: b.width,
        height: b.height,
        x: b.x,
        y: b.y,
        maximized: false
      });
    } else {
      config.set('ui.window.maximized', true);
    }
  };
  win.on('resize', saveBounds);
  win.on('move', saveBounds);
  win.on('maximize', () => {
    config.set('ui.window.maximized', true);
    win.webContents.send(IpcChannel.WIN_MAXIMIZE_CHANGED, true);
  });
  win.on('unmaximize', () => {
    config.set('ui.window.maximized', false);
    win.webContents.send(IpcChannel.WIN_MAXIMIZE_CHANGED, false);
  });

  // 開発時は Vite dev server, プロダクションは out/renderer/index.html
  if (is.dev && process.env['ELECTRON_RENDERER_URL']) {
    win.loadURL(process.env['ELECTRON_RENDERER_URL']);
  } else {
    win.loadFile(path.join(__dirname, '../renderer/index.html'));
  }

  return win;
}

/** ライブラリの DB を開く。開けなければ、どうするかを選んでもらう。起動をやめるなら null */
async function openLibrary(dbLocation: DbLocation): Promise<LibraryManager | null> {
  for (;;) {
    try {
      return LibraryManager.createDefault(dbLocation);
    } catch (e) {
      if (!(await askBrokenDb(dbLocation.dir, e))) return null;
    }
  }
}

async function startApp(): Promise<void> {
  // 2つ目のインスタンスでは、終了するまでの間も DB や Cookie に触れない
  if (!gotTheLock) return;
  electronApp.setAppUserModelId('org.mineap.nndd-re');

  app.on('browser-window-created', (_, w) => {
    optimizer.watchWindowShortcuts(w);
  });

  const initialCmdUrl = extractCmdUrlFromArgv(process.argv);
  const startedForHandoff = !isHeadless && !!initialCmdUrl && parseCmdUrl(initialCmdUrl)?.action === 'sendLogin';
  if (startedForHandoff) {
    handoffOnly = true;
    log.info('started only for the login handoff to NNDD');
    applyConfigToMain();
    await NicoContext.initialize();
    startHandoff(initialCmdUrl);
    const allDone = async (): Promise<'done'> => {
      for (let p = handoffs.shift(); p; p = handoffs.shift()) await p;
      return 'done';
    };
    if ((await Promise.race([allDone(), fullStartRequested])) === 'done') {
      // 何も始めていないので、終了処理 (保存・アップロードなど) は行わない
      quitCleanupStarted = true;
      quitCleanupDone = true;
      app.quit();
      return;
    }
    log.info('continuing with the normal startup');
  }

  // データディレクトリ自動マイグレーション (NNDD-electron → NNDD-rebuild → NNDD-RE)
  const docsDir = app.getPath('documents');
  const migrateDir = (src: string, dst: string): void => {
    if (fs.existsSync(src) && !fs.existsSync(dst)) {
      try {
        fs.renameSync(src, dst);
        log.info(`Migrated data directory: ${src} → ${dst}`);
      } catch (err) {
        log.warn(`Failed to migrate data directory (${(err as NodeJS.ErrnoException).code}): ${src} → ${dst}`);
      }
    }
  };
  migrateDir(path.join(docsDir, 'NNDD-electron'), path.join(docsDir, 'NNDD-rebuild'));
  migrateDir(path.join(docsDir, 'NNDD-rebuild'), path.join(docsDir, 'NNDD-RE'));

  // ライブラリ (DB) 初期化 — DB は Documents/NNDD-RE/system か、設定により動画の保存先の system フォルダ
  const config = getConfigStore();
  applyConfigToMain();
  const dbLocation = await resolveDbLocation();
  library = dbLocation && (await openLibrary(dbLocation));
  if (!dbLocation || !library) {
    // 何も始めていないので、終了処理 (保存・アップロードなど) は行わない
    quitCleanupStarted = true;
    quitCleanupDone = true;
    if (isHeadless) app.exit(1);
    else app.quit();
    return;
  }

  // 動画保存先: libraryRoot 設定があればそこ、なければデフォルト (library/Downloads)
  const configuredVideoDir = config.get('libraryRoot');
  if (configuredVideoDir) {
    library.videoDir = configuredVideoDir;
  }

  // 動画のフォルダごと場所が変わったので、登録されているパスを新しい場所に付け替える
  if (dbLocation.moved) {
    const { from, to } = dbLocation.moved;
    const count = library.videoDao.relocateFolder(from, to);
    log.info(`library moved: ${from} -> ${to} (${count} videos)`);
  }

  // 必要ディレクトリ作成
  for (const d of [
    library.rootDir,
    library.libraryDir,
    library.systemDir,
    library.tempDir,
    library.playlistDir
  ]) {
    if (!fs.existsSync(d)) fs.mkdirSync(d, { recursive: true });
  }
  // 動画保存先は外付けドライブ・ネットワークドライブのことがあり、未接続だと作成に失敗する。
  // 起動は続け、保存先の設定も変えない (既定の保存先に切り替えると、次に接続したときに元へ戻らないため)
  let videoDirError: string | null = null;
  try {
    fs.mkdirSync(library.videoDir, { recursive: true });
  } catch (e) {
    videoDirError = e instanceof Error ? e.message : String(e);
    log.warn(`Video directory is not available: ${library.videoDir}:`, videoDirError);
  }
  log.info('Library root:', library.rootDir, '/ videoDir:', library.videoDir);

  backupManager = new BackupManager(library);

  // ローカル動画再生プロトコルを設定
  const cacheRoot = config.get('cacheRoot');
  const extraPaths = [library.libraryDir, library.rootDir, library.videoDir];
  if (cacheRoot) extraPaths.push(path.join(String(cacheRoot), 'cache', 'movie'));
  autoConfigureAllowedRoots(extraPaths);
  setLibraryVideoDirs(library.videoDao.list().map((v) => v.uri));
  setLibraryVideoDirSource(() => library?.videoDao.list().map((v) => v.uri) ?? []);
  registerProtocolHandler();
  await startStreamServer();

  // ニコニコAPI コンテキスト初期化 (Cookie読込)
  await NicoContext.initialize();
  // 旧単一アカウントからの移行・プロフィール更新 (ネットワーク待ちで起動を止めない)
  void AccountManager.initialize();

  // 画像キャッシュ: 起動時にフォルダを確保
  {
    const { ImageCache } = await import('./util/ImageCache');
    // フォルダを明示的に作成して常駐させる (lazy init に依存しない)
    fs.mkdirSync(ImageCache.cacheDir, { recursive: true });
    await ImageCache.init();
  }

  // ネイティブタイトルバーの明暗をテーマに合わせる
  nativeTheme.themeSource = config.get('ui').theme === 'light' ? 'light' : 'dark';

  // メインウィンドウ生成・システムトレイ初期化 (IPC登録より先に行い、参照を渡す)。
  // ヘッドレス時はどちらも作らない
  if (!isHeadless) {
    mainWindow = createMainWindow();
    trayManager = new TrayManager(ensureMainWindow);
    trayManager.initialize();
  } else {
    log.info('Headless mode: main window and tray skipped');
  }

  // ここまで false にしない (受け渡しのログインウィンドウが閉じたときに、起動の途中で終了してしまう)
  handoffOnly = false;

  // IPC 登録 (トレイ参照・メインウィンドウ参照・バックアップマネージャーを渡して連携)
  cmdApi = registerIpcHandlers(library, trayManager, () => mainWindow, ensureMainWindow, backupManager);

  const brokenConfig = getBrokenConfigPath();
  if (brokenConfig) log.error(`config file is not readable, using defaults. moved to: ${brokenConfig}`);
  if (brokenConfig && mainWindow) {
    void dialog.showMessageBox(mainWindow, {
      type: 'warning',
      title: 'NNDD-RE',
      message: '設定ファイルを読み込めなかったため、初期設定で起動しました',
      detail:
        `元のファイルは、次の場所に残しています。\n${brokenConfig}\n\n` +
        '保存先の変更やログインなどは、もう一度設定してください。ダウンロードした動画とライブラリの登録は、そのまま残っています。'
    });
  }

  if (dbLocation.warning && mainWindow) {
    void dialog.showMessageBox(mainWindow, {
      type: 'warning',
      title: 'NNDD-RE',
      message: 'データベースの場所を変えられませんでした',
      detail: dbLocation.warning
    });
  }

  if (videoDirError && mainWindow) {
    // 閉じられるまで待たない (起動処理を止めない)
    void dialog.showMessageBox(mainWindow, {
      type: 'warning',
      title: 'NNDD-RE',
      message: '動画の保存先を開けません',
      detail:
        `${library.videoDir}\n\n` +
        'ドライブが接続されているか確認してください。接続するまで、この場所の動画の再生と、この場所へのダウンロードはできません。\n' +
        '保存先は「設定」から変更できます。'
    });
  }

  // 初回起動時、nndd-re-cmd:// URL経由の起動なら処理 (Windows/Linuxはargv、未起動時のみここで拾う)
  if (initialCmdUrl && !startedForHandoff) {
    handleCmdUrl(initialCmdUrl, cmdApi);
  }
  for (const url of pendingCmdUrls.splice(0)) handleCmdUrl(url, cmdApi);

  // 起動時自動アップロード: バックグラウンド実行、起動処理(ウィンドウ表示等)をブロックしない
  void backupManager.autoUploadActiveProfile();

  // 起動時ニコ動視聴履歴差分取得: バックグラウンド実行、起動処理をブロックしない
  void NicoHistoryClient.syncOnStartup(library.nicoWatchHistoryDao);

  // 起動時アップデート確認: バックグラウンド実行、起動処理をブロックしない
  const updateMode = config.get('update').mode;
  if (updateMode !== 'off' && !isHeadless) {
    void getUpdateManager().checkOnStartup(() => mainWindow, updateMode);
  }

  // 匿名統計: 同意済みなら起動イベントと設定を送り、生存通知を始める (未同意なら何もしない)
  startTelemetry();

  app.on('activate', () => {
    ensureMainWindow();
  });
}

app
  .whenReady()
  .then(startApp)
  .catch((e: unknown) => {
    log.error('startup failed:', e);
    // 画面が動き始めた後の失敗なら、そのまま使えるようにする
    if (cmdApi) return;
    // ウィンドウが無いままプロセスだけ残ると、もう一度起動することもできない
    if (!isHeadless) dialog.showErrorBox('NNDD-RE を起動できませんでした', e instanceof Error ? e.message : String(e));
    app.exit(1);
  });

app.on('window-all-closed', () => {
  // ヘッドレスはプレイヤーウィンドウを閉じても常駐し続ける (終了は SIGTERM 等)
  if (isHeadless || handoffOnly) return;
  // トレイアイコンから戻せるときだけ、アプリを終了せずに残す
  const config = getConfigStore();
  if (config.get('tray').minimizeToTray && trayManager?.isActive()) {
    return;
  }
  if (process.platform !== 'darwin') {
    app.quit();
  }
});

/** 録画中なら、どう終了するかを確認する。終了してよければ true */
async function confirmQuitWhileRecording(): Promise<boolean> {
  const api = cmdApi;
  const titles = api?.activeRecordings() ?? [];
  if (!api || titles.length === 0) return true;

  if (isHeadless) {
    // 確認できないので、保存を待ってから終わる。間に合わない分は次回起動時に保存する
    await Promise.race([api.stopRecordingsForQuit(), new Promise<void>((r) => setTimeout(r, 60_000))]);
    return true;
  }

  const options: Electron.MessageBoxOptions = {
    type: 'warning',
    title: 'NNDD-RE',
    message: savingRecordings ? '録画を保存しています' : '録画中の番組があります',
    detail:
      `${titles.join('\n')}\n\n` +
      (savingRecordings
        ? '保存が終わると自動で終了します。'
        : '終了すると録画は止まります。') +
      '「すぐに終了」を選ぶと、ここまでの録画は次回起動時に保存します。',
    buttons: savingRecordings
      ? ['保存を待つ', 'すぐに終了']
      : ['録画を止めて保存してから終了', 'すぐに終了', 'キャンセル'],
    defaultId: 0,
    cancelId: savingRecordings ? 0 : 2,
    noLink: true
  };
  quitDialogOpen = true;
  let response: number;
  try {
    const parent = mainWindow && !mainWindow.isDestroyed() && mainWindow.isVisible() ? mainWindow : null;
    response = (parent ? await dialog.showMessageBox(parent, options) : await dialog.showMessageBox(options)).response;
  } finally {
    quitDialogOpen = false;
  }
  if (response === 1) return true;
  if (savingRecordings) return false; // 保存を待っている最初の呼び出しが、終わりしだい終了する
  if (response !== 0) {
    getUpdateManager().cancelInstallRequest();
    cancelRelaunch();
    return false;
  }
  savingRecordings = true;
  await api.stopRecordingsForQuit();
  savingRecordings = false;
  return true;
}

// before-quit はリスナーが Promise を返しても Electron 自身は完了を待たないため、
// event.preventDefault() で一旦終了をキャンセルし、非同期クリーンアップ完了後に
// 改めて app.quit() を呼ぶ (2回目の発火は quitCleanupDone で素通りさせる)。
// 途中でウィンドウがすべて閉じても before-quit が発火するので、終わるまでは止め続ける。
app.on('before-quit', (event) => {
  if (quitCleanupDone) return;
  event.preventDefault();
  if (quitCleanupStarted || quitDialogOpen) return;

  void (async () => {
    if (!(await confirmQuitWhileRecording())) return;
    if (quitCleanupStarted) return; // 保存を待っている間に「すぐに終了」が選ばれた
    quitCleanupStarted = true;

    /** 1 つ失敗しても、残りの処理 (データベースを閉じるなど) は続ける */
    const step = async (name: string, fn: () => unknown): Promise<void> => {
      try {
        await fn();
      } catch (e) {
        log.error(`quit cleanup failed (${name}):`, e);
      }
    };
    // 終了処理の間に失敗や完了として記録されないよう、最初に止めて保存する
    await step('downloads', () => cmdApi?.suspendDownloadsForQuit());
    await step('telemetry', saveTelemetryQueue);
    await step('stream server', stopStreamServer);
    await step('players', () => PlayerManager.get().closeAll());
    // 内蔵HTTPサーバーと Tailscale への公開 (serve の設定・サイドカー) を止める。応答しなくても終了を妨げない
    await step('http server', () => Promise.race([shutdownHttpServer(), new Promise<void>((r) => setTimeout(r, 5000))]));
    // ストリーミングキャッシュ (userData/cache/movie) は次回シーク再生のため保持する
    await step('tray', () => {
      trayManager?.destroy();
      trayManager = null;
    });
    // 終了時自動アップロード: library.close() より前に実行。前回アップロード時から
    // 変更がなければ内部でスキップされる (無駄なアップロードの積み重ねを防ぐ)。
    // ネットワーク遅延で終了処理がハングしないよう、最大8秒でタイムアウトして先へ進む。
    await step('auto upload', () =>
      Promise.race([
        backupManager?.autoUploadActiveProfile(),
        new Promise<void>((resolve) => setTimeout(resolve, 8000))
      ])
    );
    backupManager = null;
    await step('library', () => {
      library?.close();
      library = null;
    });
    // 終了処理の待ち時間中に増えた分も残す (送れなかった操作イベントは次回起動時に送る)
    await step('telemetry', saveTelemetryQueue);
    quitCleanupDone = true;
    // ダウンロード済みの更新は、終了処理がすべて終わってから適用する
    let installing = false;
    try {
      installing = getUpdateManager().installOnQuit();
    } catch (e) {
      log.warn('install on quit failed:', e);
    }
    // 更新を適用するときは、インストーラーが起動し直す
    if (!installing) relaunchOnQuit();
    // インストーラーの起動に失敗したときの再試行 (管理者権限での起動) が済んでから終わる
    setImmediate(() => app.quit());
  })();
});
