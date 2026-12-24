import type {
  WatchPageInfo,
  CommentThreadInfo,
  DomandStreamCandidate,
  WatchAccessRestriction
} from '@shared/types';
import { NicoApi } from '@shared/constants';
import { createLogger } from '../../util/Logger';
import type {
  NicoWatchV4Root,
  NicoWatchV4Data,
  NicoWatchV4PageData,
  NicoWatchVideoNode,
  NicoWatchOwnerNode,
  NicoWatchChannelNode,
  NicoWatchSeriesNode,
  NicoWatchMediaNode,
  NicoWatchCommentNode,
  NicoWatchTagNode,
  NicoWatchClientNode,
  NicoWatchThumbnailNode,
  NicoWatchCountNode,
  NicoWatchDomandStreamNode
} from '../apiTypes';

const log = createLogger('WatchPageParser');

/**
 * 新仕様のニコニコ動画ウォッチページから埋め込みJSONを抽出する。
 *
 * 現代のニコニコ動画ページ (2023年以降) は、
 *  <meta name="server-response" content='{...}'>
 *  または
 *  <div id="js-initial-watch-data" data-api-data="{...}">
 * のいずれかに、ウォッチ用JSONを埋め込んでいる。
 *
 * Niconicome の WatchPageInfomationHandler.cs と同等の処理を行う。
 */
export class WatchPageParser {
  /**
   * HTML文字列を受け取り、watch JSONをパースして返す。
   * @throws JSONが見つからない場合
   */
  static parse(html: string, videoId: string): WatchPageInfo {
    const json = this.extractEmbeddedJson(html);
    if (!json) {
      throw new Error('watch JSON not found in page');
    }
    const v4 = (json as NicoWatchV4Root).data?.response?.['$watchV4']?.data;
    if (v4) return this.parseV4Data(v4, videoId);
    const root =
      (json as Record<string, unknown>)['data'] ??
      (json as Record<string, unknown>)['response'] ??
      json;
    return this.parseRoot(root as NicoWatchV4Data, videoId, null);
  }

  /** v4 の視聴データ (POST /v4/watch/{id} の data、または HTML の $watchV4.data) をパースする */
  static parseV4Data(v4: NicoWatchV4PageData, videoId: string): WatchPageInfo {
    // ゲスト取得の accessRightKey は watchTrackId に紐づくため、DMS セッションで同じ値を使う
    const trackId = v4.client?.watchTrackId;
    return this.parseRoot(this.fromWatchV4(v4), videoId, typeof trackId === 'string' ? trackId : null);
  }

  /** $watchV4 のデータを v3 API と同じ形に直す */
  private static fromWatchV4(v4: NicoWatchV4PageData): NicoWatchV4Data {
    const video = v4.video;
    return {
      video: video && {
        ...video,
        isDeleted: video.permission?.isDeleted,
        thumbnail: {
          url: video.thumbnail?.normal,
          middleUrl: video.thumbnail?.middle,
          largeUrl: video.thumbnail?.large
        }
      },
      media: v4.media?.contents
        ? { domand: { accessRightKey: v4.media.accessRightKey, ...v4.media.contents } }
        : {},
      comment: v4.comment && {
        ...v4.comment,
        threads: v4.comment.threads?.map((t) => ({ ...t, isDefaultPostTarget: t.isPostTarget }))
      },
      tag: v4.tags,
      client: v4.client,
      payment: v4.payment && {
        video: {
          isPremium: v4.payment.premium?.isEnabled,
          isAdmission: v4.payment.admission?.isEnabled,
          isPpv: v4.payment.ppv?.isEnabled,
          billingType: v4.payment.billingType,
          watchableUserType: v4.payment.watchableUserType
        }
      },
      viewer: v4.viewer,
      okReason: v4.okReason
    };
  }

