import { spawn } from 'node:child_process';
import { BrowserWindow, screen, type Session, type WebContents } from 'electron';
import path from 'node:path';
import { is } from '@electron-toolkit/utils';
import { IpcChannel, type LiveCommentRange, type LiveEvent, type LiveStartResult, type LivePostCommentRequest, type LivePostCommentResult } from '@shared/types';
import { getConfigStore } from '../config/ConfigStore';
import { createLogger } from '../util/Logger';
import { guardWindowNavigation } from '../util/ExternalLinkOpener';
import { forwardRendererConsole } from '../util/RendererConsole';
import { getDiscordRpcManager } from '../discord/DiscordRpcManager';
import { LiveDownloader } from '../nicovideo/live/LiveDownloader';
import { LiveSession, cookieMatches, type LiveStreamCookie } from '../nicovideo/live/LiveSession';

const log = createLogger('LivePlayerManager');

const NICO_URL_PATTERNS = ['https://*.nicovideo.jp/*'];

/**
 * プレイヤーの URL に付ける NCV 連携の状態 (コメントリストをタブ表示に固定するかの判断に使う)
 * - linked: NCV から呼ばれた (NCV は起動済み)
 * - pending: RE から NCV を起動する予定。起動するかは視聴開始後に決まり、LiveStartResult.ncvLaunched で返す
 */
type NcvLink = 'linked' | 'pending';

/**
 * 生放送プレイヤーウィンドウの管理。
 *
 * ウィンドウごとにメモリ上の専用 partition を使い、HLS 取得に必要な署名Cookie
 * (視聴WebSocket の stream.cookies) を webRequest でリクエストヘッダーへ付与する。
 * hls.js は withCredentials 無しで取得するため、Chromium の Cookie ストアに
 * 入れても送られない (HlsSessionInterceptor と同じ理由)。
 */
export class LivePlayerManager {
  private static instance: LivePlayerManager | null = null;

  /** partition セッション → そのウィンドウで視聴中の番組の stream.cookies */
  private readonly streamCookies = new WeakMap<Session, LiveStreamCookie[]>();
  /** webContents.id → 視聴セッション */
  private readonly sessions = new Map<number, LiveSession>();
  /** webContents.id → 視聴を始めようとしている番組 (番組ページの取得中など、まだ接続していない間) */
  private readonly starting = new Map<number, string>();
  /**
   * 開いている生放送ウィンドウ → 表示中の番組。
   * requestedId は開くときに指定された ID (co/ch の場合もある)、programId は解決後の lv ID
   */
  private readonly windows = new Map<
    BrowserWindow,
    {
      requestedId: string;
      programId?: string;
      /** NCV 連携 ON で開いた。タイムシフトかどうかは視聴開始後に分かるので、起動は startSession で決める */
      ncvPending?: boolean;
      /** NCV を起動済み (視聴を開始し直しても二重に起動しない) */
      ncvLaunched?: boolean;
    }
  >();
  private seq = 0;

  static get(): LivePlayerManager {
    if (!this.instance) this.instance = new LivePlayerManager();
    return this.instance;
  }

  /**
   * 生放送プレイヤーを開く。
   * - 同じ番組を表示中のウィンドウがあれば、それを前面に出すだけ
   * - 設定 live.allowMultipleWindows が OFF なら、既存の生放送ウィンドウで番組を切り替える
   * - 設定 live.ncvEnabled が ON なら NCV も起動する (同じ番組を開き済みの場合と fromNcv の場合を除く)。
   *   起動は視聴開始後 (startSession) で、タイムシフトは設定 live.ncvTimeshift が OFF なら起動しない
   *   fromNcv は NCV 側から RE が呼ばれたことを示し、NCV を再び起動する相互起動ループを防ぐ
   */
  open(programId: string, opts?: { fromNcv?: boolean }): void {
    const same = [...this.windows].find(
      ([, v]) => v.requestedId === programId || v.programId === programId
    )?.[0];
    if (same) {
      this.focus(same);
      return;
    }
    // NCV 連携で開く場合 (RE から NCV を起動した / NCV から呼ばれた) は、コメントは NCV で見るため
    // コメントリストを浮動ウィンドウにせずタブ表示に固定する
    const ncv: NcvLink | undefined = opts?.fromNcv ? 'linked' : this.ncvWanted() ? 'pending' : undefined;
    const ncvPending = ncv === 'pending';
    const allowMultiple = getConfigStore().get('live')?.allowMultipleWindows ?? false;
    const reuse = allowMultiple ? undefined : [...this.windows.keys()][0];
    if (reuse) {
      // 読み込み直すと renderer が LIVE_START し直し、同じ webContents の旧セッションは startSession で止まる
      this.windows.set(reuse, { requestedId: programId, ncvPending });
      this.loadPage(reuse, programId, ncv);
      this.focus(reuse);
      return;
    }
    this.createWindow(programId, ncv);
  }

