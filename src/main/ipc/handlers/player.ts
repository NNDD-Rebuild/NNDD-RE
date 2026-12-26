import { ipcMain, BrowserWindow, WebContentsView, screen, type WebContents } from 'electron';
import { IpcChannel } from '@shared/types';
import type { DiscordActivityInfo } from '@shared/types';
import { watchUrl } from '@shared/utils/nicoUrl';
import { NICONICO_PARTITION, prepareEmbedLogin } from '../../util/ExternalLinkOpener';
import { PlayerManager } from '../../player/PlayerManager';
import { getDiscordRpcManager } from '../../discord/DiscordRpcManager';
import { createLogger } from '../../util/Logger';

const log = createLogger('IPC');

/** 縦幅調整で前回確定した中身サイズ (ウィンドウID別)。丸め誤差を次回に持ち越さないための基準 */
const adjustTargets = new Map<number, [number, number]>();
/** setBounds が指定矩形に対してずれて確定する量 (幅, 高さ)。次回は最初の 1 回で打ち消す */
const adjustCorrection = new Map<number, [number, number]>();
const adjustWatched = new Set<number>();

/**
 * プレイヤー窓まわり: Discord Rich Presence (DISCORD_RPC_*)・
 * niconico モードの WebContentsView (PLAYER_NICONICO_*)・窓の高さ調整 (PLAYER_WINDOW_*)。
 */