  /**
   * /api/watch/v3 の JSON API レスポンスの data オブジェクトを受け取ってパース。
   * HTML の埋め込み JSON と同じ構造なので parse() と同じ処理を流用する。
   * actionTrackId: watch API 取得時に使ったもの。domandAccessRightKey (JWT) の
   * payload.uid にゲスト取得時はこの値が埋め込まれるため、後続の DMS リクエストで
   * 再利用できるよう WatchPageInfo に含めて返す。
   */
  static parseApiData(data: unknown, videoId: string, actionTrackId: string | null = null): WatchPageInfo {
    const root =
      (data as Record<string, unknown>)['data'] ??
      (data as Record<string, unknown>)['response'] ??
      data;
    return this.parseRoot(root as NicoWatchV4Data, videoId, actionTrackId);
  }

  private static parseRoot(
    data: NicoWatchV4Data,
    videoId: string,
    actionTrackId: string | null
  ): WatchPageInfo {
    const videoNode: NicoWatchVideoNode = data.video ?? {};
    const ownerNode: NicoWatchOwnerNode | null = data.owner ?? null;
    const channelNode: NicoWatchChannelNode | null = data.channel ?? null;
    const seriesNode: NicoWatchSeriesNode | null = data.series ?? null;
    const mediaNode: NicoWatchMediaNode = data.media ?? {};
    const commentNode: NicoWatchCommentNode = data.comment ?? {};
    const tagNode: NicoWatchTagNode = data.tag ?? {};
    const clientNode: NicoWatchClientNode = data.client ?? {};

    const thumbnailNode: NicoWatchThumbnailNode = videoNode.thumbnail ?? {};
    const countNode: NicoWatchCountNode = videoNode.count ?? {};

    const isDMS = this.detectIsDMS(mediaNode);
    const domandInfo = this.parseDomand(mediaNode);

    const commentThreads = this.parseCommentThreads(commentNode);
    const threadKey = this.findThreadKey(commentNode);
    const userKey = this.findUserKey(commentNode);
    const nvCommentParams = this.findNvCommentParams(commentNode);

    const tags = (tagNode.items ?? [])
      .map((t) => String(t.name ?? ''))
      .filter(Boolean);

    const videoNodeDownloadable =
      !Boolean(videoNode.isDeleted) && domandInfo.accessRightKey !== null;

    return {
      videoId: String(videoNode.id ?? videoId),
      title: String(videoNode.title ?? ''),
      description: String(videoNode.description ?? ''),
      duration: Number(videoNode.duration ?? 0),
      tags,
      thumbnail: {
        url: String(thumbnailNode.url ?? ''),
        largeUrl: String(
          thumbnailNode.largeUrl ?? thumbnailNode.middleUrl ?? ''
        ),
        remoteUrl: String(thumbnailNode.url ?? '')
      },
      count: {
        view: Number(countNode.view ?? 0),
        comment: Number(countNode.comment ?? 0),
        mylist: Number(countNode.mylist ?? 0),
        like: Number(countNode.like ?? 0)
      },
      registeredAt: String(videoNode.registeredAt ?? ''),
      owner: ownerNode
        ? {
            id: Number(ownerNode.id ?? 0),
            nickname: String(ownerNode.nickname ?? ''),
            iconUrl: String(ownerNode.iconUrl ?? '')
          }
        : null,
      channel: channelNode
        ? {
            id: String(channelNode.id ?? ''),
            name: String(channelNode.name ?? ''),
            isOfficialAnime: Boolean(channelNode.isOfficialAnime)
          }
        : null,
      isDMS,
      isDownloadable: videoNodeDownloadable,
      isEncrypted: this.detectIsEncrypted(mediaNode),
      isEconomy: false,
      viewerIsPremium: typeof data.viewer?.isPremium === 'boolean' ? data.viewer.isPremium : undefined,
      viewerId: data.viewer?.id != null ? String(data.viewer.id) : this.uidFromThreadKey(threadKey),
      accessRestriction: this.detectAccessRestriction(data, videoNodeDownloadable),
      commentThreads,
      userKey,
      threadKey,
      contentUrl: null,
      sessionId: null,
      commentServerUrl: this.findCommentServerUrl(commentNode, clientNode),
      domandAccessRightKey: domandInfo.accessRightKey,
      domandVideos: domandInfo.videos,
      domandAudios: domandInfo.audios,
      nvCommentParams,
      series: seriesNode && seriesNode.id
        ? { id: String(seriesNode.id), title: String(seriesNode.title ?? '') }
        : null,
      actionTrackId,
      guestFetched: false
    };
  }