  /** NCV 連携が有効で、起動できる設定か */
  private ncvWanted(): boolean {
    const live = getConfigStore().get('live');
    return Boolean(live?.ncvEnabled && live.ncvPath?.trim());
  }

  /**
   * NCV を起動して番組に接続させる。一枠設定 (allowMultipleWindows OFF) のときは起動済みの NCV を使い回す。
   * 設定 live.ncvLaunchDelaySec 秒待ってから起動する (NNDD-RE の視聴接続を先に済ませるため)
   */
  private launchNcv(programId: string): void {
    const live = getConfigStore().get('live');
    const ncvPath = live?.ncvPath?.trim();
    if (!live || !ncvPath) return;
    const args = [`https://live.nicovideo.jp/watch/${programId}`];
    if (!live.allowMultipleWindows) args.push('/singleinstance');
    const delayMs = Math.max(0, Number(live.ncvLaunchDelaySec ?? 3) || 0) * 1000;
    const spawnNcv = (): void => {
      try {
        const child = spawn(ncvPath, args, { detached: true, stdio: 'ignore' });
        child.on('error', (e) => log.error('NCV launch failed:', e));
        child.unref();
      } catch (e) {
        log.error('NCV launch failed:', e);
      }
    };
    if (delayMs > 0) setTimeout(spawnNcv, delayMs);
    else spawnNcv();
  }

  /**
   * その番組を視聴しているか (視聴を始めようとしている間を含む。「接続し直す」の途中で録画が割り込まないように)。
   * ウィンドウが開いていても、放送前・終了後・切断後など接続していなければ false。
   * 同じアカウントで同じ番組を別の場所から視聴すると、先の視聴が TAKEOVER で切断されるため、
   * ダウンロード・録画の前に確認する
   */
  isWatching(programId: string): boolean {
    return (
      [...this.starting.values()].includes(programId) ||
      [...this.sessions.values()].some((s) => s.watchingProgramId === programId)
    );
  }

  private focus(win: BrowserWindow): void {
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
  }

  private loadPage(win: BrowserWindow, programId: string, ncv?: NcvLink): void {
    const query: Record<string, string> = ncv ? { programId, ncv } : { programId };
    if (is.dev && process.env['ELECTRON_RENDERER_URL']) {
      void win.loadURL(`${process.env['ELECTRON_RENDERER_URL']}/live-player.html?${new URLSearchParams(query)}`);
    } else {
      void win.loadFile(path.join(__dirname, '../renderer/live-player.html'), { query });
    }
  }

  private createWindow(programId: string, ncv: NcvLink | undefined): void {
    const bgColor = getConfigStore().get('ui').theme === 'light' ? '#f0f0f0' : '#000000';
    const workArea = screen.getPrimaryDisplay().workArea;
    const win = new BrowserWindow({
      width: Math.min(1440, workArea.width),
      height: Math.min(900, workArea.height),
      minWidth: 640,
      minHeight: 400,
      autoHideMenuBar: true,
      backgroundColor: bgColor,
      title: 'NNDD-RE Live',
      show: false,
      webPreferences: {
        preload: path.join(__dirname, '../preload/index.js'),
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        partition: `nndd-live-${Date.now()}-${this.seq++}`
      }
    });

    guardWindowNavigation(win);
    this.setupSession(win.webContents.session);

    forwardRendererConsole(win.webContents, log, 'renderer', 'warning');
    win.once('ready-to-show', () => win.show());
    this.windows.set(win, { requestedId: programId, ncvPending: ncv === 'pending' });
    // closed 後は webContents に触れないので、ID は先に控えておく
    const webContentsId = win.webContents.id;
    win.on('closed', () => {
      // レンダラー側の unmount は ×閉じ時に間に合わないことがあるため、Discord Presence はここでもクリアする
      void getDiscordRpcManager().clearActivity(webContentsId);
      this.windows.delete(win);
    });
    this.loadPage(win, programId, ncv);
  }

