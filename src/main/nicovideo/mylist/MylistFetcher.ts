import type { MyListItem, RssTypeValue } from '@shared/types';
import { RssType } from '@shared/types';
import { extractMylistLikeId } from '@shared/utils/parseMylistUrl';
import { MyListClient } from './MyListClient';
import { SeriesClient } from '../series/SeriesClient';
import { ChannelClient } from '../channel/ChannelClient';

/**
 * myListUrl + type から適切なAPI/スクレイパーへ振り分けて動画一覧を取得する。
 * SERIES は別チャンネル (SERIES_FETCH) で処理するためここでは扱わない。
 */
export async function fetchMylistLikeItems(
  myListUrl: string,
  type: RssTypeValue,
  page: number,
  pageSize: number,
  cacheImages = true
): Promise<{ items: MyListItem[]; total: number; description?: string }> {
  const id = extractMylistLikeId(myListUrl, type);
  if (!id) throw new Error(`マイリストの URL が正しくありません: ${myListUrl}`);

  switch (type) {
    case RssType.USER_UPLOAD_VIDEO:
      return MyListClient.fetchUserVideos(id, page, pageSize, cacheImages);
    case RssType.CHANNEL: {
      const { items, total } = await ChannelClient.fetchChannelVideos(id, page, cacheImages);
      return { items, total };
    }
    default:
      return MyListClient.fetchPublicMylist(id, page, pageSize, cacheImages);
  }
}

/** 動画一覧を全ページ分取得する (サムネイルのキャッシュはしない)。SERIES にも対応 */
export async function fetchAllMylistLikeItems(myListUrl: string, type: RssTypeValue): Promise<MyListItem[]> {
  if (type === RssType.SERIES) {
    const { items } = await SeriesClient.fetchAllVideos(myListUrl);
    return items.map((it) => ({ ...it, pubDate: new Date(it.pubDate) }));
  }
  // 1 ページあたりの件数は種別ごとに違う。チャンネルはサイト側固定で、件数が分からないため、空のページで終わりとみなす。
  // ほかは total で判定する (視聴できない動画は items に入らないので、途中に空のページがありうる)
  const pageSize = 100;
  const maxPages = 500;
  const all: MyListItem[] = [];
  const seen = new Set<string>();
  for (let page = 1; page <= maxPages; page++) {
    const { items, total } = await fetchMylistLikeItems(myListUrl, type, page, pageSize, false);
    for (const it of items) {
      if (seen.has(it.videoId)) continue;
      seen.add(it.videoId);
      all.push(it);
    }
    if (total > 0 && all.length >= total) break;
    if (type !== RssType.CHANNEL && total > 0 ? page * pageSize >= total : items.length === 0) break;
  }
  return all;
}

/**
 * myListUrl + type から表示名を取得する (追加フォームのプレビュー用)。
 */
export async function fetchMylistLikeName(
  myListUrl: string,
  type: RssTypeValue
): Promise<string | null> {
  const id = extractMylistLikeId(myListUrl, type);
  if (!id) return null;

  switch (type) {
    case RssType.USER_UPLOAD_VIDEO:
      return MyListClient.fetchUserName(id);
    case RssType.CHANNEL: {
      const { name } = await ChannelClient.fetchChannelVideos(id, 1);
      return name ?? null;
    }
    default: {
      const info = await MyListClient.fetchMylistInfo(id);
      return info?.name ?? null;
    }
  }
}