  /** threadKey (JWT) のペイロードにある uid。viewer.id が取れないときの代替 */
  private static uidFromThreadKey(threadKey: string | null | undefined): string | undefined {
    try {
      const payload = threadKey?.split('.')[1];
      if (!payload) return undefined;
      const uid = (JSON.parse(Buffer.from(payload, 'base64url').toString('utf-8')) as { uid?: unknown }).uid;
      return uid != null && String(uid) !== '' ? String(uid) : undefined;
    } catch {
      return undefined;
    }
  }

  /**
   * 再生用の情報 (media) が無いとき、payment / viewer から視聴できない理由を推定する。
   * 実機 (一般会員・プレミアム会員の両方) で確認した区分:
   *  - プレミアム限定動画: payment.video.isPremium=true、プレミアム会員なら media あり
   *  - チャンネル会員専用: payment.video.isAdmission=true (プレミアム会員でも media なし)
   *  - 無料 (お試し含む): billingType=free で制限なし
   * payment.video.isPpv はプレミアム限定動画でも true になるため判定に使わない。
   */
  private static detectAccessRestriction(
    data: NicoWatchV4Data,
    downloadable: boolean
  ): WatchAccessRestriction | null {
    if (downloadable || data.video?.isDeleted) return null;
    const payment = data.payment?.video;
    if (payment?.isAdmission === true) return 'channel_member';
    if (payment?.isPremium === true && data.viewer?.isPremium !== true) return 'premium_only';
    if (data.okReason === 'PAYMENT_PREVIEW_SUPPORTED') return 'payment_required';
    return null;
  }

  /**
   * HTMLからシリーズ情報だけを抽出する。
   * v3 APIが series:null を返した場合のフォールバック用。
   * まず埋め込みJSONを試み、次にHTMLの生テキストから正規表現で抽出する。
   * @returns `{ id: string; title: string }` または `null`
   */
  static parseSeriesFromHtml(html: string): { id: string; title: string } | null {
    // 1) 埋め込みJSON経由
    const json = this.extractEmbeddedJson(html);
    if (json) {
      // HTML埋め込みJSONは { data: { series: ... } } か { response: { series: ... } } の形式
      const root =
        (json as Record<string, unknown>)['data'] ??
        (json as Record<string, unknown>)['response'] ??
        json;
      const seriesNode = (root as NicoWatchV4Data).series ?? null;
      if (seriesNode && typeof seriesNode === 'object') {
        const s: NicoWatchSeriesNode = seriesNode;
        if (s.id) {
          return { id: String(s.id), title: String(s.title ?? '') };
        }
      }
    }

    // 2) meta content はエンティティエンコード済みのため、デコード後に正規表現を実行
    const decodedHtml = this.htmlDecode(html);
    const seriesJsonMatch = decodedHtml.match(/"series"\s*:\s*\{\s*"id"\s*:\s*(\d+)\s*,\s*"title"\s*:\s*"((?:[^"\\]|\\.)*)"/);
    if (seriesJsonMatch) {
      log.debug('parseSeriesFromHtml: series found via decoded JSON regex');
      let seriesTitle = seriesJsonMatch[2];
      try { seriesTitle = JSON.parse('"' + seriesTitle + '"'); } catch { /* keep raw */ }
      return { id: seriesJsonMatch[1], title: seriesTitle };
    }

