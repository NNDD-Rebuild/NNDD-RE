import { BrowserWindow, screen, type Rectangle } from 'electron';
import { visibleBoundsOrUndefined } from '../util/windowBounds';
import { guardWindowNavigation } from '../util/ExternalLinkOpener';
import path from 'node:path';
import fs from 'node:fs';
import { CommentWindowManager } from './CommentWindowManager';
import { is } from '@electron-toolkit/utils';
import { getConfigStore } from '../config/ConfigStore';
import { VideoFileSuffix } from '@shared/constants';
import { IpcChannel, type OpenPlayerParams, type PlayerLocalFiles } from '@shared/types';
import { createLogger } from '../util/Logger';
import { forwardRendererConsole } from '../util/RendererConsole';
import { setupHlsSessionInterceptor } from './HlsSessionInterceptor';
import { registerProtocolHandlerForSession } from './LocalVideoProtocol';
import { findNicowariFiles, NICOWARI_MARK } from '../library/NicowariSwf';
import { findThumbImage } from '../library/thumbImage';
import { getDiscordRpcManager } from '../discord/DiscordRpcManager';

const log = createLogger('PlayerManager');

/** 前回のサイズを覚えていないときの大きさ */
const DEFAULT_SIZE = { width: 1440, height: 900 };

export type { OpenPlayerParams };

/**
 * 動画プレイヤーウィンドウの管理。
 * 元: src/org/mineap/nndd/player/PlayerManager.as
 *   プレイヤーは 1 ウィンドウのみ。開いていれば常にそれを再利用する
 *   (hideWatchHistory の切替時だけ partition が変わるため作り直す)。
 */
export class PlayerManager {
  private static instance: PlayerManager | null = null;

  private windows = new Map<number, BrowserWindow>();

  static get(): PlayerManager {
    if (!this.instance) this.instance = new PlayerManager();
    return this.instance;
  }

  /** window ごとの hideWatchHistory 状態 (partition分離判定用) */
  private windowHideHistory = new WeakMap<BrowserWindow, boolean>();
  /** 音声のみ用に小型化・リサイズ/最大化ロックしているウィンドウ */
  private miniLockedWindows = new WeakSet<BrowserWindow>();
  /** 最大化・全画面・音声のみ用の小型化をしていないときの、最後のサイズ・位置 */
  private normalBounds = new WeakMap<BrowserWindow, Rectangle>();
  /** 画面側が起動パラメータを受け取れる状態になったウィンドウ */
  private readyWindows = new WeakSet<BrowserWindow>();
  /** 画面の準備ができたら渡す起動パラメータ。準備中に別の動画を開いたら新しい方で置き換える */
  private pendingInit = new WeakMap<BrowserWindow, OpenPlayerParams>();

