import type { SearchResultItem } from '@shared/types';
import { NicoApi, NicoEndpoint } from '@shared/constants/api';
import { NicoContext } from '../NicoContext';
import { createLogger } from '../../util/Logger';
import { ImageCache } from '../../util/ImageCache';
import type { NicoFeedActivitiesResponse, NicoFollowingChannelsResponse, NicoNvapiFollowingResponse, NicoNvapiVideosResponse } from '../apiTypes';

const log = createLogger('FollowFeedClient');

export interface FollowingUser {
  id: string;
  nickname: string;
  iconUrl: string;
}

export interface FollowingChannel {
  /** ch 接頭辞つき */
  id: string;
  name: string;
  iconUrl: string;
}

export interface ProbeResult {
  url: string;
  status: number;
  ok: boolean;
  preview: string;
}

export interface FeedResult {
  items: SearchResultItem[];
  hasNext: boolean;
  nextCursor: string | null;
  /** ユーザーモード時のみ: API が返す総動画数 (ページネーション判定用) */
  totalCount?: number;
}

/** ユーザーID取得 */
export async function getMyUserId(): Promise<string> {
  const http = NicoContext.get().http;
  const res = await http.fetch(NicoEndpoint.me(), { timeoutMs: 8000 });
  if (!res.ok) throw new Error(`ログイン中のユーザーを確認できませんでした (HTTP ${res.status})`);
  const json = await res.json() as {
    data?: { user?: { id?: string | number } };
    id?: string | number;
  };
  const id = json.data?.user?.id ?? json.id;
  if (!id) throw new Error('ログイン中のユーザーを確認できませんでした。ログインし直してください');
  log.verbose('userId =', id);
  return String(id);
}

/** フォローしているユーザー一覧を取得 (id + nickname + iconUrl)。途中で失敗したら、一部だけを返さず例外にする */
async function getFollowingUsers(maxCount: number): Promise<FollowingUser[]> {
  const myUserId = await getMyUserId();
  const http = NicoContext.get().http;
  const users: FollowingUser[] = [];

  let cursor: string | undefined;
  while (users.length < maxCount) {
    const params = new URLSearchParams({ pageSize: String(Math.min(50, maxCount - users.length)) });
    if (cursor) params.set('cursor', cursor);

    const res = await http.fetch(NicoEndpoint.followingUsers(myUserId, params), { timeoutMs: 10000 });
    if (!res.ok) throw new Error(`フォロー中のユーザーを取得できませんでした (HTTP ${res.status})`);
    const json = await res.json() as NicoNvapiFollowingResponse;
    const items = json.data?.items ?? [];
    for (const item of items) {
      if (!item.id) continue;
      users.push({
        id: String(item.id),
        nickname: item.nickname ?? String(item.id),
        iconUrl: item.icons?.small ?? '',
      });
    }
    log.verbose(`following users: ${users.length}件取得`);

    const summary = json.data?.summary;
    if (items.length === 0 || !summary?.hasNext || !summary.cursor || summary.cursor === cursor) break;
    cursor = summary.cursor;
  }

  if (ImageCache.isEnabled()) {
    const http = NicoContext.get().http;
    const iconUrls = ImageCache.cacheUrlList(users.map(u => u.iconUrl), http);
    return users.map((u, idx) => ({ ...u, iconUrl: iconUrls[idx] }));
  }
  return users;
}

/** フォローしているチャンネル一覧を取得。途中で失敗したら、一部だけを返さず例外にする */
async function getFollowingChannels(): Promise<FollowingChannel[]> {
  const http = NicoContext.get().http;
  const limit = 100;
  const channels: FollowingChannel[] = [];
  for (let offset = 0; ; offset += limit) {
    const res = await http.fetch(NicoEndpoint.followingChannels(limit, offset), { timeoutMs: 10000 });
    if (!res.ok) throw new Error(`フォロー中のチャンネルを取得できませんでした (HTTP ${res.status})`);
    const json = await res.json() as NicoFollowingChannelsResponse;
    const data = json.data ?? [];
    for (const c of data) {
      if (!c.id) continue;
      const id = `ch${c.id}`;
      channels.push({ id, name: c.name ?? id, iconUrl: c.thumbnailSmallUrl ?? c.thumbnailUrl ?? '' });
    }
    if (data.length === 0 || offset + data.length >= (json.meta?.total ?? 0)) break;
  }
  log.verbose(`following channels: ${channels.length}件取得`);

  if (ImageCache.isEnabled()) {
    const iconUrls = ImageCache.cacheUrlList(channels.map((c) => c.iconUrl), http);
    return channels.map((c, idx) => ({ ...c, iconUrl: iconUrls[idx] }));
  }
  return channels;
}

