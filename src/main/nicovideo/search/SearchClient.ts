import type {
  SearchApiMode,
  SearchResponse,
  SearchResultItem,
  NNDDRESearchTypeValue,
  NNDDRESearchSortTypeValue
} from '@shared/types';
import { NNDDRESearchType } from '@shared/types';
import { NicoEndpoint } from '@shared/constants';
import { extractVideoIdFromSearchWord } from '@shared/utils/videoId';
import { NicoContext } from '../NicoContext';
import { NicoApiError } from '../NicoHttp';
import { ThumbInfoXmlReader } from '../video/ThumbInfoXmlReader';
import { createLogger } from '../../util/Logger';
import { ImageCache } from '../../util/ImageCache';
import type { NicoSnapshotV2Response, NicoSnapshotV2Item, NicoNvapiSearchResponse, NicoNvapiSearchItem } from '../apiTypes';

const log = createLogger('SearchClient');

/** スナップショット検索で、プレミアム会員向けの動画に付くタグ (「…（お試し）」は無料動画に付くので別物) */
const PREMIUM_VIDEO_TAG = 'プレミアム限定動画（プレミアム）';


export interface SearchOptions {
  word: string;
  type: NNDDRESearchTypeValue;
  sortType: NNDDRESearchSortTypeValue;
  offset?: number;
  limit?: number;
  /** 有料の動画 (snapshot では判定できないためチャンネル動画全部) を除き、limit 件そろうまで追加取得する */
  excludePaid?: boolean;
  /** 使う API の指定 (自動切替で得た結果の続きを、同じ API で取得する)。未指定なら設定の searchApi */
  api?: SearchApiMode;
}

/** 除外ありの検索で1回に取得する件数 (両 API の上限) */
const EXCLUDE_CHUNK = 100;
/** 先頭から取得できる件数の上限。これより後のページを頼むと、エラー (HTTP 400) になる */
const MAX_REACHABLE: Record<SearchApiMode, number> = { snapshot: 100_000, nvapi: 5_000 };
/** 除外ありの検索で1ページあたりに投げるリクエストの上限 */
const MAX_EXCLUDE_REQUESTS = 10;

/** API につながらない・サーバー側の障害による失敗か (検索語の間違いなど、ほかの API でも失敗するものは含めない) */
function isApiUnavailable(e: unknown): boolean {
  if (e instanceof NicoApiError) return e.httpStatus >= 500;
  if (!(e instanceof Error)) return false;
  // fetch は、接続できないと TypeError 'fetch failed'、受信の途中で切れると 'terminated' になる
  return e.name === 'TimeoutError' || (e instanceof TypeError && /^(?:fetch failed|terminated)$/.test(e.message));
}

/**
 * ニコニコ動画検索クライアント。
 *
 * 設定 `searchApi` により2つのAPIを切り替える。
 *   - 'snapshot': スナップショット検索API v2 (日次更新、タグ完全一致検索に対応)
 *     エンドポイント: https://snapshot.search.nicovideo.jp/api/v2/snapshot/video/contents/search
 *     元: Niconicome の Remote/V2/Search/Search.cs / SearchUrlConstructor.cs
 *   - 'nvapi': https://nvapi.nicovideo.jp/v2/search/video (ほぼリアルタイム、タグ情報を含まない)
 *
 * スナップショット検索につながらないときは、その検索だけ nvapi で検索し直す (設定は変えない)。
 */
export class SearchClient {
  static async search(
    opts: SearchOptions,
    apiMode: SearchApiMode = 'snapshot'
  ): Promise<SearchResponse> {
    const videoId = extractVideoIdFromSearchWord(opts.word);
    if (videoId) {
      // ID/URL で直接指定された動画は除外の対象にしない
      const item = await this.fetchByVideoId(videoId);
      if (item) return { items: [item], totalCount: 1, reachableCount: 1, nextOffset: 1, excludedCount: 0, foundById: true };
    }
    try {
      return await this.searchWith(opts, apiMode);
    } catch (e) {
      // 途中のページから切り替えると、前のページと並びが食い違うので、最初のページだけ切り替える
      if (apiMode !== 'snapshot' || (opts.offset ?? 0) > 0 || !isApiUnavailable(e)) throw e;
      log.warn('snapshot search is unavailable, falling back to nvapi:', e);
      try {
        return { ...(await this.searchWith(opts, 'nvapi')), fellBack: true };
      } catch (e2) {
        log.warn('nvapi search also failed:', e2);
        throw e;
      }
    }
  }

