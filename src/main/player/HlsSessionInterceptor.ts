import type { Session, WebContents } from 'electron';
import { NicoApi } from '@shared/constants';
import { NicoContext } from '../nicovideo/NicoContext';

const NICO_URL_PATTERNS = [
  'https://*.nicovideo.jp/*',
  `${NicoApi.NVAPI_BASE}/*`,
  'https://*.nimg.jp/*',
];

/**
 * webContents ごとの実効 hideWatchHistory 状態。
 * メインウィンドウ (プレビュー用に常にゲスト扱い) とプレイヤーは同じ defaultSession を使うことがあるため、
 * セッション単位で持つと後から開いた方の状態で上書きされる。
 * config生値ではなくPlayerManager.open()が計算した実効値 (forceAllowHistory加味後) を保持する。
 */
const hideHistoryByContents = new Map<number, boolean>();
/** リスナーを登録済みのセッション */
const interceptedSessions = new WeakSet<Session>();

export function setupHlsSessionInterceptor(wc: WebContents, hideHistory: boolean): void {
  const id = wc.id;
  hideHistoryByContents.set(id, hideHistory);
  wc.once('destroyed', () => hideHistoryByContents.delete(id));

  const ses = wc.session;
  if (interceptedSessions.has(ses)) return;
  interceptedSessions.add(ses);

  ses.webRequest.onBeforeSendHeaders({ urls: NICO_URL_PATTERNS }, (details, callback) => {
    void (async () => {
      try {
        // hideWatchHistory=ON時は access-rights もゲスト扱いで発行しているため、
        // ここでログイン中Cookieを付けると domand セッションと不整合になり m3u8 が
        // HTTP 400/403 になる。この Player ウィンドウは guest partition (Cookie分離)
        // で開かれているため、素の状態では Cookie は無い。
        // ただし access-rights が発行した domand_bid だけは CDN 視聴に必須なので
        // (registerIpc.ts の injectDomandBidCookie で session.cookies.set 済み)、明示的に
        // ヘッダーへ付与する。hls.js の XHR/fetch は withCredentials を設定していないため、
        // Electron の自動Cookie送信(ブラウザのCORSクレデンシャルポリシー)に任せると送られない。
        const headers = { ...details.requestHeaders };
        // 要求元が分からないものは、履歴を残さない側 (ゲスト扱い) に倒す
        const hide = hideHistoryByContents.get(details.webContentsId ?? -1) ?? true;
        if (!hide) {
          const cookie = await NicoContext.get().cookieStore.cookieHeader(details.url);
          if (cookie) headers['Cookie'] = cookie;
        } else {
          const sesCookies = await ses.cookies.get({ url: details.url });
          if (sesCookies.length > 0) {
            headers['Cookie'] = sesCookies.map((c) => `${c.name}=${c.value}`).join('; ');
          }
        }
        callback({ requestHeaders: headers });
      } catch {
        callback({ requestHeaders: details.requestHeaders });
      }
    })();
  });

  ses.webRequest.onHeadersReceived({ urls: NICO_URL_PATTERNS }, (details, callback) => {
    callback({
      responseHeaders: {
        ...details.responseHeaders,
        'access-control-allow-origin': ['*'],
        'access-control-allow-credentials': ['true'],
      },
    });
  });
}

/** このウィンドウの通信をゲスト扱い (Cookie を付けない) にしているか */
export function isHideHistory(wc: WebContents): boolean {
  return hideHistoryByContents.get(wc.id) ?? true;
}

/**
 * 再生する動画の視聴情報に合わせて、Cookie の扱いを切り替える (ウィンドウは開き直さない)。
 * 「履歴を残して再生」した動画の次に、ゲストで取得した動画を開いたときは、ゲスト扱いに戻す。
 * setupHlsSessionInterceptorで既にリスナー登録済みのウィンドウに対してのみ効果がある。
 */
export function updateHideHistory(wc: WebContents, hideHistory: boolean): void {
  if (hideHistoryByContents.has(wc.id)) hideHistoryByContents.set(wc.id, hideHistory);
}