interface UserVideosResult {
  videos: SearchResultItem[];
  totalCount: number;
}

/** 指定ユーザーの最近の動画を取得 (page=1始まり, pageSize ベース)。取得できなければ例外にする (0 件と区別するため) */
async function getUserRecentVideos(
  user: FollowingUser,
  pageSize = 10,
  page = 1,
  retried = false
): Promise<UserVideosResult> {
  const http = NicoContext.get().http;
  const params = new URLSearchParams({
    sortKey: 'registeredAt',
    sortOrder: 'desc',
    pageSize: String(pageSize),
    page: String(page),
    // センシティブ (年齢制限等) 動画も含めて取得する。パラメータ名は sensitiveContents
    // (sensitive は API に無視され、未指定扱い=センシティブ動画が除外される)
    sensitiveContents: 'mask',
  });

  const url = NicoEndpoint.userVideos(user.id, params);
  try {
    const res = await http.fetch(url, { timeoutMs: 8000 });
    if (!res.ok) {
      // 起動直後などネットワーク接続確立直後は一時的に失敗しやすいため1回だけリトライ
      if (!retried) {
        log.verbose(`user videos fetch ${res.status}, retrying: ${url}`);
        await new Promise((r) => setTimeout(r, 500));
        return getUserRecentVideos(user, pageSize, page, true);
      }
      throw new Error(`投稿動画を取得できませんでした (HTTP ${res.status})`);
    }
    const json = await res.json() as NicoNvapiVideosResponse;
    const totalCount = json.data?.totalCount ?? 0;
    let videos = (json.data?.items ?? []).map((v): SearchResultItem | null => {
      const e = v.essential;
      if (!e?.id) return null;
      return {
        videoId: e.id,
        title: e.title ?? e.id,
        description: '',
        thumbnailUrl: e.thumbnail?.middleUrl ?? e.thumbnail?.url ?? '',
        length: e.duration ?? 0,
        viewCount: e.count?.view ?? 0,
        commentCount: e.count?.comment ?? 0,
        mylistCount: e.count?.mylist ?? 0,
        likeCount: e.count?.like ?? 0,
        registeredAt: e.registeredAt ? new Date(e.registeredAt) : new Date(0),
        tags: [],
        author: {
          id: user.id,
          nickname: user.nickname,
          iconUrl: user.iconUrl,
        },
        // フォロー中ユーザー個人の動画一覧のためチャンネル動画は含まれない
        isChannelVideo: false,
      } satisfies SearchResultItem;
    }).filter((x): x is SearchResultItem => x !== null);
    if (ImageCache.isEnabled()) {
      const http = NicoContext.get().http;
      const urls = ImageCache.cacheUrlList(videos.map(v => v.thumbnailUrl), http);
      videos = videos.map((v, idx) => ({ ...v, thumbnailUrl: urls[idx] }));
    }
    return { videos, totalCount };
  } catch (e) {
    if (!retried) {
      log.verbose(`user videos fetch error, retrying: ${url}`, e);
      await new Promise((r) => setTimeout(r, 500));
      return getUserRecentVideos(user, pageSize, page, true);
    }
    throw e;
  }
}

/** 並列数を制限してバッチ実行。失敗した分は除く */
async function batchAsync<T, R>(
  items: T[],
  batchSize: number,
  fn: (item: T) => Promise<R>
): Promise<R[]> {
  const results: R[] = [];
  for (let i = 0; i < items.length; i += batchSize) {
    const batch = items.slice(i, i + batchSize);
    const batchResults = await Promise.allSettled(batch.map(fn));
    for (const r of batchResults) {
      if (r.status === 'fulfilled') results.push(r.value);
    }
  }
  return results;
}

