import { NicoApi, NicoEndpoint } from '@shared/constants';
import { NicoContext } from './NicoContext';
import { AuthManager, type LoginState } from './auth/AuthManager';
import { toUserFriendlyErrorMessage } from '@shared/utils/errorMessage';
import { createLogger } from '../util/Logger';

const log = createLogger('ConnectionDiag');

/** 動画ごとの API の確認に使う動画 (削除される見込みの無いもの) */
const DIAG_VIDEO_ID = 'sm9';

export interface DiagResult {
  name: string;
  url: string;
  ok: boolean;
  status?: number;
  message?: string;
  durationMs: number;
}

/**
 * ニコニコ動画各サーバーへの疎通確認。
 *
 * 元: src/org/mineap/nndd/util/NicoServerStatusCheck.as
 */
export class ConnectionDiag {
  static async runAll(): Promise<{
    loginState: LoginState;
    results: DiagResult[];
  }> {
    const targets: {
      name: string;
      url: string;
      method?: 'HEAD' | 'GET' | 'POST' | 'OPTIONS';
      body?: string;
      /** Cookie を送らない (視聴履歴に残さないため) */
      noCookie?: boolean;
    }[] = [
      { name: 'トップページ', url: NicoApi.TOP },
      { name: 'ログインページ', url: NicoApi.LOGIN },
      {
        name: '検索API (snapshot)',
        url: NicoEndpoint.searchSnapshot('q=test&targets=title&_offset=0&_limit=1&_context=nndd-diag')
      },
      {
        // nvComment は HEAD/GET 単体には 4xx/405 を返すため、
        // 実運用と同じ POST + 空 JSON で叩く (認証/threadKey 不要で接続性のみ判定する)。
        name: 'コメントサーバー',
        url: NicoEndpoint.commentThreads(NicoApi.NVCOMMENT_BASE),
        method: 'POST',
        body: '{}'
      },
      {
        name: 'マイリストAPI',
        url: NicoEndpoint.myMylists()
      },
      // ここから下は、本家の「接続診断」にあった確認先
      { name: 'ランキング', url: NicoApi.RANKING_PAGE },
      { name: 'タグ検索ページ', url: `${NicoApi.TAG_PAGE}test` },
      { name: 'キーワード検索ページ', url: `${NicoApi.SEARCH_PAGE}test` },
      { name: '動画情報API', url: NicoEndpoint.watchApi('v3_guest', DIAG_VIDEO_ID, `nndddiag00_${Date.now()}`), method: 'GET', noCookie: true },
      { name: '動画情報API (旧)', url: `${NicoApi.EXT_BASE}/api/getthumbinfo/${DIAG_VIDEO_ID}`, method: 'GET' },
      { name: '動画サーバー (配信)', url: NicoApi.DOMAND_DELIVERY_BASE },
      { name: '動画サーバー (ファイル)', url: NicoApi.DOMAND_ASSET_BASE },
      { name: 'サムネイル画像', url: NicoApi.THUMBNAIL_BASE }
    ];

    // 応答しないサーバーがあると順番待ちが長くなるため、同時に確認する
    const [loginState, ...results] = await Promise.all([
      AuthManager.checkLoginState(),
      ...targets.map((t) => this.probe(t.name, t.url, t.method, t.body, t.noCookie))
    ]);
    return { loginState, results };
  }

  private static async probe(
    name: string,
    url: string,
    method: 'HEAD' | 'GET' | 'POST' | 'OPTIONS' = 'HEAD',
    body?: string,
    noCookie = false
  ): Promise<DiagResult> {
    const start = Date.now();
    try {
      const ctx = NicoContext.get();
      const res = await ctx.http.fetch(url, {
        method,
        body,
        headers: body
          ? { 'Content-Type': 'application/json' }
          : undefined,
        timeoutMs: 8000,
        noCookie,
        noCookieReceive: true
      });
      // 5xx (= サーバー側障害) のみ NG。
      // 4xx (= 入力不正/未認証) はサーバーが応答できている = 接続性は OK と判定する。
      return {
        name,
        url,
        ok: res.status < 500,
        status: res.status,
        durationMs: Date.now() - start
      };
    } catch (e) {
      log.warn(`connection check failed: ${name}`, e);
      return {
        name,
        url,
        ok: false,
        message: toUserFriendlyErrorMessage(e),
        durationMs: Date.now() - start
      };
    }
  }
}
