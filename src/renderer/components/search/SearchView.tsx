import { useEffect, useMemo, useRef, useState } from 'react';
import type {
  SearchItem,
  SearchResponse,
  SearchResultItem,
  NNDDRESearchTypeValue,
  NNDDRESearchSortTypeValue
} from '@shared/types';
import { NNDDRESearchType, NNDDRESearchSortType } from '@shared/types';
import { VideoCard } from '../common/VideoCard';
import { ErrorNotice } from '../common/ErrorNotice';
import { VirtualizedItemList } from '../common/VirtualizedItemList';
import { ContinuousPlayButton } from '../common/ContinuousPlayButton';
import { BulkDownloadButton } from '../common/BulkDownloadButton';
import { SelectableCard } from '../common/SelectableCard';
import { ThumbScaleSlider } from '../common/ThumbScaleSlider';
import { useAppStore } from '@renderer/store/useAppStore';
import { toUserFriendlyErrorMessage } from '@shared/utils/errorMessage';
import { useWatchedIds } from '@renderer/hooks/useWatchedIds';
import { useListSelection, useSelectionKeys } from '@renderer/hooks/useListSelection';
import { useLibraryCheck } from '@renderer/hooks/useLibraryCheck';
import { extractLiveIdFromInput } from '@shared/utils/liveId';
import { extractVideoIdFromSearchWord } from '@shared/utils/videoId';
import type { DownloadKind } from '@shared/types/download';
import { enqueueDownload } from '../../util/enqueueDownload';
import { useSearchHistory } from '@renderer/hooks/useInputHistory';
import { SavedSearchSidebar } from './SavedSearchSidebar';
import { SEARCH_SORT_OPTIONS } from './searchOptions';
import { isPlainKey } from '@renderer/util/keyboard';
import { openVideo } from '@renderer/util/openPlayer';

/**
 * 検索タブ。
 * ①ページネーション ②グリッド/リスト切替 ③contentViewMode設定参照
 */
const SESSION_KEY = 'nndd:search:state';
const LIMIT = 32;
const EXCLUDE_PAID_KEY = 'nndd:search:excludePaid';

type DisplayMode = 'grid' | 'list';

interface SearchCondition {
  word: string;
  type: NNDDRESearchTypeValue;
  sortType: NNDDRESearchSortTypeValue;
}

interface PersistedState {
  word: string;
  type: NNDDRESearchTypeValue;
  sortType: NNDDRESearchSortTypeValue;
  results: SearchResultItem[];
  total: number;
  page: number;
  /** 表示中の結果が除外ありの検索か */
  appliedExclude?: boolean;
  excludedCount?: number;
  /** pageStarts[n] = n+1 ページ目の取得開始位置 (除外ありだとページごとに変わる) */
  pageStarts?: number[];
  /** 表示中の結果を取得したときの検索条件 (入力欄は検索後に書き換えられていることがある) */
  applied?: SearchCondition | null;
  /** 表示中の結果が、スナップショット検索につながらず nvapi で検索し直したものか */
  fellBack?: boolean;
}