/** api.feed.nicovideo.jp でフォローフィードを取得。失敗時は null */
async function tryFeedApi(limit: number, cursor?: string): Promise<FeedResult | null> {
  const http = NicoContext.get().http;
  const params = new URLSearchParams({ context: 'my_timeline', limit: String(Math.min(limit, 50)) });
  if (cursor) params.set('cursor', cursor);
  const url = NicoEndpoint.feedFollowingVideos(params);
  try {
    const res = await http.fetch(url, { timeoutMs: 10000, headers: { 'Accept': 'application/json', 'Origin': NicoApi.WWW_BASE } });
    if (!res.ok) { log.verbose(`feed API: ${url} → ${res.status}`); return null; }
    const json = await res.json() as NicoFeedActivitiesResponse;
    if (json.code !== 'ok') { log.verbose(`feed API: code=${json.code}`); return null; }

    let items = (json.activities ?? [])
      .filter(a => a.content?.type === 'video' && a.content.id)
      .map((a): SearchResultItem => ({
        videoId: a.content!.id,
        title: a.content!.title,
        description: '',
        thumbnailUrl: a.thumbnailUrl,
        length: a.content!.video?.duration ?? 0,
        viewCount: 0,
        commentCount: 0,
        mylistCount: 0,
        likeCount: 0,
        registeredAt: new Date(a.createdAt),
        tags: [],
        author: a.actor ? { id: a.actor.id, nickname: a.actor.name, iconUrl: a.actor.iconUrl } : undefined,
        isChannelVideo: a.actor?.type === 'channel',
      }));

    if (ImageCache.isEnabled()) {
      const h = NicoContext.get().http;
      const thumbUrls = ImageCache.cacheUrlList(items.map(v => v.thumbnailUrl), h);
      items = items.map((v, idx) => ({ ...v, thumbnailUrl: thumbUrls[idx] }));
    }

    const hasNext = !!json.nextCursor;
    const nextCursor = json.nextCursor ?? null;
    log.info(`feed API: ${items.length}件 hasNext=${hasNext}`);
    return { items, hasNext, nextCursor };
  } catch (e) {
    log.verbose('feed API error:', e);
    return null;
  }
}

/** フォローユーザーの動画を集約してフィードを構築 */
async function buildFeedFromFollowings(
  limit: number,
  beforeDateISO?: string
): Promise<FeedResult> {
  const followingUsers = await getFollowingUsers(30);
  if (followingUsers.length === 0) {
    throw new Error('フォローしているユーザーがいません');
  }

  log.info(`フォローユーザー ${followingUsers.length} 人から動画を収集中…`);

  // 最大30ユーザー、10並列バッチで取得 (3バッチ×2秒=約6秒)
  const perUser = 10;
  const beforeDate = beforeDateISO ? new Date(beforeDateISO) : null;

  const resultLists = await batchAsync(followingUsers, 10, (user) =>
    getUserRecentVideos(user, perUser)
  );
  if (resultLists.length === 0) throw new Error('フォロー中のユーザーの動画を取得できませんでした');

  const allVideos: SearchResultItem[] = [];
  for (const list of resultLists) {
    for (const v of list.videos) {
      // サーバー側フィルタが使えない場合のクライアント側日付フィルタ
      if (beforeDate && v.registeredAt instanceof Date) {
        if (v.registeredAt.getTime() >= beforeDate.getTime()) continue;
      }
      allVideos.push(v);
    }
  }

  // 日付降順ソート
  allVideos.sort((a, b) => {
    const ta = a.registeredAt instanceof Date ? a.registeredAt.getTime() : 0;
    const tb = b.registeredAt instanceof Date ? b.registeredAt.getTime() : 0;
    return tb - ta;
  });

  // 重複除去
  const seen = new Set<string>();
  const deduped = allVideos.filter((v) => {
    if (seen.has(v.videoId)) return false;
    seen.add(v.videoId);
    return true;
  });

  const items = deduped.slice(0, limit);
  const hasNext = deduped.length > limit;
  const lastItem = items[items.length - 1];
  const nextCursor = lastItem?.registeredAt instanceof Date
    ? DATE_CURSOR_PREFIX + lastItem.registeredAt.toISOString()
    : null;

  return { items, hasNext, nextCursor };
}