export function registerPlayerHandlers(): void {
  ipcMain.on(IpcChannel.PLAYER_READY, (e) => {
    const win = BrowserWindow.fromWebContents(e.sender);
    if (win) PlayerManager.get().markReady(win);
  });

  // --- Discord Rich Presence ---
  ipcMain.handle(IpcChannel.DISCORD_RPC_STATUS, () => {
    return getDiscordRpcManager().status();
  });
  ipcMain.on(IpcChannel.DISCORD_RPC_SET_ACTIVITY, (e, info: DiscordActivityInfo) => {
    void getDiscordRpcManager().setActivity(info, e.sender.id);
  });
  ipcMain.on(IpcChannel.DISCORD_RPC_CLEAR_ACTIVITY, (e) => {
    void getDiscordRpcManager().clearActivity(e.sender.id);
  });

  // niconicoモード: WebContentsView管理 (windowごとに1つ)
  interface NicoBounds { x: number; y: number; width: number; height: number }
  interface NiconicoEntry { view: WebContentsView; wc: WebContents; bounds: NicoBounds | null }
  const niconicoViews = new Map<number, NiconicoEntry>();

  // ビューはラッパー div の矩形にそのまま合わせ (はみ出させない)、ニコニコ側のレイアウトを CSS で
  // 「ヘッダーとサイドバーを除いた 1 カラム (プレイヤー + 操作列 + タグ/説明など)」に固定し、
  // ズームだけで幅に合わせる。ページは表示幅 EMBED_VIEWPORT_WIDTH (CSS px) で描画されるため、レイアウトが
  // ウィンドウサイズに左右されず、測定やずらし量の計算が要らない。
  // (以前は測定値でズームとビュー位置を決めていたが、ウィンドウの最大化/復元で値がぶれて見切れていた)
  // クラス名は panda-css のハッシュ付きなので前方一致で拾う。プレイヤー幅は 728px 固定 + 余白
  const EMBED_VIEWPORT_WIDTH = 735;
  // ページが縦に確保すべき最低の高さ (プレイヤー 461px + 余白)。これより低いと映像が縮められずに見切れるため、
  // 横長のビュー (最大化時など) では幅ではなく高さで倍率を決め、余った横はページ側の余白にする
  const EMBED_MIN_VIEWPORT_HEIGHT = 480;
  const EMBED_CSS = `
    /* main 以外 (共通ヘッダー・サイトヘッダー・お知らせ帯・フッターなど) は出さない */
    div[class*="min-w_[min-content]"] > :not(main) { display: none !important; }
    html, body { overflow-x: hidden !important; }
    /* 縦スクロールバー (約15px) が表示幅を削ってプレイヤーの右端が切れるため隠す (スクロール自体はできる) */
    ::-webkit-scrollbar { display: none !important; }
    div[class*="min-w_[min-content]"] { min-width: 0 !important; }
    div[class*="w_fit-content"] { padding: 0 !important; }
    section[class*="grid-template-areas"] {
      grid-template-columns: var(--watch-player-width) !important;
      grid-template-areas: "player" "bottom" !important;
      column-gap: 0 !important; padding-top: 0 !important;
    }
    div[class*="grid-area_[sidebar]"] { display: none !important; }
  `;
  const applyEmbedZoom = (entry: NiconicoEntry): void => {
    if (!entry.bounds || entry.bounds.width <= 0 || entry.wc.isDestroyed()) return;
    entry.wc.setZoomFactor(
      Math.min(entry.bounds.width / EMBED_VIEWPORT_WIDTH, entry.bounds.height / EMBED_MIN_VIEWPORT_HEIGHT)
    );
    // 調査用 (原因確認後に削除): 実際に効いたズームと、ページから見た表示領域・プレイヤー位置
    const wc = entry.wc;
    setTimeout(() => {
      if (wc.isDestroyed()) return;
      void wc.executeJavaScript(`(() => { const p = document.querySelector('[class*="PlayerPresenter"]')?.getBoundingClientRect(); return [innerWidth, innerHeight, devicePixelRatio, p && [Math.round(p.left), Math.round(p.top), Math.round(p.width)]]; })()`)
        .then((r) => log.info('[nico-embed] page', 'zoom', wc.getZoomFactor(), 'inner/dpr/player', r, 'viewBounds', entry.view.getBounds()))
        .catch(() => undefined);
    }, 400);
  };

  ipcMain.on(IpcChannel.PLAYER_NICONICO_INIT, (e, { videoId }: { videoId: string }) => {
    const win = BrowserWindow.fromWebContents(e.sender);
    if (!win) return;
    const existing = niconicoViews.get(win.id);
    if (existing) {
      try { win.contentView.removeChildView(existing.view); } catch { /* 既に外れている場合は何もしない */ }
      existing.wc.close();
    }
    const view = new WebContentsView({
      webPreferences: { partition: NICONICO_PARTITION, contextIsolation: true }
    });
    // ビューを破棄すると view.webContents は undefined になるため、破棄後に動く処理のために先に取っておく
    const wc = view.webContents;
    const entry: NiconicoEntry = { view, wc, bounds: null };
    win.contentView.addChildView(view);

    // 文書が読み込まれるたびにレイアウト固定の CSS とズームを適用する
    wc.on('dom-ready', () => {
      applyEmbedZoom(entry);
      void wc.insertCSS(EMBED_CSS);
    });
    // ログイン状態の用意 (Cookie の書き込み) が終わってから読み込む。先に読み込むと未ログインの画面になることがある
    void prepareEmbedLogin().then(() => {
      if (!wc.isDestroyed()) void wc.loadURL(watchUrl(videoId)).catch(() => undefined);
    });
    niconicoViews.set(win.id, entry);

    // niconicoプレイヤー内の requestFullscreen() を拾ってviewをリサイズ
    wc.on('enter-html-full-screen', () => {
      log.info('[nico-embed] enter-html-full-screen', win.getContentSize());
      const [w, h] = win.getContentSize();
      view.setBounds({ x: 0, y: 0, width: w, height: h });
      if (!e.sender.isDestroyed()) e.sender.send(IpcChannel.PLAYER_NICONICO_FULLSCREEN, true);
    });
    wc.on('leave-html-full-screen', () => {
      log.info('[nico-embed] leave-html-full-screen', entry.bounds);
      // 元のboundsに戻す
      if (entry.bounds) view.setBounds(entry.bounds);
      if (!e.sender.isDestroyed()) e.sender.send(IpcChannel.PLAYER_NICONICO_FULLSCREEN, false);
    });

    // ウィンドウ自体の全画面解除はニコニコ側の通知より遅れるため、解除後にも再送を促す
    // (レンダラーはこの通知でビューの範囲を測り直して送る)
    const onLeaveWindowFullScreen = (): void => {
      if (!e.sender.isDestroyed()) e.sender.send(IpcChannel.PLAYER_NICONICO_FULLSCREEN, false);
    };
    win.on('leave-full-screen', onLeaveWindowFullScreen);

    // 最大化/元に戻す直後、描画が旧倍率のまま残る不具合 (実アプリのみ。素の Electron では再現せず) への対策。
    // ビューを一度外して付け直し (ページは作り直さないので再生は途切れない)、ズームも振り直して描画を作り直させる
    let reattachTimer: NodeJS.Timeout | null = null;
    const reattachView = (): void => {
      if (reattachTimer) clearTimeout(reattachTimer);
      reattachTimer = setTimeout(() => {
        reattachTimer = null;
        if (win.isDestroyed() || wc.isDestroyed() || !entry.bounds) return;
        log.info('[nico-embed] reattach after maximize/restore', entry.bounds);
        try { win.contentView.removeChildView(view); } catch { /* 外れていても続行 */ }
        win.contentView.addChildView(view);
        view.setBounds(entry.bounds);
        applyEmbedZoom(entry);
      }, 400);
    };
    win.on('maximize', reattachView);
    win.on('unmaximize', reattachView);

    // 動画の切り替えなどでビューだけ作り直すときも、このビュー用のリスナーをウィンドウに残さない
    const removeListeners = (): void => {
      win.off('leave-full-screen', onLeaveWindowFullScreen);
      win.off('maximize', reattachView);
      win.off('unmaximize', reattachView);
      win.off('closed', onWindowClosed);
      if (reattachTimer) clearTimeout(reattachTimer);
    };
    // ウィンドウ × 閉じ時に WebContentsView を確実に破棄 (音が残るのを防ぐ)
    const onWindowClosed = (): void => {
      removeListeners();
      try { wc.close(); } catch { /* 破棄済みなら何もしない */ }
      niconicoViews.delete(win.id);
    };
    win.once('closed', onWindowClosed);
    wc.once('destroyed', removeListeners);
  });

  ipcMain.handle(IpcChannel.PLAYER_WINDOW_KEEP_ACTIVE, (e, enabled: boolean) => {
    e.sender.setBackgroundThrottling(!enabled);
  });

  ipcMain.handle(IpcChannel.PLAYER_WINDOW_ADJUST_HEIGHT, (e, deltaPx: number) => {
    const win = BrowserWindow.fromWebContents(e.sender);
    const delta = Math.round(Number(deltaPx) || 0);
    if (!win || delta === 0 || win.isFullScreen() || win.isMaximized()) return 0;
    // 拡大率が 100% でない Windows (例: 102%) では、setBounds が指定した矩形に対して幅・高さとも
    // 数 px ずれて確定し、往復で積み上がってウィンドウが伸びる。
    // 前回狙った大きさ (手動リサイズで外れていなければ) を基準にし、変更後の中身サイズを測って、
    // 「現在の bounds」ではなく「前回要求した矩形」からずれ分を引いて要求し直す
    const measured = win.getContentSize();
    const last = adjustTargets.get(win.id);
    const [w, h] = last && Math.abs(last[0] - measured[0]) <= 3 && Math.abs(last[1] - measured[1]) <= 3 ? last : measured;
    const targetH = Math.max(1, h + delta);
    const b = win.getBounds();
    const base = { width: b.width + (w - measured[0]), height: Math.max(1, b.height + (targetH - measured[1])) };
    // 伸ばした結果ウィンドウ下端が画面外に出る場合は上へずらす (setBounds と同時に行い、窓の操作を 1 回にまとめる)
    let y = b.y;
    if (delta > 0) {
      const area = screen.getDisplayMatching(b).workArea;
      const overflow = b.y + base.height - (area.y + area.height);
      if (overflow > 0) {
        y = Math.max(area.y, b.y - overflow);
      }
    }
    // 窓の操作は 1 回で済ませたい (何度も動かすと窓が揺れて見える) ので、前回学習したずれを最初から引いて要求する
    const corr = adjustCorrection.get(win.id) ?? [0, 0];
    const req = { x: b.x, y, width: Math.max(1, base.width + corr[0]), height: Math.max(1, base.height + corr[1]) };
    let lastErr = '';
    for (let i = 0; i < 3; i++) {
      win.setBounds(req);
      const [cw, ch] = win.getContentSize();
      const dw = cw - w;
      const dh = ch - targetH;
      // ±1px は許容 (積み上がらないよう次回の基準は狙った大きさ)。補正しても動かない (最小サイズ等) 場合も終わり
      if ((Math.abs(dw) <= 1 && Math.abs(dh) <= 1) || `${dw},${dh}` === lastErr) break;
      lastErr = `${dw},${dh}`;
      req.width = Math.max(1, req.width - dw);
      req.height = Math.max(1, req.height - dh);
    }
    adjustCorrection.set(win.id, [req.width - base.width, req.height - base.height]);
    if (!adjustWatched.has(win.id)) {
      adjustWatched.add(win.id);
      win.once('closed', () => {
        adjustTargets.delete(win.id);
        adjustCorrection.delete(win.id);
        adjustWatched.delete(win.id);
      });
    }
    adjustTargets.set(win.id, [w, targetH]);
    // 最小サイズ等で OS/Electron に補正されることがあるため、実際の変化量を返す
    // (呼び出し側はこの値で元に戻す)
    const actualHeight = win.getContentSize()[1];
    return actualHeight - measured[1];
  });

  ipcMain.on(IpcChannel.PLAYER_NICONICO_RESIZE, (e, bounds: NicoBounds) => {
    const win = BrowserWindow.fromWebContents(e.sender);
    if (!win) return;
    const entry = niconicoViews.get(win.id);
    if (entry && bounds.width > 0 && bounds.height > 0) {
      entry.bounds = { x: Math.round(bounds.x), y: Math.round(bounds.y), width: Math.round(bounds.width), height: Math.round(bounds.height) };
      log.info('[nico-embed] resize', entry.bounds, 'content', win.getContentSize(), win.isMaximized() ? 'maximized' : 'normal');
      entry.view.setBounds(entry.bounds);
      applyEmbedZoom(entry);
    }
  });

  ipcMain.on(IpcChannel.PLAYER_NICONICO_DESTROY, (e) => {
    const win = BrowserWindow.fromWebContents(e.sender);
    if (!win) return;
    const entry = niconicoViews.get(win.id);
    if (entry) {
      try { win.contentView.removeChildView(entry.view); } catch { /* 既に外れている場合は何もしない */ }
      entry.wc.close();
      niconicoViews.delete(win.id);
    }
  });
}
