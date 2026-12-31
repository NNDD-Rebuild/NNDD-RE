import { BrowserWindow } from 'electron';
import path from 'node:path';
import { is } from '@electron-toolkit/utils';
import { IpcChannel } from '@shared/types';
import type { NNDDREComment } from '@shared/types';
import { createLogger } from '../util/Logger';
import { guardWindowNavigation } from '../util/ExternalLinkOpener';
import { forwardRendererConsole } from '../util/RendererConsole';
import { getConfigStore } from '../config/ConfigStore';
import { revealWindow, visibleBoundsOrUndefined } from '../util/windowBounds';

const log = createLogger('CommentWindowManager');

export interface CommentWindowInitData {
  videoId: string;
  title: string;
  comments: NNDDREComment[];
  /** ローカルコメントXMLパス (過去コメントタブで使用) */
  localCommentXmlPath?: string;
  /** ニコニコ市場情報HTMLパス (旧NNDDファイル) */
  ichibaHtmlPath?: string;
  /** ログイン中の自分のユーザーID */
  viewerId?: string;
}

/**
 * コメント一覧専用の別 BrowserWindow を管理する。
 * プレイヤーウィンドウ 1 つに対して 1 つのコメントウィンドウ。
 */
export class CommentWindowManager {
  private static instance: CommentWindowManager | null = null;
  static get(): CommentWindowManager {
    if (!this.instance) this.instance = new CommentWindowManager();
    return this.instance;
  }

  private win: BrowserWindow | null = null;
  /** シーク中継先 (プレイヤーウィンドウ) */
  private playerWin: BrowserWindow | null = null;
  /** ready-to-show 前に届いた init データをバッファ */
  private pendingInit: CommentWindowInitData | null = null;
  /** renderer 側 IPC リスナー登録完了 (COMMENT_WINDOW_READY 受信済み) か */
  private ready = false;
  /** COMMENT_WINDOW_READY が来ないまま表示が遅延し続けないためのフォールバックタイマー */
  private showFallbackTimer: NodeJS.Timeout | null = null;

  /**
   * コメントウィンドウを開く。既存なら再利用してデータを更新。
   */
  open(playerWin: BrowserWindow, data: CommentWindowInitData): void {
    this.playerWin = playerWin;
    getConfigStore().set('player.commentWindowAutoOpen', true);

    if (this.win && !this.win.isDestroyed()) {
      if (!this.ready) {
        // まだ受け取れないので、準備ができたときに送る内容を差し替える
        this.pendingInit = data;
        return;
      }
      // 既存ウィンドウに新データを送信してフォーカス (位置は維持)
      this.win.webContents.send(IpcChannel.COMMENT_WINDOW_INIT, data);
      revealWindow(this.win);
      return;
    }

    this.ready = false;
    this.pendingInit = data;

    // 保存済みboundsがあればそれを使う。なければプレイヤーウィンドウの右隣に配置
    const playerBounds = playerWin.getBounds();
    // 保存位置が今の画面構成で画面外 (モニター取り外し等) なら使わない
    const savedBounds = visibleBoundsOrUndefined(
      getConfigStore().get('player.commentWindowBounds') as
        | { width: number; height: number; x: number; y: number; maximized?: boolean }
        | undefined
    );
    const winX = savedBounds?.x ?? playerBounds.x + playerBounds.width;
    const winY = savedBounds?.y ?? playerBounds.y;
    const winW = savedBounds?.width ?? 540;
    const winH = savedBounds?.height ?? (playerBounds.height > 0 ? playerBounds.height : 760);
    const shouldMaximize = savedBounds?.maximized === true;

    const bgColor = getConfigStore().get('ui').theme === 'light' ? '#f0f0f0' : '#1e1e1e';
    const win = new BrowserWindow({
      width: winW,
      height: winH,
      x: winX,
      y: winY,
      minWidth: 280,
      minHeight: 300,
      autoHideMenuBar: true,
      backgroundColor: bgColor,
      title: `コメント一覧 — ${data.title}`,
      show: false,
      webPreferences: {
        preload: path.join(__dirname, '../preload/index.js'),
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false
      }
    });

    // close イベント時の getBounds() は Windows DWM の都合で y がズレることがある。
    // move/resize で安定した復元サイズ (getNormalBounds) を追跡し、close 時はそれを使う。
    // 最大化中は getBounds() が画面全体を返すため getNormalBounds() で復元座標を取得する。
    let latestBounds = { x: winX, y: winY, width: winW, height: winH };
    win.on('move', () => {
      if (win.isDestroyed() || win.isMinimized()) return;
      latestBounds = win.getNormalBounds();
    });
    win.on('resize', () => {
      if (win.isDestroyed() || win.isMinimized()) return;
      latestBounds = win.getNormalBounds();
    });

    guardWindowNavigation(win);
    forwardRendererConsole(win.webContents, log, 'comment-renderer');

    // ready-to-show は「初回描画完了」のタイミングで発火するが、React 側の
    // useEffect (IPC リスナー登録) 完了より先に発火することがある (特に Linux)。
    // そのため表示自体も notifyReady() (初期データ送信後) まで遅らせる。
    // COMMENT_WINDOW_READY が来ない異常系に備え、一定時間後に強制表示するフォールバックを持つ。
    win.once('ready-to-show', () => {
      if (shouldMaximize) win.maximize();
      this.showFallbackTimer = setTimeout(() => {
        this.showFallbackTimer = null;
        if (!win.isDestroyed()) win.show();
      }, 1000);
    });

    win.on('close', () => {
      try {
        getConfigStore().set('player.commentWindowBounds', {
          width: latestBounds.width,
          height: latestBounds.height,
          x: latestBounds.x,
          y: latestBounds.y,
          maximized: win.isMaximized()
        });
      } catch {
        // ignore
      }
    });

    win.on('closed', () => {
      log.verbose('comment window closed');
      getConfigStore().set('player.commentWindowAutoOpen', false);
      if (this.showFallbackTimer) {
        clearTimeout(this.showFallbackTimer);
        this.showFallbackTimer = null;
      }
      // 「過去コメント」タブのまま閉じても、映像を今のコメントの表示に戻す
      this.relayPastComments(null);
      this.win = null;
      this.playerWin = null;
    });

    if (is.dev && process.env['ELECTRON_RENDERER_URL']) {
      win.loadURL(`${process.env['ELECTRON_RENDERER_URL']}/comment.html`);
    } else {
      win.loadFile(path.join(__dirname, '../renderer/comment.html'));
    }

    this.win = win;
  }