  private static async searchWith(opts: SearchOptions, apiMode: SearchApiMode): Promise<SearchResponse> {
    if (opts.excludePaid) return this.searchExcludingPaid(opts, apiMode);
    const res = await this.fetchPage(opts, apiMode);
    const limit = opts.limit ?? 32;
    return {
      items: this.applyCachedThumbs(res.items),
      totalCount: res.totalCount,
      // 上限をまたぐページも取得できない
      reachableCount: Math.min(res.totalCount, Math.floor(MAX_REACHABLE[apiMode] / limit) * limit),
      nextOffset: (opts.offset ?? 0) + limit,
      excludedCount: 0
    };
  }

  /**
   * どちらの API にも有料/チャンネル動画を除く条件指定が無いため、
   * 100件ずつ取得して手元で除き、limit 件そろうまで読み進める。
   */
  private static async searchExcludingPaid(
    opts: SearchOptions,
    apiMode: SearchApiMode
  ): Promise<SearchResponse> {
    const limit = opts.limit ?? 32;
    let offset = opts.offset ?? 0;
    let totalCount = 0;
    let excludedCount = 0;
    const items = new Map<string, SearchResultItem>();
    for (let i = 0; i < MAX_EXCLUDE_REQUESTS && items.size < limit; i++) {
      // nvapi はページ番号指定なので、取得開始位置をチャンクの境界にそろえる
      const chunkStart = offset - (offset % EXCLUDE_CHUNK);
      const res = await this.fetchPage(
        { ...opts, offset: chunkStart, limit: EXCLUDE_CHUNK },
        apiMode
      );
      totalCount = res.totalCount;
      if (res.items.length === 0) {
        offset = totalCount;
        break;
      }
      for (const item of res.items.slice(offset - chunkStart)) {
        if (items.size >= limit) break;
        offset++;
        // nvapi は有料かどうかで判定する。snapshot には有料の情報が無いのでチャンネル動画を除く
        if (item.isPaymentRequired ?? item.isChannelVideo) excludedCount++;
        else items.set(item.videoId, item);
      }
      // チャンクを読み切った (100件に満たない応答でも次のチャンクへ進む)
      if (items.size < limit) offset = chunkStart + EXCLUDE_CHUNK;
      if (offset >= Math.min(totalCount, MAX_REACHABLE[apiMode])) break;
    }
    return {
      items: this.applyCachedThumbs([...items.values()]),
      totalCount,
      reachableCount: Math.min(totalCount, MAX_REACHABLE[apiMode]),
      nextOffset: offset,
      excludedCount
    };
  }

  private static async fetchPage(
    opts: SearchOptions,
    apiMode: SearchApiMode
  ): Promise<{ items: SearchResultItem[]; totalCount: number }> {
    if (apiMode === 'nvapi') return this.searchNvapi(opts);
    const url = this.buildUrl(opts);
    log.verbose('search:', url);
    const res = await NicoContext.get().http.getJson<NicoSnapshotV2Response>(url);
    return {
      items: (res.data ?? []).map(this.toItem),
      totalCount: res.meta?.totalCount ?? 0
    };
  }

  private static async searchNvapi(opts: SearchOptions): Promise<{
    items: SearchResultItem[];
    totalCount: number;
  }> {
    const url = this.buildNvapiUrl(opts);
    log.verbose('searchNvapi:', url);
    const res = await NicoContext.get().http.getJson<NicoNvapiSearchResponse>(url);
    const items = (res.data?.items ?? []).map(this.toItemFromNvapi);
    return { items, totalCount: res.data?.totalCount ?? 0 };
  }