  /**
   * プレイヤーウィンドウを開く。既存ウィンドウがあれば再利用して新しい動画パラメータを送信。
   */
  open(params: OpenPlayerParams): BrowserWindow {
    params = this.applyAudioOnlyDetection(params);
    const config = getConfigStore();
    const hideHistory = config.get('hideWatchHistory') ?? false;

    if (this.windows.size > 0) {
      const [, existing] = [...this.windows.entries()][0];
      const existingHideHistory = this.windowHideHistory.get(existing) ?? false;
      // hideWatchHistory 状態が切り替わったら既存windowを閉じて新規作成する。
      // partition が違う (Cookie分離 or 共有) ため再利用不可。
      if (existingHideHistory !== hideHistory) {
        log.info(`hideWatchHistory 切替 (${existingHideHistory} → ${hideHistory}), 既存プレイヤーを閉じて再生成`);
        // 新しいウィンドウが同じ場所に開くよう、閉じる前に覚えておく
        this.saveBounds(existing);
        existing.close();
      } else {
        this.applyWindowMode(existing, !!params.audioOnly);
        this.sendInit(existing, params);
        if (!params.autoNext || !existing.isMinimized()) {
          existing.show();
          existing.focus();
        }
        return existing;
      }
    }

    const bgColor = config.get('ui').theme === 'light' ? '#f0f0f0' : '#000000';

    const isMini = !!params.audioOnly;
    // 音声のみの小さいウィンドウには、覚えておいた位置・サイズを使わない。
    // 保存位置が今の画面構成で画面外 (モニター取り外し等) のときも使わない
    const saved = isMini ? undefined : visibleBoundsOrUndefined(config.get('player').windowBounds);
    const workArea = (saved ? screen.getDisplayMatching(saved) : screen.getPrimaryDisplay()).workArea;
    const size = isMini ? { width: 1100, height: 120 } : (saved ?? DEFAULT_SIZE);
    // hideWatchHistory=ON時は Cookie を共有しない一時partitionを使う。
    // persist: プレフィックス無し = メモリセッション (アプリ再起動やwindow破棄で消える)。
    // これで default session の nicovideo.jp Cookie が player の HLS リクエストに送られなくなり、
    // guest access-rights で発行された CloudFront URL が uid 不整合で 403 になるのを回避する。
    const partition = hideHistory ? `nndd-guest-${Date.now()}` : undefined;
    const win = new BrowserWindow({
      width: Math.min(size.width, workArea.width),
      height: Math.min(size.height, workArea.height),
      ...(saved ? { x: saved.x, y: saved.y } : {}),
      minWidth: isMini ? 300 : 640,
      minHeight: isMini ? 100 : 400,
      // 音声のみ (ミニ) は最大化・全画面・サイズ変更しても意味がないため無効化
      resizable: !isMini,
      maximizable: !isMini,
      fullscreenable: !isMini,
      autoHideMenuBar: true,
      backgroundColor: bgColor,
      title: 'NNDD-RE Player',
      alwaysOnTop: config.get('player').alwaysOnTop,
      show: false,
      webPreferences: {
        preload: path.join(__dirname, '../preload/index.js'),
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        ...(partition ? { partition } : {})
      }
    });
    this.windowHideHistory.set(win, hideHistory);
    if (isMini) this.miniLockedWindows.add(win);
    else this.normalBounds.set(win, win.getNormalBounds());
    // close の時点の getBounds() はずれることがあるため、動かすたびに控える (CommentWindowManager と同じ)
    const trackBounds = (): void => {
      if (win.isDestroyed() || win.isMinimized() || win.isFullScreen() || this.miniLockedWindows.has(win)) return;
      this.normalBounds.set(win, win.getNormalBounds());
    };
    win.on('move', trackBounds);
    win.on('resize', trackBounds);
    win.on('close', () => this.saveBounds(win));

    // 概要欄等のリンクは外部ブラウザで開く。about:blank 等 (Document Picture-in-Picture は Electron 非対応) は開かない
    guardWindowNavigation(win);

    // 'native' モード用: hls.js → ニコニコCDN直接アクセスに必要なCookie/CORS処理
    setupHlsSessionInterceptor(win.webContents, hideHistory);
    // partition (hideWatchHistory=ON) はdefaultSessionと別セッションのため、
    // nndd-re-local:// プロトコルを個別に登録しないとローカル再生が失敗する。
    if (partition) {
      registerProtocolHandlerForSession(win.webContents.session);
    }

    this.sendInit(win, params);

    // レンダラーのコンソールログをメインプロセスのログに転送
    forwardRendererConsole(win.webContents, log, 'renderer');

    // 埋め込みプレイヤーのビューを作り直したときにも発生するので、1 回だけ受ける
    win.once('ready-to-show', () => {
      if (saved?.maximized && !this.miniLockedWindows.has(win)) win.maximize();
      win.show();
    });
    // BrowserWindow レベルのフルスクリーン（OSボタン）を renderer に通知
    win.on('enter-full-screen', () => {
      win.webContents.send(IpcChannel.PLAYER_WINDOW_FULLSCREEN, true);
    });
    win.on('leave-full-screen', () => {
      win.webContents.send(IpcChannel.PLAYER_WINDOW_FULLSCREEN, false);
    });
    // closed 後は webContents に触れないので、ID は先に控えておく
    const webContentsId = win.webContents.id;
    win.on('closed', () => {
      // レンダラー側の unmount は ×閉じ時に間に合わないことがあるため、Discord Presence はここでもクリアする
      void getDiscordRpcManager().clearActivity(webContentsId);
      CommentWindowManager.get().close();
      this.windows.delete(win.id);
    });

    // 開発時は dev server, それ以外は out/renderer/player.html
    if (is.dev && process.env['ELECTRON_RENDERER_URL']) {
      win.loadURL(`${process.env['ELECTRON_RENDERER_URL']}/player.html`);
    } else {
      win.loadFile(path.join(__dirname, '../renderer/player.html'));
    }

    this.windows.set(win.id, win);
    return win;
  }