    // 3) HTML内の href="/series/数字" パターンからIDだけ取得 (タイトルは別途取得が必要)
    const seriesHrefMatch = html.match(/href=["'](?:https?:\/\/www\.nicovideo\.jp)?\/(?:user\/\d+\/)?series\/(\d+)["']/);
    if (seriesHrefMatch) {
      log.debug('parseSeriesFromHtml: series id found via href regex, id=%s (title unknown)', seriesHrefMatch[1]);
      // タイトル不明のまま ID のみ返す (呼び出し元が別途タイトルを補完する)
      return { id: seriesHrefMatch[1], title: '' };
    }

    return null;
  }

  /**
   * 新ウォッチページ ($watchV4) から lazy API 用のキーを取り出す。
   * シリーズ情報は HTML/v3 API には含まれず、POST /v4/watch/lazy/{id} で取得する。
   */
  static parseLazyKey(html: string): { keyToken: string; watchTrackId: string } | null {
    const json = this.extractEmbeddedJson(html) as NicoWatchV4Root | null;
    return this.lazyKeyOf(json?.data?.response?.['$watchV4']?.data);
  }

  static lazyKeyOf(
    data: NicoWatchV4PageData | null | undefined
  ): { keyToken: string; watchTrackId: string } | null {
    const keyToken = data?.lazy?.authKey;
    const watchTrackId = data?.client?.watchTrackId;
    if (typeof keyToken === 'string' && typeof watchTrackId === 'string') {
      return { keyToken, watchTrackId };
    }
    return null;
  }

  /**
   * HTMLからシリーズIDだけを抽出する (href パターン)。
   * タイトルは含まない。WatchInfoHandler が別途 nvapi で補完する用途。
   */
  static parseSeriesIdFromHtmlHref(html: string): string | null {
    const m = html.match(/href=["'](?:https?:\/\/www\.nicovideo\.jp)?\/(?:user\/\d+\/)?series\/(\d+)["']/);
    return m ? m[1] : null;
  }

  /**
   * 旧 (meta server-response) と新 (data-api-data) の両方を試みる。
   * meta タグの属性順序 (name/content どちらが先でも) に対応。
   */
  private static extractEmbeddedJson(html: string): unknown | null {
    // meta name="server-response" content='...'
    // 属性順序不問: name が先でも content が先でも対応
    const metaBlockMatch = html.match(/<meta\b[^>]*\bname=["']server-response["'][^>]*>/i);
    if (metaBlockMatch) {
      const metaTag = metaBlockMatch[0];
      const contentMatch = metaTag.match(/\bcontent=(["'])([\s\S]*?)\1/i);
      if (contentMatch) {
        try {
          const decoded = this.htmlDecode(contentMatch[2]);
          return JSON.parse(decoded);
        } catch (e) {
          log.warn('meta server-response parse failed:', e);
        }
      }
    }

    // div id="js-initial-watch-data" data-api-data='...'
    const divMatch = html.match(
      /data-api-data=(["'])([\s\S]*?)\1/i
    );
    if (divMatch) {
      try {
        const decoded = this.htmlDecode(divMatch[2]);
        return JSON.parse(decoded);
      } catch (e) {
        log.warn('data-api-data parse failed:', e);
      }
    }

    return null;
  }

  private static htmlDecode(s: string): string {
    return s
      .replace(/&quot;/g, '"')
      .replace(/&#39;/g, "'")
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&amp;/g, '&');
  }

  /**
   * DMSドメイン (新システム) で配信されているかを判定。
   * media.domand が存在する場合は DMS、media.delivery のみは旧方式 (DMC)。
   */
  private static detectIsDMS(media: NicoWatchMediaNode): boolean {
    if (media.domand) return true;
    // 新仕様の watch JSON で session 系プロパティがないものは DMS の場合あり
    const delivery = media.delivery ?? null;
    if (!delivery) return true;
    return false;
  }

  private static detectIsEncrypted(media: NicoWatchMediaNode): boolean {
    const delivery = media.delivery ?? null;
    if (!delivery) return false;
    return Boolean(delivery.encryption);
  }

  private static parseCommentThreads(
    comment: NicoWatchCommentNode
  ): CommentThreadInfo[] {
    // V2 構造: comment.threads (配列)
    const threadsArr = comment.threads ?? [];
    return threadsArr.map((t) => ({
      id: String(t.id ?? ''),
      fork: this.normalizeFork(t.fork),
      isActive: Boolean(t.isActive),
      isDefaultPostTarget: Boolean(t.isDefaultPostTarget),
      isEasyCommentPostTarget: Boolean(t.isEasyCommentPostTarget),
      isLeafRequired: Boolean(t.isLeafRequired),
      isOwnerThread: Boolean(t.isOwnerThread),
      isThreadkeyRequired: Boolean(t.isThreadkeyRequired),
      threadkey: t.threadkey ? String(t.threadkey) : null,
      is184Forced: Boolean(t.is184Forced),
      label: String(t.label ?? '')
    }));
  }

  /** API の fork (0 / 1 / 2) を、コメント取得 API と同じ名前 (main / owner / easy) に揃える */
  private static normalizeFork(fork: unknown): string {
    const s = String(fork ?? 'main');
    return { '0': 'main', '1': 'owner', '2': 'easy' }[s] ?? s;
  }

  private static findThreadKey(comment: NicoWatchCommentNode): string | null {
    // 新仕様: nvComment.threadKey
    const nv = comment.nvComment;
    if (nv?.threadKey) return String(nv.threadKey);
    // V3 トップレベル
    if (comment.threadKey) return String(comment.threadKey);
    // V2 スレッド配列
    const threads = comment.threads ?? [];
    for (const t of threads) {
      if (t.threadkey) return String(t.threadkey);
    }
    return null;
  }

  private static findNvCommentParams(
    comment: NicoWatchCommentNode
  ): { targets: Array<{ id: string; fork: string }>; language: string } | null {
    const nv = comment.nvComment;
    if (!nv) return null;
    const params = nv.params;
    if (!params) return null;
    const targets = (params.targets ?? []).map(
      (t) => ({ id: String(t.id ?? ''), fork: String(t.fork ?? 'main') })
    );
    return { targets, language: String(params.language ?? 'ja-jp') };
  }

  private static findUserKey(comment: NicoWatchCommentNode): string {
    const keys = comment.keys ?? {};
    return String(keys.userKey ?? '');
  }

  /**
   * media.domand から DMS用情報を抽出。
   *   - accessRightKey: HLSセッション開始時のヘッダー X-Access-Right-Key
   *   - videos[] / audios[]: ストリーム候補
   */
  private static parseDomand(media: NicoWatchMediaNode): {
    accessRightKey: string | null;
    videos: DomandStreamCandidate[];
    audios: DomandStreamCandidate[];
  } {
    const domand = media.domand;
    if (!domand) {
      return { accessRightKey: null, videos: [], audios: [] };
    }
    const accessRightKey =
      typeof domand.accessRightKey === 'string'
        ? domand.accessRightKey
        : null;
    const videos = (domand.videos ?? []).map(
      this.toStreamCandidate
    );
    const audios = (domand.audios ?? []).map(
      this.toStreamCandidate
    );
    return { accessRightKey, videos, audios };
  }

  private static toStreamCandidate(
    n: NicoWatchDomandStreamNode
  ): DomandStreamCandidate {
    return {
      id: String(n.id ?? ''),
      isAvailable: Boolean(n.isAvailable),
      qualityLevel: Number(n.qualityLevel ?? 0),
      label: n.label ? String(n.label) : undefined,
      bitRate: n.bitRate ? Number(n.bitRate) : undefined,
      width: n.width ? Number(n.width) : undefined,
      height: n.height ? Number(n.height) : undefined
    };
  }

  private static findCommentServerUrl(
    comment: NicoWatchCommentNode,
    client: NicoWatchClientNode
  ): string {
    // 新仕様で comment.nvComment.server を持つことがある
    const nv = comment.nvComment;
    if (nv && nv.server) return String(nv.server);
    // フォールバック: client.nicosid 付近にあるパターン
    void client;
    return NicoApi.NVCOMMENT_BASE;
  }
}