  /** 生放送プレイヤー (renderer) からの視聴開始要求 */
  async startSession(sender: WebContents, programId: string): Promise<LiveStartResult> {
    this.stopSession(sender.id);
    const ses = sender.session;
    const id = sender.id;
    const session: LiveSession = new LiveSession(
      programId,
      (ev: LiveEvent) => {
        // 別の番組に切り替わったあとに届いた、前の番組の分は送らない
        if (this.sessions.get(id) === session && !sender.isDestroyed()) sender.send(IpcChannel.LIVE_EVENT, ev);
      },
      (cookies) => {
        if (this.sessions.get(id) === session) this.streamCookies.set(ses, cookies);
      },
      {
        beforeConnect: (resolvedId) => {
          // 同じアカウントで視聴を始めると、録画・ダウンロード側の視聴セッションが切断される
          if (LiveDownloader.isActive(resolvedId)) {
            throw new Error('この番組は録画・ダウンロード中です。視聴すると録画が途中で止まるため、開けません。');
          }
        }
      }
    );
    this.sessions.set(id, session);
    // co/ch で開いた番組を接続し直すときは、前回分かった lv ID で判定する
    const opened = BrowserWindow.fromWebContents(sender);
    this.starting.set(id, ((opened && this.windows.get(opened)?.programId) ?? programId).toLowerCase());
    const onDestroyed = (): void => this.stopSession(id);
    sender.once('destroyed', onDestroyed);
    try {
      const result = await session.start().finally(() => {
        // 待っている間に別の番組へ切り替わっていたら、新しい方の分は消さない
        if (this.sessions.get(id) === session) this.starting.delete(id);
      });
      if (this.sessions.get(id) !== session) throw new Error('別の番組に切り替わりました');
      // co/ch で開いた場合も、解決後の lv ID で同一番組判定できるよう記録する
      const win = BrowserWindow.fromWebContents(sender);
      const entry = win ? this.windows.get(win) : undefined;
      if (entry) entry.programId = result.program.programId;
      if (!entry?.ncvPending) return result;
      // タイムシフトは視聴開始後でないと分からない。再度 LIVE_START されても起動は 1 回だけ
      const ncvLaunched = !result.isTimeshift || (getConfigStore().get('live')?.ncvTimeshift ?? true);
      if (ncvLaunched && !entry.ncvLaunched) {
        entry.ncvLaunched = true;
        this.launchNcv(result.program.programId);
      }
      return { ...result, ncvLaunched };
    } catch (e) {
      // 待っている間に別の番組へ切り替わっていたら、新しい方のセッションは止めない
      session.stop();
      if (this.sessions.get(id) === session) this.sessions.delete(id);
      throw e;
    }
  }

  stopSession(webContentsId: number): void {
    const s = this.sessions.get(webContentsId);
    if (!s) return;
    s.stop();
    this.sessions.delete(webContentsId);
    this.starting.delete(webContentsId);
  }

  /** このウィンドウで番組を視聴しているか */
  hasSession(webContentsId: number): boolean {
    return this.sessions.has(webContentsId);
  }

  fetchCommentsAround(webContentsId: number, vposMs: number): Promise<LiveCommentRange | null> {
    return this.sessions.get(webContentsId)?.fetchCommentsAround(vposMs) ?? Promise.resolve(null);
  }

  private requireSession(webContentsId: number): LiveSession {
    const session = this.sessions.get(webContentsId);
    if (!session) throw new Error('番組に接続していません。接続し直してください');
    return session;
  }

  changeQuality(webContentsId: number, quality: string): void {
    this.requireSession(webContentsId).changeQuality(quality);
  }

  setChasePlay(webContentsId: number, enabled: boolean): void {
    this.requireSession(webContentsId).setChasePlay(enabled);
  }

  answerEnquete(webContentsId: number, index: number): void {
    this.requireSession(webContentsId).answerEnquete(index);
  }

  postComment(webContentsId: number, req: LivePostCommentRequest): Promise<LivePostCommentResult> {
    const session = this.sessions.get(webContentsId);
    if (!session) return Promise.reject(new Error('視聴セッションがありません'));
    return session.postComment(req);
  }

  private setupSession(ses: Session): void {
    ses.webRequest.onBeforeSendHeaders({ urls: NICO_URL_PATTERNS }, (details, callback) => {
      const cookies = this.streamCookies.get(ses);
      if (!cookies || cookies.length === 0) {
        callback({ requestHeaders: details.requestHeaders });
        return;
      }
      const url = new URL(details.url);
      const header = cookies
        .filter((c) => cookieMatches(c, url))
        .map((c) => `${c.name}=${c.value}`)
        .join('; ');
      callback({
        requestHeaders: header ? { ...details.requestHeaders, Cookie: header } : details.requestHeaders
      });
    });
    // renderer (file:// / dev server) から CDN への取得を CORS で弾かれないようにする
    ses.webRequest.onHeadersReceived({ urls: NICO_URL_PATTERNS }, (details, callback) => {
      callback({
        responseHeaders: {
          ...details.responseHeaders,
          'access-control-allow-origin': ['*']
        }
      });
    });
  }
}