  /** 次に開くときのために、位置・サイズを保存する。音声のみでしか使わなかったウィンドウは何も保存しない */
  private saveBounds(win: BrowserWindow): void {
    const bounds = this.normalBounds.get(win);
    if (!bounds || win.isDestroyed()) return;
    try {
      const { x, y, width, height } = bounds;
      getConfigStore().set('player.windowBounds', { x, y, width, height, maximized: win.isMaximized() });
    } catch (e) {
      log.warn('プレイヤーの位置・サイズを保存できませんでした', e);
    }
  }

  /** 起動パラメータを画面へ渡す。画面の準備がまだなら、markReady() まで持っておく */
  private sendInit(win: BrowserWindow, params: OpenPlayerParams): void {
    const resolved: OpenPlayerParams = { ...params };
    // ローカル再生時、付帯ファイル群を自動探索
    if (resolved.localPath && !resolved.localFiles) {
      resolved.localFiles = this.resolveLocalFiles(resolved.localPath);
    }
    if (this.readyWindows.has(win)) win.webContents.send(IpcChannel.PLAYER_INIT, resolved);
    else this.pendingInit.set(win, resolved);
  }

  /** 画面側が起動パラメータの受け取りを始めたときに呼ぶ (PLAYER_READY) */
  markReady(win: BrowserWindow): void {
    if (this.windows.get(win.id) !== win) return;
    this.readyWindows.add(win);
    const params = this.pendingInit.get(win);
    if (!params) return;
    this.pendingInit.delete(win);
    win.webContents.send(IpcChannel.PLAYER_INIT, params);
  }

  /**
   * 既存ウィンドウを音声のみ (小型・ロック) / 通常に切り替える。
   * ロックしていないウィンドウ、特に最大化中のウィンドウには resizable 等を触らない
   * (最大化中に切り替えるとウィンドウ状態が壊れ、最大化を解除できなくなるため)。
   */
  private applyWindowMode(win: BrowserWindow, audioOnly: boolean): void {
    if (win.isDestroyed()) return;
    if (audioOnly) {
      // 最大化・全画面中は音声のみに切り替わってもウィンドウをそのままにする
      // (全画面は renderer 側が音声のみ画面でも維持し、全画面ボタンで解除できる)
      if (win.isMaximized() || win.isFullScreen()) return;
      // 音声のみは最大化・全画面・サイズ変更しても意味がないため無効化。
      // 非リサイズ化すると setSize が効かない環境があるため、サイズ設定後にロックする
      // 先に印を付け、縮めたサイズを通常のサイズとして控えないようにする
      this.miniLockedWindows.add(win);
      win.setResizable(true);
      win.setMinimumSize(300, 100);
      this.resizeWithinWorkArea(win, 1100, 120);
      win.setResizable(false);
      win.setMaximizable(false);
      win.setFullScreenable(false);
    } else if (this.miniLockedWindows.has(win)) {
      // 音声のみ用のロックを解除して、前の通常サイズへ戻す
      const last = this.normalBounds.get(win);
      const saved = getConfigStore().get('player').windowBounds;
      const size = last ?? saved ?? DEFAULT_SIZE;
      win.setResizable(true);
      win.setMaximizable(true);
      win.setFullScreenable(true);
      win.setMinimumSize(640, 400);
      this.miniLockedWindows.delete(win);
      this.resizeWithinWorkArea(win, size.width, size.height);
      // 音声のみで開いたウィンドウなら、前回の最大化もここで戻す
      if (!last && saved?.maximized) win.maximize();
    }
  }