/** フォールバック実装のカーソル (日時) の印。feed API のカーソルは中身が不明な文字列なので、形では見分けない */
const DATE_CURSOR_PREFIX = 'date:';

/** フォロー中ユーザーの一覧で取る人数の上限 (ページ送りが終わらないときの歯止め) */
const MAX_FOLLOWING_USERS = 2000;

export class FollowFeedClient {

  static async fetchUsers(maxCount = MAX_FOLLOWING_USERS): Promise<FollowingUser[]> {
    return getFollowingUsers(maxCount);
  }

  static async fetchChannels(): Promise<FollowingChannel[]> {
    return getFollowingChannels();
  }

  static async fetchFeed(
    limit = 32,
    untilId?: string,
    user?: FollowingUser,
    pageNum = 1
  ): Promise<FeedResult> {
    if (user) {
      // 特定ユーザーの動画一覧: page + pageSize ベース
      const { videos, totalCount } = await getUserRecentVideos(user, limit, pageNum);
      log.info(`user ${user.id} page=${pageNum} totalCount=${totalCount} items=${videos.length}`);
      // page * pageSize < totalCount なら次ページあり
      const hasNext = pageNum * limit < totalCount;
      return { items: videos, hasNext, nextCursor: null, totalCount };
    }
    // フォールバックで取った一覧の続きは、フォールバックで取る
    if (untilId?.startsWith(DATE_CURSOR_PREFIX)) {
      return buildFeedFromFollowings(limit, untilId.slice(DATE_CURSOR_PREFIX.length));
    }

    // 優先: api.feed.nicovideo.jp
    const feedResult = await tryFeedApi(limit, untilId);
    if (feedResult) return feedResult;
    // feed API のカーソルはフォールバックでは使えない。先頭のページを返して続きに見せない
    if (untilId) throw new Error('フォロー新着の続きを取得できませんでした。時間を置いて再度お試しください');

    // フォールバック: フォローユーザー個別取得
    log.warn('feed API 失敗、フォールバック実装を使用');
    return buildFeedFromFollowings(limit);
  }

  static async probeEndpoints(): Promise<ProbeResult[]> {
    const http = NicoContext.get().http;
    const ctx = NicoContext.get();
    const results: ProbeResult[] = [];

    // Cookie診断
    try {
      const wwwCookie = await ctx.cookieStore.cookieHeader(NicoApi.TOP);
      const feedCookie = await ctx.cookieStore.cookieHeader(`${NicoApi.FEED_API_BASE}/`);
      results.push({
        url: '--- Cookie診断 ---', status: 0, ok: !!wwwCookie,
        preview: [
          `www.nicovideo.jp  : ${wwwCookie ? `[あり] ${wwwCookie.length}文字` : '[なし]'}`,
          `api.feed.nicovideo: ${feedCookie ? `[あり] ${feedCookie.length}文字` : '[なし]'}`,
        ].join('\n')
      });
    } catch (e) {
      results.push({ url: '--- Cookie診断 ---', status: 0, ok: false, preview: String(e) });
    }

    // ログイン確認
    try {
      const res = await http.fetch(NicoEndpoint.me(), { timeoutMs: 8000 });
      const text = await res.text();
      results.push({ url: 'nvapi /v1/users/me', status: res.status, ok: res.ok, preview: text.slice(0, 200) });
    } catch (e) {
      results.push({ url: 'nvapi /v1/users/me', status: 0, ok: false, preview: String(e) });
    }

    // api.feed.nicovideo.jp テスト (メインAPI)
    for (const [label, url] of [
      ['feed /v1/activities/followings/video', NicoEndpoint.feedFollowingVideos('context=my_timeline&limit=2')],
      ['feed /v1/unread', NicoEndpoint.feedUnread()],
    ] as [string, string][]) {
      try {
        const res = await http.fetch(url, { timeoutMs: 8000, headers: { 'Accept': 'application/json', 'Origin': NicoApi.WWW_BASE } });
        const text = await res.text();
        results.push({ url: label, status: res.status, ok: res.ok, preview: text.slice(0, 300) });
      } catch (e) {
        results.push({ url: label, status: 0, ok: false, preview: String(e) });
      }
    }

    return results;
  }
}
