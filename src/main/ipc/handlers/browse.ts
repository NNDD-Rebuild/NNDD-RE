import { BrowserWindow, ipcMain } from 'electron';
import { IpcChannel, RssType } from '@shared/types';
import { extractMylistLikeId, parseMylistSource } from '@shared/utils/parseMylistUrl';
import { mylistUrl, seriesUrl } from '@shared/utils/nicoUrl';
import type { MyList, RssTypeValue } from '@shared/types';
import { NicoApi, NicoEndpoint, NicoHeaders } from '@shared/constants';
import { getConfigStore } from '../../config/ConfigStore';
import {
  SearchClient,
  MyListClient,
  RankingClient,
  fetchAllMylistLikeItems,
  fetchMylistLikeItems,
  fetchMylistLikeName,
  type SearchOptions
} from '../../nicovideo';
import { NicoApiError } from '../../nicovideo/NicoHttp';
import { NicoContext } from '../../nicovideo/NicoContext';
import { AccountManager } from '../../nicovideo/auth/AccountManager';
import { SeriesClient } from '../../nicovideo/series/SeriesClient';
import { ImageCache } from '../../util/ImageCache';
import { createLogger } from '../../util/Logger';
import type { IpcHandlerContext } from './context';

const log = createLogger('IPC');

/**
 * ニコニコ動画の閲覧系: マイリスト (MYLIST_*)・シリーズ・関連動画・検索 (SEARCH_*)・
 * ランキング (RANKING_*)・フォロー中フィード (FOLLOW_*)・ユーザー情報 (USER_*)。
 */