  /**
   * ウィンドウをディスプレイの作業領域に収まる範囲で指定サイズにする。
   * 小さい画面でウィンドウがはみ出さないよう、サイズを縮め、位置も作業領域内に寄せる。
   */
  private resizeWithinWorkArea(win: BrowserWindow, width: number, height: number): void {
    const { x, y } = win.getBounds();
    const wa = screen.getDisplayMatching(win.getBounds()).workArea;
    const w = Math.min(width, wa.width);
    const h = Math.min(height, wa.height);
    win.setBounds({
      x: Math.max(wa.x, Math.min(x, wa.x + wa.width - w)),
      y: Math.max(wa.y, Math.min(y, wa.y + wa.height - h)),
      width: w,
      height: h
    });
  }

  /**
   * localPath の拡張子が .m4a (音声のみDL済みファイル) なら audioOnly を強制する。
   */
  private applyAudioOnlyDetection(params: OpenPlayerParams): OpenPlayerParams {
    if (params.localPath && path.extname(params.localPath).toLowerCase() === '.m4a') {
      return { ...params, audioOnly: true, audioOnlyDetected: !params.audioOnly };
    }
    return params;
  }

  /**
   * 動画ファイルのフルパスから、NNDD 互換の付帯ファイル群を探索。
   *   `title - [id].mp4` の隣にある
   *     `title - [id].xml` (コメント)
   *     `title - [id][Owner].xml` (投コメ)
   *     `title - [id][ThumbInfo].xml` (動画情報)
   *     `title - [id].jpg` (サムネ)
   *   旧形式 `[id]title.mp4` も後方互換で対応。
   */
  resolveLocalFiles(videoPath: string): PlayerLocalFiles {
    const dir = path.dirname(videoPath);
    const base = path.basename(videoPath).replace(/\.[^.]+$/, '');
    const pick = (suffix: string): string | undefined => {
      const p = path.join(dir, `${base}${suffix}`);
      return fs.existsSync(p) ? p : undefined;
    };
    // ThumbInfo XML を優先、なければ旧 [info].txt にフォールバック
    const thumbInfoXml =
      pick(VideoFileSuffix.THUMB_INFO_XML) ??
      pick(VideoFileSuffix.INFO_TXT_LEGACY);
    // 投コメは新形式 [Owner].xml を優先、なければ旧 [owner].xml
    const ownerCommentXml =
      pick(VideoFileSuffix.OWNER_COMMENT_XML) ??
      pick(VideoFileSuffix.OWNER_COMMENT_XML_LEGACY);
    const thumbImage = findThumbImage(path.join(dir, base)) ?? undefined;
    let nicowari: string[] = [];
    try {
      const entries = fs.readdirSync(dir).filter((name) => name.includes(NICOWARI_MARK));
      nicowari = findNicowariFiles(videoPath, entries);
    } catch {
      // フォルダが読めなければニコ割なし扱い
    }
    return {
      commentXml: pick(VideoFileSuffix.COMMENT_XML),
      ownerCommentXml,
      thumbInfoXml,
      thumbImage,
      ichibaHtml: pick(VideoFileSuffix.ICHIBA_INFO_HTML),
      nowCommentJson: pick(VideoFileSuffix.NOW_COMMENT_JSON),
      nicowari
    };
  }

  /** 設定 player.alwaysOnTop を、開いているウィンドウへ反映する */
  applyAlwaysOnTop(): void {
    const onTop = getConfigStore().get('player').alwaysOnTop;
    for (const w of this.windows.values()) {
      if (!w.isDestroyed()) w.setAlwaysOnTop(onTop);
    }
  }

  closeAll(): void {
    for (const w of this.windows.values()) {
      try {
        w.close();
      } catch {
        // ignore
      }
    }
    this.windows.clear();
  }

  count(): number {
    return this.windows.size;
  }
}