function loadPersistedState(): PersistedState | null {
  try {
    const raw = sessionStorage.getItem(SESSION_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as PersistedState;
    parsed.results = parsed.results.map((r) => ({
      ...r,
      registeredAt: r.registeredAt ? new Date(r.registeredAt) : r.registeredAt
    }));
    return parsed;
  } catch {
    return null;
  }
}

export function SearchView(): JSX.Element {
  const persisted = loadPersistedState();
  const [word, setWord] = useState(persisted?.word ?? '');
  const [type, setType] = useState<NNDDRESearchTypeValue>(
    persisted?.type ?? NNDDRESearchType.KEYWORD
  );
  const [sortType, setSortType] = useState<NNDDRESearchSortTypeValue>(
    persisted?.sortType ?? NNDDRESearchSortType.VIEW_COUNT_DESC
  );
  const [results, setResults] = useState<SearchResultItem[]>(persisted?.results ?? []);
  const [total, setTotal] = useState(persisted?.total ?? 0);
  const [page, setPage] = useState(persisted?.page ?? 1);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [savedSearches, setSavedSearches] = useState<SearchItem[]>([]);
  const { downloadedIds, checkDownloaded } = useLibraryCheck();
  // タブは一度開くとマウントされたままなので、表示されるたびに検索APIの設定を読み直す
  const isActiveTab = useAppStore((s) => s.activeTab === 'search');
  const [searchApi, setSearchApi] = useState<'snapshot' | 'nvapi'>('snapshot');
  useEffect(() => {
    if (!isActiveTab) return;
    void window.nndd
      .invoke<'snapshot' | 'nvapi'>(window.nndd.channels.CONFIG_GET, 'searchApi')
      .then((v) => setSearchApi(v === 'nvapi' ? 'nvapi' : 'snapshot'));
  }, [isActiveTab]);
  const [excludePaid, setExcludePaid] = useState(() => localStorage.getItem(EXCLUDE_PAID_KEY) === '1');
  const [appliedExclude, setAppliedExclude] = useState(persisted?.appliedExclude ?? false);
  const [excludedCount, setExcludedCount] = useState(persisted?.excludedCount ?? 0);
  const [applied, setApplied] = useState<SearchCondition | null>(
    persisted?.applied ??
      (persisted && persisted.total > 0
        ? { word: persisted.word.trim(), type: persisted.type, sortType: persisted.sortType }
        : null)
  );
  const [pageStarts, setPageStarts] = useState<number[]>(persisted?.pageStarts ?? [0]);
  const [fellBack, setFellBack] = useState(persisted?.fellBack ?? false);
  const videoIds = useMemo(() => results.map((r) => r.videoId), [results]);
  const watchedIds = useWatchedIds(videoIds);
  const selection = useListSelection(videoIds);
  useSelectionKeys(isActiveTab, selection);
  const scrollRef = useRef<HTMLDivElement>(null);
  const [saveName, setSaveName] = useState('');
  const globalMode = useAppStore((s) => s.contentViewMode);
  const [displayMode, setDisplayMode] = useState<DisplayMode>(globalMode as DisplayMode);
  const setActiveTab = useAppStore((s) => s.setActiveTab);
  const setPendingSettingsTab = useAppStore((s) => s.setPendingSettingsTab);
  const setPendingMylistId = useAppStore((s) => s.setPendingMylistId);
  const setPendingSeriesId = useAppStore((s) => s.setPendingSeriesId);
  const setPendingLiveSearch = useAppStore((s) => s.setPendingLiveSearch);
  const setPendingFollowUser = useAppStore((s) => s.setPendingFollowUser);
  const setPendingChannelId = useAppStore((s) => s.setPendingChannelId);
  const pendingSearchTag = useAppStore((s) => s.pendingSearchTag);
  const setPendingSearchTag = useAppStore((s) => s.setPendingSearchTag);
  const showToast = useAppStore((s) => s.showToast);
  const { history: searchHistory, addHistory: addSearchHistory } = useSearchHistory();

  // グローバル設定変更を即時反映
  useEffect(() => { setDisplayMode(globalMode as DisplayMode); }, [globalMode]);

  // sessionStorage に保存
  useEffect(() => {
    const state: PersistedState = {
      word, type, sortType, results, total, page, appliedExclude, excludedCount, pageStarts, applied, fellBack
    };
    try {
      sessionStorage.setItem(SESSION_KEY, JSON.stringify(state));
    } catch { /* ignore */ }
  }, [word, type, sortType, results, total, page, appliedExclude, excludedCount, pageStarts, applied, fellBack]);

  /** 検索結果を画面の状態へ反映する */
  const applyResponse = (r: SearchResponse, targetPage: number, exclude: boolean, cond: SearchCondition): void => {
    setApplied(cond);
    // 2ページ目以降は切り替え先の API を続けて使うので、切り替えたことの表示も続ける
    setFellBack((prev) => (targetPage === 1 ? r.fellBack === true : prev));
    selection.clear();
    setResults(r.items);
    setTotal(r.totalCount);
    setPage(targetPage);
    setAppliedExclude(exclude);
    setExcludedCount(r.excludedCount);
    setPageStarts((prev) => [...(targetPage === 1 ? [0] : prev.slice(0, targetPage)), r.nextOffset]);
    void checkDownloaded(r.items.map((i) => i.videoId));
  };

  const reloadSaved = (): void => {
    window.nndd
      .invoke<SearchItem[]>(window.nndd.channels.SEARCH_SAVED_LIST)
      .then(setSavedSearches);
  };

  useEffect(reloadSaved, []);

  // 検索実行 (handleSearch / プレイヤーからのタグ検索 共通) の連番。
  // 検索中に Enter・保存済み検索・タグ検索で次の検索を始めた場合、最後に投げた検索の結果だけを反映する
  const searchSeqRef = useRef(0);
  /** 最後に投げた検索の条件 (結果が届く前に除外を切り替えたときに引き継ぐ) */
  const requestedRef = useRef<SearchCondition | null>(null);

  // プレイヤーからのタグ検索
  useEffect(() => {
    if (!pendingSearchTag) return;
    const tag = pendingSearchTag;
    setPendingSearchTag(null);
    setWord(tag);
    setType(NNDDRESearchType.TAG);
    setPage(1);
    const cond: SearchCondition = { word: tag, type: NNDDRESearchType.TAG, sortType };
    requestedRef.current = cond;
    const seq = ++searchSeqRef.current;
    setLoading(true);
    setError(null);
    window.nndd
      .invoke<SearchResponse>(
        window.nndd.channels.SEARCH_EXECUTE,
        { ...cond, offset: 0, limit: LIMIT, excludePaid }
      )
      .then((r) => {
        if (seq !== searchSeqRef.current) return;
        applyResponse(r, 1, excludePaid, cond);
      })
      .catch((e) => {
        if (seq === searchSeqRef.current) setError(toUserFriendlyErrorMessage(e));
      })
      .finally(() => {
        if (seq === searchSeqRef.current) setLoading(false);
      });
  // eslint-disable-next-line react-hooks/exhaustive-deps -- pendingSearchTag が来た時だけ検索し、ソート順等の変更では再検索しない
  }, [pendingSearchTag]);

  /** マイリスト/シリーズ/生放送のURL・IDを検出してそのタブへ遷移 */
  const handleNavigate = (input: string): boolean => {
    const ml = input.match(/nicovideo\.jp(?:\/user\/\d+)?\/mylist\/(\d+)/) ||
               input.match(/^mylist\/(\d+)$/i);
    if (ml) {
      setActiveTab('mylist');
      setPendingMylistId(ml[1]);
      return true;
    }
    const sr = input.match(/nicovideo\.jp(?:\/user\/\d+)?\/series\/(\d+)/) ||
               input.match(/^series\/(\d+)$/i);
    if (sr) {
      setActiveTab('mylist');
      setPendingSeriesId(sr[1]);
      return true;
    }
    const liveId = extractLiveIdFromInput(input);
    if (liveId) {
      setActiveTab('live');
      setPendingLiveSearch(liveId);
      return true;
    }
    return false;
  };

  const handleSearch = async (
    targetPage = 1,
    overrides?: SearchCondition,
    // 除外チェックの切り替えによる再検索 (画面遷移・履歴追加・自動再生はしない)
    toggledExclude?: boolean
  ): Promise<void> => {
    const toggled = toggledExclude !== undefined;
    const exclude = toggledExclude ?? (targetPage === 1 ? excludePaid : appliedExclude);
    // ページ送りと除外の切り替えは、入力欄ではなく表示中の結果 (検索中ならその検索) の条件で続ける
    const continued = toggled && loading ? requestedRef.current : toggled || targetPage > 1 ? applied : null;
    const base = overrides ?? continued ?? { word, type, sortType };
    const trimmed = base.word.trim();
    if (!trimmed) return;
    // マイリスト/シリーズURLならナビゲーション
    if (targetPage === 1 && !toggled && handleNavigate(trimmed)) return;
    if (targetPage === 1 && !toggled) void addSearchHistory(trimmed);
    const cond: SearchCondition = { ...base, word: trimmed };
    requestedRef.current = cond;
    const seq = ++searchSeqRef.current;
    setLoading(true);
    setError(null);
    try {
      const r = await window.nndd.invoke<SearchResponse>(window.nndd.channels.SEARCH_EXECUTE, {
        ...cond,
        offset: targetPage === 1 ? 0 : pageStarts[targetPage - 1] ?? (targetPage - 1) * LIMIT,
        limit: LIMIT,
        excludePaid: exclude,
        api: targetPage > 1 && fellBack ? 'nvapi' : undefined
      });
      if (seq !== searchSeqRef.current) return;
      applyResponse(r, targetPage, exclude, cond);
      scrollRef.current?.scrollTo({ top: 0 });
      // 動画ID/URL を入力した検索で1件だけ見つかった場合は自動で再生する
      if (targetPage === 1 && !toggled && r.items.length === 1 && extractVideoIdFromSearchWord(trimmed)) {
        handlePlay(r.items[0].videoId);
      }
    } catch (e) {
      if (seq === searchSeqRef.current) setError(toUserFriendlyErrorMessage(e));
    } finally {
      if (seq === searchSeqRef.current) setLoading(false);
    }
  };

  // 検索結果には投稿者ID以外(ニックネーム・アイコン)が含まれないため、表示後に個別補完する
  useEffect(() => {
    const targetIds = Array.from(new Set(
      results
        .filter((r) => r.author?.id && !r.author.iconUrl)
        .map((r) => r.author!.id)
    ));
    if (targetIds.length === 0) return;
    let cancelled = false;
    Promise.all(
      targetIds.map((id) =>
        window.nndd
          .invoke<{ nickname: string; iconUrl: string } | null>(window.nndd.channels.USER_INFO_FETCH, id)
          .then((info) => [id, info] as const)
          .catch(() => [id, null] as const)
      )
    ).then((pairs) => {
      if (cancelled) return;
      const infoMap = new Map(
        pairs.filter((p): p is [string, { nickname: string; iconUrl: string }] => p[1] !== null)
      );
      if (infoMap.size === 0) return;
      setResults((prev) => {
        let changed = false;
        const next = prev.map((r) => {
          const info = r.author?.id ? infoMap.get(r.author.id) : undefined;
          if (!info || (r.author!.nickname === info.nickname && r.author!.iconUrl === info.iconUrl)) return r;
          changed = true;
          return { ...r, author: { ...r.author!, nickname: info.nickname, iconUrl: info.iconUrl } };
        });
        // アイコンの無いユーザーは補完しても対象に残る。変わらないなら一覧を作り直さず、取得を繰り返さない
        return changed ? next : prev;
      });
    });
    return () => { cancelled = true; };
  }, [results]);

  const handlePlay = (videoId: string): void => {
    openVideo({ videoId });
  };

  const handlePlayAudioOnly = (videoId: string): void => {
    openVideo({ videoId, audioOnly: true });
  };

  const handleUserPage = (userId: string): void => {
    if (userId.startsWith('ch')) {
      setPendingChannelId(userId);
      setActiveTab('mylist');
      return;
    }
    const author = results.find((r) => r.author?.id === userId)?.author;
    setPendingFollowUser({
      id: userId,
      nickname: author?.nickname ?? '',
      iconUrl: author?.iconUrl ?? '',
    });
    setActiveTab('follow');
  };

  const handleDownload = (videoId: string, kind?: DownloadKind): void => {
    void enqueueDownload(videoId, downloadedIds.has(videoId), kind).then(showToast);
  };

  const handleSave = async (): Promise<void> => {
    if (!saveName.trim() || !word.trim()) return;
    const item: SearchItem = {
      id: crypto.randomUUID(),
      name: saveName.trim(),
      word: word.trim(),
      type,
      sortType
    };
    await window.nndd.invoke(window.nndd.channels.SEARCH_SAVED_ADD, item);
    setSaveName('');
    reloadSaved();
  };

  const handleLoadSaved = (s: SearchItem): void => {
    setWord(s.word);
    setType(s.type);
    setSortType(s.sortType);
  };

  const handleLoadSavedAndSearch = (s: SearchItem): void => {
    setWord(s.word);
    setType(s.type);
    setSortType(s.sortType);
    handleSearch(1, { word: s.word, type: s.type, sortType: s.sortType });
  };

  // 除外ありだと総ページ数は分からないので、次のページの開始位置が総件数の手前かで判断する
  const totalPages = total > 0 ? Math.ceil(total / LIMIT) : 0;
  const hasNext = appliedExclude ? (pageStarts[page] ?? total) < total : page < totalPages;

  return (
    <div className="h-full flex">
      {/* 左: 保存検索 */}
      <SavedSearchSidebar
        items={savedSearches}
        onLoad={handleLoadSaved}
        onLoadAndSearch={handleLoadSavedAndSearch}
        onChanged={reloadSaved}
      />

      {/* 右: 検索フォーム + 結果 */}
      <main className="flex-1 flex flex-col">
        <div className="p-2 border-b border-nndd-border bg-nndd-panel grid grid-cols-[minmax(200px,1fr)_auto_auto_auto] gap-2">
          {/* 1段目: 検索条件 */}
          <input
            value={word}
            list="nndd-search-history"
            onChange={(e) => setWord(e.target.value)}
            onKeyDown={(e) => {
              if (isPlainKey(e, 'Enter')) handleSearch(1);
            }}
            placeholder="検索ワード / 動画・生放送・マイリストの URL または ID"
            title="動画の URL/ID は該当動画を表示、生放送・マイリスト・シリーズの URL/ID は各タブへ移動して表示します"
            className="bg-nndd-bg border border-nndd-border px-2 py-1 text-sm"
          />
          <datalist id="nndd-search-history">
            {searchHistory.map((w) => <option key={w} value={w} />)}
          </datalist>
          <select
            value={type}
            onChange={(e) => setType(e.target.value as NNDDRESearchTypeValue)}
            className="bg-nndd-bg border border-nndd-border px-2 py-1 text-sm"
          >
            <option value={NNDDRESearchType.KEYWORD}>キーワード</option>
            <option value={NNDDRESearchType.TAG}>タグ完全一致</option>
          </select>
          <select
            value={sortType}
            onChange={(e) => setSortType(e.target.value as NNDDRESearchSortTypeValue)}
            className="bg-nndd-bg border border-nndd-border px-2 py-1 text-sm"
          >
            {SEARCH_SORT_OPTIONS.map((o) => (
              <option key={o.value} value={o.value}>{o.label}</option>
            ))}
          </select>
          <button
            onClick={() => handleSearch(1)}
            disabled={loading}
            className="text-xs px-3 py-1 bg-nndd-accent text-white rounded hover:opacity-80 disabled:opacity-50"
          >
            {loading ? '検索中…' : '検索'}
          </button>

          {/* 2段目: 保存 / 除外チェック (ソート順の下) / 表示切替 */}
          <div className="flex gap-2">
            <input
              value={saveName}
              onChange={(e) => setSaveName(e.target.value)}
              placeholder="保存名"
              className="w-32 bg-nndd-bg border border-nndd-border px-2 py-1 text-sm"
            />
            <button
              onClick={handleSave}
              disabled={!saveName.trim() || !word.trim()}
              className="text-xs px-3 py-1 bg-nndd-border rounded hover:bg-nndd-accent disabled:opacity-50"
            >
              保存
            </button>
          </div>
          <label
            className="col-start-3 flex items-center gap-1 text-xs"
            title={
              searchApi === 'nvapi'
                ? 'チャンネル入会や購入が必要な動画を結果から除きます'
                : 'スナップショット検索では有料かどうかが分からないため、チャンネル動画をすべて除きます'
            }
          >
            <input
              type="checkbox"
              checked={excludePaid}
              onChange={(e) => {
                setExcludePaid(e.target.checked);
                localStorage.setItem(EXCLUDE_PAID_KEY, e.target.checked ? '1' : '0');
                // 表示中の結果があれば、新しい条件で1ページ目から取り直す
                if (total > 0 || loading) void handleSearch(1, undefined, e.target.checked);
              }}
            />
            {searchApi === 'nvapi' ? '有料チャンネルを除外' : 'チャンネル動画を除外'}
          </label>

          {/* 表示切替 */}
          <div className="justify-self-end flex items-center gap-2">
            <ThumbScaleSlider />
            <div className="flex border border-nndd-border rounded overflow-hidden">
              <button
                onClick={() => setDisplayMode('grid')}
                className={`text-xs px-2 py-1 ${displayMode === 'grid' ? 'bg-nndd-accent text-white' : 'hover:bg-nndd-border'}`}
                title="グリッド表示"
              >⊞</button>
              <button
                onClick={() => setDisplayMode('list')}
                className={`text-xs px-2 py-1 ${displayMode === 'list' ? 'bg-nndd-accent text-white' : 'hover:bg-nndd-border'}`}
                title="リスト表示"
              >☰</button>
            </div>
          </div>
        </div>

        {/* 件数 + ページネーション (固定バー) */}
        {(results.length > 0 || total > 0 || loading) && (
          <div className="shrink-0 flex items-center gap-2 px-3 py-1.5 border-b border-nndd-border bg-nndd-panel text-xs">
            <span className="text-nndd-subtext">
              {loading
                ? '検索中…'
                : total === 0
                  ? ''
                  : appliedExclude
                    ? `${results.length} 件表示 (${excludedCount}件を除外 / 除外前の全 ${total.toLocaleString()} 件)`
                    : `${total.toLocaleString()} 件中 ${(page - 1) * LIMIT + 1}–${Math.min(page * LIMIT, total)} 件表示`}
            </span>
            <ContinuousPlayButton
              disabled={loading || results.length === 0}
              onPlay={(audioOnly) => {
                if (results.length === 0) return;
                const videoIds = results.map((r) => r.videoId);
                openVideo({
                  videoId: videoIds[0],
                  searchPlaylist: videoIds,
                  searchPlaylistTitles: Object.fromEntries(results.map((r) => [r.videoId, r.title])),
                  audioOnly: audioOnly || undefined,
                });
              }}
            />
            <BulkDownloadButton
              videoIds={videoIds}
              selectedIds={selection.selectedIds}
              downloadedIds={downloadedIds}
              onClearSelection={selection.clear}
              disabled={loading}
            />
            <div className="flex items-center gap-1 ml-auto">
              <button
                onClick={() => handleSearch(page - 1)}
                disabled={loading || page <= 1}
                className="px-2 py-0.5 bg-nndd-border rounded hover:bg-nndd-accent disabled:opacity-40"
              >◀ 前</button>
              <span className="text-nndd-subtext px-2">
                {appliedExclude ? `${page} ページ` : `${page} / ${totalPages || 1}`}
              </span>
              <button
                onClick={() => handleSearch(page + 1)}
                disabled={loading || !hasNext}
                className="px-2 py-0.5 bg-nndd-border rounded hover:bg-nndd-accent disabled:opacity-40"
              >次 ▶</button>
            </div>
          </div>
        )}

        {fellBack && !loading && !error && (
          <div className="shrink-0 px-3 py-1 border-b border-nndd-border bg-nndd-panel text-xs text-nndd-subtext">
            スナップショット検索に接続できないため、nvapi で検索しました。タグは表示されません。
            <button
              onClick={() => {
                setPendingSettingsTab('nico');
                setActiveTab('settings');
              }}
              className="ml-2 underline hover:text-nndd-text"
            >
              設定を開く
            </button>
          </div>
        )}

        <div ref={scrollRef} className="flex-1 overflow-auto p-3">
          {error && (
            <ErrorNotice kind="video" className="text-sm mb-3">エラー: {error}</ErrorNotice>
          )}
          {!loading && results.length === 0 && !error && (
            <div className="text-nndd-subtext text-sm">
              {appliedExclude && total > 0
                ? '取得した範囲の動画はすべて除外されました。'
                : 'キーワードを入力して検索してください。'}
            </div>
          )}
          {results.length > 0 && (
            <VirtualizedItemList
              items={results}
              layout={displayMode}
              scrollElementRef={scrollRef}
              getKey={(r) => r.videoId}
              renderItem={(r) => (
                <SelectableCard
                  selected={selection.selectedIds.has(r.videoId)}
                  onSelect={(e) => selection.click(r.videoId, e)}
                >
                  <VideoCard
                    layout={displayMode === 'list' ? 'list' : undefined}
                    data={{
                      videoId: r.videoId,
                      title: r.title,
                      thumbnailUrl: r.thumbnailUrl,
                      length: r.length,
                      viewCount: r.viewCount,
                      commentCount: r.commentCount,
                      mylistCount: r.mylistCount,
                      likeCount: r.likeCount,
                      registeredAt: r.registeredAt,
                      isChannelVideo: r.isChannelVideo,
                      isPremiumVideo: r.isPremiumVideo,
                      authorId: r.author?.id,
                      authorNickname: r.author?.nickname,
                      authorIconUrl: r.author?.iconUrl,
                    }}
                    onPlay={handlePlay}
                    onDownload={handleDownload}
                    onPlayAudioOnly={handlePlayAudioOnly}
                    onUserPage={handleUserPage}
                    isDownloaded={downloadedIds.has(r.videoId)}
                    isWatched={watchedIds.has(r.videoId)}
                  />
                </SelectableCard>
              )}
            />
          )}
        </div>
      </main>
    </div>
  );
}