export function registerBrowseHandlers(ctx: IpcHandlerContext): void {
  const { library } = ctx;

  // --- マイリスト (永続化分) ---
  ipcMain.handle(IpcChannel.MYLIST_LIST, () => {
    return library.myListDao.list(AccountManager.key);
  });

  ipcMain.handle(IpcChannel.MYLIST_UNPLAYED, () => {
    return library.myListDao.unplayedCounts(AccountManager.key);
  });

  library.onUnplayedChanged = () => {
    for (const win of BrowserWindow.getAllWindows()) {
      if (!win.isDestroyed()) win.webContents.send(IpcChannel.MYLIST_UNPLAYED_CHANGED);
    }
  };

  // --- マイリスト (リモート取得) ---
  ipcMain.handle(IpcChannel.MYLIST_GET, async (_e, mylistId: string) => {
    return MyListClient.fetchPublicMylist(mylistId);
  });

  /** 同じマイリストの登録を探す。登録した経路によって URL の書き方が違うことがあるので、種別と ID で比べる */
  const findSameMylist = (url: string, type: RssTypeValue, exceptUrl?: string): MyList | undefined => {
    const id = extractMylistLikeId(url, type);
    return library.myListDao
      .list(AccountManager.key)
      .find(
        (m) =>
          !m.isDir &&
          m.type === type &&
          m.myListUrl !== exceptUrl &&
          (m.myListUrl === url || (id !== null && extractMylistLikeId(m.myListUrl, m.type) === id))
      );
  };

  // 登録済みなら何も変えない (付けた名前・アイコン・フォルダを失わないため)。戻り値は、登録済みだったものの名前
  ipcMain.handle(IpcChannel.MYLIST_ADD, (_e, myList: MyList): { existing: string | null } => {
    const existing = myList.isDir ? undefined : findSameMylist(myList.myListUrl, myList.type);
    if (!existing) library.myListDao.upsert(AccountManager.key, myList);
    return { existing: existing?.myListName ?? null };
  });

  ipcMain.handle(IpcChannel.MYLIST_REMOVE, (_e, url: string) => {
    library.myListDao.remove(AccountManager.key, url);
    return true;
  });

  /** 自分のマイリストなら ID を返す。他人のマイリスト・未ログイン・マイリスト以外 (フォルダ等) は null */
  const ownMylistId = async (url: string): Promise<string | null> => {
    const id = extractMylistLikeId(url, RssType.MY_LIST);
    if (!id || !/^\d+$/.test(id)) return null;
    if (!(await NicoContext.get().isLoggedIn())) return null;
    return (await MyListClient.isOwnMylist(id)) ? id : null;
  };

  // 自分のマイリストは、先にサーバーへ反映する。失敗したらローカルも変えない (名前がずれるのを防ぐ)。
  // 他人のマイリストやフォルダなど、サーバーに対応するものがない行はローカルの表示名だけ変える
  ipcMain.handle(IpcChannel.MYLIST_UPDATE_NAME, async (_e, args: { url: string; name: string }) => {
    const id = await ownMylistId(args.url);
    if (id) await MyListClient.renameMylist(id, args.name);
    library.myListDao.updateName(AccountManager.key, args.url, args.name);
    return true;
  });

  ipcMain.handle(IpcChannel.MYLIST_UPDATE_SOURCE, (_e, args: { url: string; newUrl: string; name: string }) => {
    const parsed = parseMylistSource(args.newUrl);
    const name = args.name.trim();
    if (!parsed || !name) throw new Error('マイリストの URL か表示名が正しくありません');
    const next = { url: parsed.normalizedUrl, name, type: parsed.type };
    const duplicate = findSameMylist(next.url, next.type, args.url);
    if (duplicate) throw new Error(`変更後の URL は、「${duplicate.myListName}」としてすでに登録されています`);
    library.myListDao.updateSource(AccountManager.key, args.url, next);
    return { url: next.url, type: next.type };
  });

  ipcMain.handle(IpcChannel.MYLIST_CREATE_SERVER, async (_e, args: { name: string; isPublic: boolean }) => {
    const name = args.name.trim();
    if (!name) throw new Error('マイリスト名を入力してください');
    if (!(await NicoContext.get().isLoggedIn())) throw new Error('ログインすると新しいマイリストを作成できます');
    const id = await MyListClient.createMylist(name, args.isPublic === true);
    const ml: import('@shared/types').MyList = {
      myListUrl: mylistUrl(id),
      myListName: name,
      type: RssType.MY_LIST,
      isDir: false,
      unPlayVideoCount: 0,
      myListVideoIds: {}
    };
    library.myListDao.upsert(AccountManager.key, ml);
    return ml;
  });

  ipcMain.handle(IpcChannel.MYLIST_DELETE_SERVER, async (_e, args: { url: string }) => {
    const id = await ownMylistId(args.url);
    if (!id) throw new Error('自分のマイリストではないため、ニコニコから削除できません');
    await MyListClient.deleteMylist(id);
    // ニコニコ側を消せたら RE の登録も外す (先に外すと、失敗したときに登録だけ消えてしまう)
    library.myListDao.remove(AccountManager.key, args.url);
    return true;
  });

  ipcMain.handle(IpcChannel.MYLIST_OWN_IDS, async () => {
    if (!(await NicoContext.get().isLoggedIn())) return [];
    return [...(await MyListClient.fetchOwnMylistIds())];
  });

  ipcMain.handle(IpcChannel.MYLIST_SERVER_ADD_ITEM, async (_e, args: { url: string; videoId: string }) => {
    const id = await ownMylistId(args.url);
    if (!id) throw new Error('自分のマイリストではないため、動画を追加できません');
    const account = AccountManager.key;
    await MyListClient.addItem(id, args.videoId);
    library.myListDao.addVideoIds(account, args.url, [args.videoId]);
    return true;
  });

  ipcMain.handle(IpcChannel.MYLIST_SERVER_REMOVE_ITEM, async (_e, args: { url: string; itemIds: number[]; videoIds?: string[] }) => {
    const id = await ownMylistId(args.url);
    if (!id) throw new Error('自分のマイリストではないため、動画を削除できません');
    const account = AccountManager.key;
    await MyListClient.removeItems(id, args.itemIds);
    if (args.videoIds) library.myListDao.removeVideoIds(account, args.url, args.videoIds);
    return true;
  });

  ipcMain.handle(
    IpcChannel.MYLIST_MOVE,
    (_e, args: { url: string; parentUrl: string | null }) => {
      library.myListDao.move(AccountManager.key, args.url, args.parentUrl);
      return true;
    }
  );

  ipcMain.handle(
    IpcChannel.MYLIST_UPDATE_ICON,
    (_e, args: { url: string; icon: string | null }) => {
      library.myListDao.updateIcon(AccountManager.key, args.url, args.icon);
      return true;
    }
  );

  ipcMain.handle(
    IpcChannel.MYLIST_RENEW,
    async (_e, args: string | { url: string; type?: RssTypeValue }) => {
      const mylistUrl = typeof args === 'string' ? args : args.url;
      const type = typeof args === 'string' ? undefined : args.type;
      const account = AccountManager.key;
      const items = await fetchAllMylistLikeItems(mylistUrl, type ?? 'mylist');
      library.myListDao.setVideoIds(account, mylistUrl, items.map((it) => it.videoId));
      return items;
    }
  );

  /** 中の動画を裏で取り直しているマイリスト */
  const refreshingIds = new Set<string>();
  ipcMain.handle(
    IpcChannel.MYLIST_FETCH_PAGE,
    async (_e, args: { url: string; type?: RssTypeValue; page: number; pageSize?: number; cacheImages?: boolean }) => {
      const account = AccountManager.key;
      const res = await fetchMylistLikeItems(args.url, args.type ?? 'mylist', args.page, args.pageSize ?? 100, args.cacheImages ?? true);
      const ids = res.items.map((it) => it.videoId);
      // 1 ページに収まったと分かるときだけ全件とみなす。視聴できない動画は items に入らないため、
      // ids の数は total より少ないことがある。チャンネルは 1 ページの件数が決まっていて、total を読み取れない (0) こともある
      const fitsInPage =
        res.total === ids.length ||
        (args.type !== RssType.CHANNEL && res.total > 0 && res.total <= (args.pageSize ?? 100));
      if (args.page === 1 && fitsInPage) library.myListDao.setVideoIds(account, args.url, ids);
      else library.myListDao.addVideoIds(account, args.url, ids);
      // 覚えている数が今の件数より多ければ、マイリストから消えた動画が混ざっている。全件を取り直して、未再生の件数を合わせる
      const known = library.myListDao.videoIds(account, args.url)?.length ?? 0;
      if (res.total > 0 && known > res.total && !refreshingIds.has(args.url)) {
        refreshingIds.add(args.url);
        void fetchAllMylistLikeItems(args.url, args.type ?? 'mylist')
          .then((all) => library.myListDao.setVideoIds(account, args.url, all.map((it) => it.videoId)))
          .catch((e) => log.warn('could not refresh the videos of the mylist:', args.url, e))
          .finally(() => refreshingIds.delete(args.url));
      }
      return res;
    }
  );

  ipcMain.handle(IpcChannel.MYLIST_FETCH_ACCOUNT, async () => {
    // 同期中のプレイリストのマイリストは、普通のマイリストとして出さない
    const linked = new Set(
      library.playlistDao.list(AccountManager.key).flatMap((p) => (p.serverMylistId ? [p.serverMylistId] : []))
    );
    return MyListClient.fetchAccountMylists(linked);
  });

  ipcMain.handle(
    IpcChannel.MYLIST_FETCH_INFO,
    async (_e, args: string | { url: string; type?: RssTypeValue }) => {
      const url = typeof args === 'string' ? args : args.url;
      const type = typeof args === 'string' ? undefined : args.type;
      return fetchMylistLikeName(url, type ?? 'mylist').then((name) => (name ? { name } : null));
    }
  );

  ipcMain.handle(IpcChannel.SERIES_FETCH, async (_e, seriesId: string, currentVideoId?: string, requestedPage?: number) => {
    const account = AccountManager.key;
    const res = await SeriesClient.fetchPage(seriesId, requestedPage, currentVideoId);
    const id = SeriesClient.extractSeriesId(seriesId);
    if (id) {
      const ids = res.items.map((it) => it.videoId);
      if (res.totalPages === 1) library.myListDao.setVideoIds(account, seriesUrl(id), ids);
      else library.myListDao.addVideoIds(account, seriesUrl(id), ids);
    }
    return res;
  });

  ipcMain.handle(IpcChannel.SERIES_FETCH_ALL, async (_e, seriesId: string) => {
    const account = AccountManager.key;
    const res = await SeriesClient.fetchAllVideos(seriesId);
    const id = SeriesClient.extractSeriesId(seriesId);
    if (id) library.myListDao.setVideoIds(account, seriesUrl(id), res.items.map((it) => it.videoId));
    return res;
  });

  ipcMain.handle(IpcChannel.VIDEO_GET_RELATED, async (_e, videoId: string) => {
    const ctx = NicoContext.get();
    interface RecommendContent {
      id: string;
      title?: string;
      shortDescription?: string;
      thumbnail?: { url?: string; listingUrl?: string; middleUrl?: string };
      duration?: number;
      registeredAt?: string;
      count?: { view?: number; comment?: number; mylist?: number; like?: number };
      isChannelVideo?: boolean;
    }
    interface RecommendItem {
      contentType?: string;
      content?: RecommendContent;
    }
    interface RecommendRes {
      meta?: { status?: number };
      data?: { items?: RecommendItem[] };
    }
    const url = NicoEndpoint.recommend(videoId);
    log.verbose('fetch related videos:', url);
    const res = await ctx.http.getJson<RecommendRes>(url);
    if (res.meta?.status && res.meta.status >= 400) {
      throw new Error(`関連動画を取得できませんでした: status=${res.meta.status}`);
    }
    const toLength = (sec: number): string => {
      const h = Math.floor(sec / 3600);
      const mm = Math.floor((sec % 3600) / 60);
      const ss = sec % 60;
      return h > 0
        ? `${h}:${String(mm).padStart(2, '0')}:${String(ss).padStart(2, '0')}`
        : `${mm}:${String(ss).padStart(2, '0')}`;
    };
    return (res.data?.items ?? [])
      .filter((i): i is Required<Pick<RecommendItem, 'content'>> & RecommendItem =>
        i.contentType === 'video' && !!i.content)
      .map((i) => ({
        videoId: i.content.id,
        title: i.content.title ?? '',
        description: i.content.shortDescription ?? '',
        thumbnailUrl: i.content.thumbnail?.listingUrl ?? i.content.thumbnail?.url ?? '',
        length: toLength(i.content.duration ?? 0),
        pubDate: i.content.registeredAt ?? new Date().toISOString(),
        viewCount: i.content.count?.view ?? 0,
        commentCount: i.content.count?.comment ?? 0,
        mylistCount: i.content.count?.mylist ?? 0,
        likeCount: i.content.count?.like ?? 0,
        isChannelVideo: i.content.isChannelVideo ?? false
      }));
  });

  ipcMain.handle(IpcChannel.MYLIST_ADD_VIDEO_DEFLIST, async (_e, videoId: string) => {
    const ctx = NicoContext.get();
    await ctx.http.postJson(
      NicoEndpoint.watchLater(),
      { watchId: videoId },
      { headers: { 'X-Frontend-Id': NicoHeaders.X_FRONTEND_ID, 'X-Frontend-Version': NicoHeaders.X_FRONTEND_VERSION, 'X-Request-With': NicoApi.WWW_BASE } }
    );
    return true;
  });

  // あとで見る: サーバーを正とし、ローカルには保存しない
  ipcMain.handle(IpcChannel.WATCH_LATER_FETCH, async () => {
    return MyListClient.fetchWatchLater();
  });

  ipcMain.handle(IpcChannel.WATCH_LATER_REMOVE, async (_e, args: { itemIds: number[] }) => {
    await MyListClient.removeWatchLater(args.itemIds);
    return true;
  });

  // --- 検索 ---
  ipcMain.handle(IpcChannel.SEARCH_EXECUTE, async (_e, opts: SearchOptions) => {
    return SearchClient.search(opts, opts.api ?? getConfigStore().get('searchApi'));
  });

  ipcMain.handle(IpcChannel.SEARCH_SAVED_LIST, () => {
    return library.searchDao.list();
  });

  ipcMain.handle(IpcChannel.SEARCH_SAVED_ADD, (_e, item) => {
    library.searchDao.upsert(item);
    return true;
  });

  ipcMain.handle(IpcChannel.SEARCH_SAVED_REMOVE, (_e, id: string) => {
    library.searchDao.remove(id);
    return true;
  });

  ipcMain.handle(
    IpcChannel.SEARCH_SAVED_MOVE,
    (_e, args: { id: string; parentId: string | null }) => {
      library.searchDao.move(args.id, args.parentId ?? null);
      return true;
    }
  );

  // --- 入力欄の履歴 (保存のON/OFFは設定。OFF中は追加せず、候補も返さない) ---
  const dao = library.inputHistoryDao;
  const cfg = getConfigStore();
  ipcMain.handle(IpcChannel.INPUT_HISTORY_SEARCH_LIST, () =>
    cfg.get('saveSearchHistory') ? dao.listSearch() : []
  );
  ipcMain.handle(IpcChannel.INPUT_HISTORY_SEARCH_ADD, (_e, word: string) => {
    if (cfg.get('saveSearchHistory') && typeof word === 'string' && word.trim()) dao.addSearch(word.trim());
  });
  ipcMain.handle(IpcChannel.INPUT_HISTORY_SEARCH_CLEAR, () => dao.clearSearch());
  ipcMain.handle(IpcChannel.INPUT_HISTORY_MYLIST_LIST, () =>
    cfg.get('saveMyListHistory') ? dao.listMyList(AccountManager.key) : []
  );
  ipcMain.handle(IpcChannel.INPUT_HISTORY_MYLIST_ADD, (_e, entry: { name: string; url: string }) => {
    if (cfg.get('saveMyListHistory') && entry?.url) dao.addMyList(AccountManager.key, { name: entry.name || entry.url, url: entry.url });
  });
  ipcMain.handle(IpcChannel.INPUT_HISTORY_MYLIST_CLEAR, () => dao.clearMyList(AccountManager.key));

  // --- ランキング ---
  ipcMain.handle(
    IpcChannel.RANKING_FETCH,
    async (_e, opts: { genre: string; term: 'hour' | '24h' | 'week' | 'month' | 'total'; tag?: string }) => {
      const hideSensitiveContents = getConfigStore().get('hideSensitiveContents');
      return RankingClient.fetch(opts.genre, opts.term, opts.tag, hideSensitiveContents);
    }
  );

  ipcMain.handle(IpcChannel.RANKING_GENRES, async () => {
    return RankingClient.fetchGenres();
  });

  // --- フォロー中フィード ---
  ipcMain.handle(
    IpcChannel.FOLLOW_FEED,
    async (_e, opts?: { limit?: number; untilId?: string; pageNum?: number; userId?: string; userNickname?: string; userIconUrl?: string }) => {
      const { FollowFeedClient } = await import('../../nicovideo/follow/FollowFeedClient');
      const user = opts?.userId
        ? { id: opts.userId, nickname: opts.userNickname ?? opts.userId, iconUrl: opts.userIconUrl ?? '' }
        : undefined;
      return FollowFeedClient.fetchFeed(opts?.limit ?? 32, opts?.untilId, user, opts?.pageNum ?? 1);
    }
  );

  ipcMain.handle(IpcChannel.FOLLOW_PROBE, async () => {
    const { FollowFeedClient } = await import('../../nicovideo/follow/FollowFeedClient');
    return FollowFeedClient.probeEndpoints();
  });

  ipcMain.handle(IpcChannel.FOLLOW_USERS, async () => {
    const { FollowFeedClient } = await import('../../nicovideo/follow/FollowFeedClient');
    return FollowFeedClient.fetchUsers();
  });

  ipcMain.handle(IpcChannel.FOLLOW_CHANNELS, async () => {
    const { FollowFeedClient } = await import('../../nicovideo/follow/FollowFeedClient');
    return FollowFeedClient.fetchChannels();
  });

  // ユーザー情報取得 (nvapi /v1/users/{userId})。
  // 結果はプロセス内メモリにキャッシュする。退会・削除済みユーザーは何度呼んでも404が返り続けるため、404 も (null として) 残す。
  // 通信エラーなどの一時的な失敗は、しばらくしたら取り直せるよう短い間だけ残す。
  const USER_INFO_RETRY_MS = 60_000;
  interface CachedUserInfo { nickname: string; iconUrl: string }
  const userInfoCache = new Map<string, CachedUserInfo | null>();
  const userInfoRetryAt = new Map<string, number>();

  async function fetchUserInfoCached(userId: string | number): Promise<CachedUserInfo | null> {
    const key = String(userId);
    if (userInfoCache.has(key)) return userInfoCache.get(key) ?? null;
    if (Date.now() < (userInfoRetryAt.get(key) ?? 0)) return null;
    let result: CachedUserInfo | null = null;
    try {
      const ctx = NicoContext.get();
      const url = NicoEndpoint.user(key);
      interface UserRes {
        meta?: { status?: number };
        data?: { user?: { nickname?: string; icons?: { small?: string; large?: string } } };
      }
      const res = await ctx.http.getJson<UserRes>(url, { timeoutMs: 8000 });
      const user = res.data?.user;
      if (user) {
        let iconUrl = user.icons?.small ?? '';
        if (iconUrl && ImageCache.isEnabled()) {
          iconUrl = ImageCache.cacheUrlList([iconUrl], ctx.http)[0];
        }
        result = { nickname: user.nickname ?? '', iconUrl };
      }
    } catch (e) {
      if (!(e instanceof NicoApiError && e.httpStatus === 404)) {
        userInfoRetryAt.set(key, Date.now() + USER_INFO_RETRY_MS);
        return null;
      }
    }
    userInfoRetryAt.delete(key);
    userInfoCache.set(key, result);
    return result;
  }

  ipcMain.handle(IpcChannel.USER_ICON_FETCH, async (_e, userId: string | number) => {
    const info = await fetchUserInfoCached(userId);
    return info?.iconUrl ?? null;
  });

  ipcMain.handle(IpcChannel.USER_INFO_FETCH, async (_e, userId: string | number) => {
    return fetchUserInfoCached(userId);
  });

  ipcMain.handle(IpcChannel.USER_MYLISTS_FETCH, async (_e, userId: string) => {
    return MyListClient.fetchByUserId(userId);
  });

  ipcMain.handle(IpcChannel.USER_SERIES_FETCH, async (_e, userId: string) => {
    const ctx = NicoContext.get();
    const url = NicoEndpoint.userSeries(userId);
    interface NvApiUserSeriesResponse {
      meta?: { status?: number };
      data?: {
        items?: Array<{
          id: number | string;
          title: string;
          isListed?: boolean;
          itemsCount?: number;
          thumbnailUrl?: string;
        }>;
      };
    }
    const res = await ctx.http.getJson<NvApiUserSeriesResponse>(url);
    const status = res.meta?.status;
    if (status && status >= 400) {
      throw new Error(`ユーザーシリーズ一覧の取得に失敗: status=${status}`);
    }
    const raw = (res.data?.items ?? []).filter((s) => s.isListed !== false);
    let items = raw.map((s) => ({
      id: String(s.id),
      title: s.title,
      itemsCount: s.itemsCount ?? 0,
      thumbnailUrl: s.thumbnailUrl ?? ''
    }));
    if (ImageCache.isEnabled()) {
      const urls = ImageCache.cacheUrlList(items.map((i) => i.thumbnailUrl), ctx.http);
      items = items.map((i, idx) => ({ ...i, thumbnailUrl: urls[idx] }));
    }
    return items;
  });
}
