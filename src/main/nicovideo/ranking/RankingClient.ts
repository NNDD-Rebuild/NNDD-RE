import type { RankingItem, RankingTermValue, RankingFetchResult, RankingGenreInfo } from '@shared/types';
import { NicoEndpoint } from '@shared/constants';
import { NicoContext } from '../NicoContext';
import { createLogger } from '../../util/Logger';
import { ImageCache } from '../../util/ImageCache';
import type { NicoBffRankingItem, NicoBffRankingResponse } from '../apiTypes';

const log = createLogger('RankingClient');

/**
 * ランキング取得 (BFF版)。
 *
 * ニコニコ動画本体(www.nicovideo.jp)のランキングページが内部で使う
 * BFF(SSRデータローダー)を `?responseType=json` 付きで直接叩く。
 * 1リクエストでランキング本体・ジャンル一覧・タグ(サブカテゴリ)一覧が
 * まとめて返る。nvapi専用ジャンルAPI(旧英語スラッグ, entertainment等)は
 * 現行フロントから非参照となり、ジャンル構成も新23ジャンル体系に変わっている
 * ため、ジャンルIDは新体系の featuredKey (英数字8桁の opaque ID) を使う。
 *
 * URL例:
 *   https://www.nicovideo.jp/ranking/genre/{featuredKey}?term={term}&tag={tag}&responseType=json
 */
export class RankingClient {
  static async fetch(
    featuredKey: string,
    term: RankingTermValue,
    tag?: string,
    hideSensitiveContents = true
  ): Promise<RankingFetchResult> {
    const params = new URLSearchParams({ term, responseType: 'json' });
    if (tag) params.set('tag', tag);
    const url = NicoEndpoint.rankingGenre(featuredKey, params);
    log.verbose('fetch ranking (bff):', url);
    const res = await NicoContext.get().http.getJson<NicoBffRankingResponse>(url);
    const rankingData = res?.data?.response?.$getTeibanRanking?.data;
    const rawItems = rankingData?.items ?? [];
    // 順位は、隠す動画を除く前の並びで付ける
    const visibleItems = rawItems
      .map((v, idx) => ({ v, rank: idx + 1 }))
      .filter(({ v }) => !hideSensitiveContents || v.requireSensitiveMasking !== true);

    const items: RankingItem[] = visibleItems.map(({ v, rank }) => ({
      rank,
      videoId: v.id,
      title: v.title,
      description: v.shortDescription ?? '',
      thumbnailUrl: v.thumbnail?.middleUrl ?? v.thumbnail?.url ?? '',
      length: Number(v.duration ?? 0),
      viewCount: Number(v.count?.view ?? 0),
      commentCount: Number(v.count?.comment ?? 0),
      mylistCount: Number(v.count?.mylist ?? 0),
      likeCount: Number(v.count?.like ?? 0),
      registeredAt: v.registeredAt ? new Date(v.registeredAt) : new Date(),
      isChannelVideo: v.isChannelVideo === true || v.owner?.ownerType === 'channel',
      isPremiumVideo: v.acf68865 === true,
      ...this.toAuthorFields(v.owner)
    }));

    const trendTags = res?.data?.response?.$getTeibanRankingFeaturedKeyAndTrendTags?.data?.trendTags ?? [];
    const hasNext = rankingData?.hasNext ?? false;

    return { items: this.applyCachedThumbs(items), trendTags, hasNext };
  }

  /**
   * ジャンル(featuredKey)一覧を取得する。
   * 任意のジャンルページのBFFレスポンスに全ジャンル一覧が含まれるため、
   * 総合ランキング(featuredKey=e9uj2uks)のページを流用して取得する。
   */
  static async fetchGenres(): Promise<RankingGenreInfo[]> {
    const url = NicoEndpoint.rankingGenre('e9uj2uks', 'responseType=json');
    log.verbose('fetch ranking genres (bff):', url);
    const res = await NicoContext.get().http.getJson<NicoBffRankingResponse>(url);
    const items = res?.data?.response?.$getTeibanRankingFeaturedKeys?.data?.items ?? [];
    return items
      .filter((g) => g.isEnabled !== false)
      .map((g) => ({
        id: g.featuredKey,
        name: g.label,
        hasTags: g.isEnabledTrendTag === true
      }));
  }

  private static toAuthorFields(
    owner: NicoBffRankingItem['owner']
  ): Pick<RankingItem, 'authorId' | 'authorNickname' | 'authorIconUrl'> {
    if (!owner?.id || (owner.ownerType !== 'user' && owner.ownerType !== 'channel')) return {};
    return {
      authorId: owner.id,
      authorNickname: owner.name,
      authorIconUrl: owner.iconUrl
    };
  }

  private static applyCachedThumbs(items: RankingItem[]): RankingItem[] {
    if (!ImageCache.isEnabled()) return items;
    const http = NicoContext.get().http;
    const urls = ImageCache.cacheUrlList(items.map(i => i.thumbnailUrl), http);
    const iconUrls = ImageCache.cacheUrlList(items.map(i => i.authorIconUrl ?? ''), http);
    return items.map((item, idx) => ({
      ...item,
      thumbnailUrl: urls[idx],
      authorIconUrl: item.authorIconUrl ? iconUrls[idx] : item.authorIconUrl
    }));
  }
}