  private static applyCachedThumbs(items: SearchResultItem[]): SearchResultItem[] {
    if (!ImageCache.isEnabled()) return items;
    const http = NicoContext.get().http;
    const urls = ImageCache.cacheUrlList(items.map(i => i.thumbnailUrl), http);
    return items.map((item, idx) => ({ ...item, thumbnailUrl: urls[idx] }));
  }

  private static async fetchByVideoId(videoId: string): Promise<SearchResultItem | null> {
    try {
      const xml = await NicoContext.get().http.getText(NicoEndpoint.thumbInfo(videoId));
      const parsed = ThumbInfoXmlReader.parse(xml);
      if (!parsed) return null;
      const http = NicoContext.get().http;
      const [thumbUrl, iconUrl] = ImageCache.cacheUrlList(
        [parsed.thumbnailUrl, parsed.ownerIconUrl ?? ''],
        http
      );
      return {
        videoId: parsed.videoId,
        title: parsed.title,
        description: parsed.description,
        thumbnailUrl: thumbUrl,
        length: parsed.length,
        viewCount: parsed.viewCount,
        commentCount: parsed.commentCount,
        mylistCount: parsed.mylistCount,
        likeCount: 0,
        registeredAt: new Date(parsed.registeredAt),
        tags: parsed.tags,
        author: parsed.ownerId
          ? { id: parsed.ownerId, nickname: parsed.ownerNickname, iconUrl }
          : undefined,
        isChannelVideo: !!parsed.chId,
        isPremiumVideo: parsed.tags.includes(PREMIUM_VIDEO_TAG)
      };
    } catch (e) {
      log.warn('fetchByVideoId failed:', videoId, e);
      return null;
    }
  }

  private static buildUrl(opts: SearchOptions): string {
    const params = new URLSearchParams();
    params.set('q', opts.word);
    params.set(
      'targets',
      opts.type === NNDDRESearchType.TAG ? 'tagsExact' : 'title,description,tags'
    );
    params.set(
      'fields',
      'contentId,title,description,thumbnailUrl,lengthSeconds,viewCounter,commentCounter,mylistCounter,likeCounter,startTime,tags,channelId,userId'
    );
    const [sortKey, sortDir] = this.toSortParam(opts.sortType);
    params.set('_sort', `${sortDir === 'asc' ? '+' : '-'}${sortKey}`);
    params.set('_offset', String(opts.offset ?? 0));
    params.set('_limit', String(opts.limit ?? 32));
    params.set('_context', 'nndd-electron');
    return NicoEndpoint.searchSnapshot(params);
  }

  private static toSortParam(
    sort: NNDDRESearchSortTypeValue
  ): [string, 'asc' | 'desc'] {
    switch (sort) {
      case 'registeredAt_desc':
        return ['startTime', 'desc'];
      case 'registeredAt_asc':
        return ['startTime', 'asc'];
      case 'viewCount_desc':
        return ['viewCounter', 'desc'];
      case 'viewCount_asc':
        return ['viewCounter', 'asc'];
      case 'commentCount_desc':
        return ['commentCounter', 'desc'];
      case 'commentCount_asc':
        return ['commentCounter', 'asc'];
      case 'mylistCount_desc':
        return ['mylistCounter', 'desc'];
      case 'mylistCount_asc':
        return ['mylistCounter', 'asc'];
      case 'likeCount_desc':
        return ['likeCounter', 'desc'];
      case 'lastCommentTime_desc':
        return ['lastCommentTime', 'desc'];
      case 'lastCommentTime_asc':
        return ['lastCommentTime', 'asc'];
      case 'length_asc':
        return ['lengthSeconds', 'asc'];
      case 'length_desc':
        return ['lengthSeconds', 'desc'];
      default:
        return ['startTime', 'desc'];
    }
  }