  /** renderer 側の IPC リスナー登録完了通知を受けて、保留中の初期化データを送信する */
  notifyReady(): void {
    this.ready = true;
    if (this.showFallbackTimer) {
      clearTimeout(this.showFallbackTimer);
      this.showFallbackTimer = null;
    }
    if (this.win && !this.win.isDestroyed() && this.pendingInit) {
      this.win.webContents.send(IpcChannel.COMMENT_WINDOW_INIT, this.pendingInit);
      this.pendingInit = null;
    }
    if (this.win && !this.win.isDestroyed()) {
      this.win.show();
    }
  }

  /**
   * コメント配列と、ログイン中の自分のユーザーID を更新する。
   * renderer 側の準備 (COMMENT_WINDOW_READY) が済むまでは送信してもリスナー未登録で
   * ロストするため、保留中の初期化データがあればそちらを更新するに留める。
   */
  pushComments(comments: NNDDREComment[], viewerId?: string): void {
    if (!this.ready) {
      if (this.pendingInit) {
        this.pendingInit.comments = comments;
        this.pendingInit.viewerId = viewerId;
      }
      return;
    }
    if (this.win && !this.win.isDestroyed()) {
      this.win.webContents.send(IpcChannel.COMMENT_WINDOW_PUSH, comments, viewerId);
    }
  }

  /** 再生位置を更新する */
  pushTime(timeSec: number): void {
    if (!this.ready) return;
    if (this.win && !this.win.isDestroyed()) {
      this.win.webContents.send(IpcChannel.COMMENT_WINDOW_TIME, timeSec);
    }
  }

  /** 映像の上でクリックしたコメントを、一覧で選ばせる */
  pushSelect(request: { key: string }): void {
    if (this.ready && this.win && !this.win.isDestroyed()) {
      this.win.webContents.send(IpcChannel.COMMENT_WINDOW_SELECT, request);
    }
  }

  /** コメントウィンドウからのシーク要求をプレイヤーに中継する */
  relaySeek(timeSec: number): void {
    if (this.playerWin && !this.playerWin.isDestroyed()) {
      this.playerWin.webContents.send(IpcChannel.PLAYER_SEEK, timeSec);
    }
  }

  /** コメントウィンドウでコメントを取り直したことをプレイヤーに伝える */
  relayRefetched(videoId: string, files: import('@shared/types').PlayerLocalFiles): void {
    if (this.playerWin && !this.playerWin.isDestroyed()) {
      this.playerWin.webContents.send(IpcChannel.PLAYER_COMMENTS_REFETCHED, videoId, files);
    }
  }

  /** コメントウィンドウからの過去コメント配列をプレイヤーに中継する */
  relayPastComments(comments: import('@shared/types').NNDDREComment[] | null): void {
    if (this.playerWin && !this.playerWin.isDestroyed()) {
      this.playerWin.webContents.send(IpcChannel.PLAYER_PAST_COMMENTS, comments);
    }
  }

  close(): void {
    if (this.win && !this.win.isDestroyed()) {
      this.win.close();
    }
    this.win = null;
    this.playerWin = null;
  }

  isOpen(): boolean {
    return !!this.win && !this.win.isDestroyed();
  }
}