  private static buildNvapiUrl(opts: SearchOptions): string {
    const params = new URLSearchParams();
    if (opts.type === NNDDRESearchType.TAG) {
      params.set('tag', opts.word);
    } else {
      params.set('keyword', opts.word);
    }
    const [sortKey, sortOrder] = this.toNvapiSortParam(opts.sortType);
    params.set('sortKey', sortKey);
    params.set('sortOrder', sortOrder);
    params.set('page', String(Math.floor((opts.offset ?? 0) / (opts.limit ?? 32)) + 1));
    params.set('pageSize', String(Math.min(opts.limit ?? 32, 100)));
    return NicoEndpoint.searchNvapi(params);
  }

  private static toNvapiSortParam(
    sort: NNDDRESearchSortTypeValue
  ): [string, 'asc' | 'desc'] {
    switch (sort) {
      case 'registeredAt_desc':
        return ['registeredAt', 'desc'];
      case 'registeredAt_asc':
        return ['registeredAt', 'asc'];
      case 'viewCount_desc':
        return ['viewCount', 'desc'];
      case 'viewCount_asc':
        return ['viewCount', 'asc'];
      case 'commentCount_desc':
        return ['commentCount', 'desc'];
      case 'commentCount_asc':
        return ['commentCount', 'asc'];
      case 'mylistCount_desc':
        return ['mylistCount', 'desc'];
      case 'mylistCount_asc':
        return ['mylistCount', 'asc'];
      case 'likeCount_desc':
        return ['likeCount', 'desc'];
      case 'lastCommentTime_desc':
        return ['lastCommentTime', 'desc'];
      case 'lastCommentTime_asc':
        return ['lastCommentTime', 'asc'];
      case 'length_asc':
        return ['duration', 'asc'];
      case 'length_desc':
        return ['duration', 'desc'];
      default:
        return ['registeredAt', 'desc'];
    }
  }

  private static toItemFromNvapi(d: NicoNvapiSearchItem): SearchResultItem {
    const isChannelVideo = !!d.isChannelVideo || d.owner?.ownerType === 'channel';
    return {
      videoId: d.id,
      title: d.title,
      description: d.shortDescription ?? '',
      thumbnailUrl: d.thumbnail?.middleUrl ?? d.thumbnail?.url ?? '',
      length: d.duration,
      viewCount: d.count?.view ?? 0,
      commentCount: d.count?.comment ?? 0,
      mylistCount: d.count?.mylist ?? 0,
      likeCount: d.count?.like ?? 0,
      registeredAt: new Date(d.registeredAt),
      // nvapiの検索結果にはタグ情報が含まれない (タグ表示・タグクリック検索は非対応)
      tags: [],
      author: d.owner
        ? { id: d.owner.id, nickname: d.owner.name, iconUrl: d.owner.iconUrl }
        : undefined,
      isChannelVideo,
      isPremiumVideo: d.acf68865 === true,
      isPaymentRequired: d.isPaymentRequired === true
    };
  }

  private static toItem(d: NicoSnapshotV2Item): SearchResultItem {
    const isChannelVideo = d.channelId !== null && d.channelId !== undefined;
    const tags = (d.tags ?? '').split(/\s+/).filter(Boolean);
    return {
      videoId: d.contentId,
      title: d.title,
      description: d.description ?? '',
      thumbnailUrl: d.thumbnailUrl,
      length: d.lengthSeconds,
      viewCount: d.viewCounter,
      commentCount: d.commentCounter,
      mylistCount: d.mylistCounter,
      likeCount: d.likeCounter,
      registeredAt: new Date(d.startTime),
      tags,
      author: isChannelVideo
        ? { id: `ch${d.channelId}`, nickname: '', iconUrl: NicoEndpoint.channelIcon(d.channelId) }
        : d.userId != null
        ? { id: String(d.userId), nickname: '', iconUrl: '' }
        : undefined,
      isChannelVideo,
      isPremiumVideo: tags.includes(PREMIUM_VIDEO_TAG)
    };
  }
}
