import { useEffect, useMemo, useRef, useState } from 'react';
import type { RankingItem, RankingTermValue, RankingGenreInfo } from '@shared/types';
import { RANKING_GENRES, RANKING_TERMS } from '@shared/constants';
import { VideoCard } from '../common/VideoCard';
import { ErrorNotice } from '../common/ErrorNotice';
import { VirtualizedItemList } from '../common/VirtualizedItemList';
import { BulkDownloadButton } from '../common/BulkDownloadButton';
import { SelectableCard } from '../common/SelectableCard';
import { ThumbScaleSlider } from '../common/ThumbScaleSlider';
import { useAppStore } from '@renderer/store/useAppStore';
import { toUserFriendlyErrorMessage } from '@shared/utils/errorMessage';
import { watchUrl } from '@shared/utils/nicoUrl';
import { useWatchedIds } from '@renderer/hooks/useWatchedIds';
import { useListSelection, useSelectionKeys } from '@renderer/hooks/useListSelection';
import { useLibraryCheck } from '@renderer/hooks/useLibraryCheck';
import type { DownloadKind } from '@shared/types/download';
import { enqueueDownload } from '../../util/enqueueDownload';
import { openVideo } from '@renderer/util/openPlayer';

const ALL_TAG = '';

/**
 * ランキングタブ。
 * ジャンル/サブカテゴリ(タグ)/集計期間選択 + グリッド/リスト表示切替
 */
export function RankingView(): JSX.Element {
  const [genres, setGenres] = useState<RankingGenreInfo[]>(RANKING_GENRES);
  const [genre, setGenre] = useState(RANKING_GENRES[0]?.id ?? 'e9uj2uks');
  const [term, setTerm] = useState<RankingTermValue>('24h');
  const [tag, setTag] = useState(ALL_TAG);
  const [trendTags, setTrendTags] = useState<string[]>([]);
  const [items, setItems] = useState<RankingItem[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const { downloadedIds, checkDownloaded } = useLibraryCheck();
  const videoIds = useMemo(() => items.map((i) => i.videoId), [items]);
  const watchedIds = useWatchedIds(videoIds);
  const selection = useListSelection(videoIds);
  useSelectionKeys(useAppStore((s) => s.activeTab === 'ranking'), selection);
  const globalMode = useAppStore((s) => s.contentViewMode);
  const showToast = useAppStore((s) => s.showToast);
  const isLoggedIn = useAppStore((s) => s.isLoggedIn);
  const setActiveTab = useAppStore((s) => s.setActiveTab);
  const setPendingFollowUser = useAppStore((s) => s.setPendingFollowUser);
  const setPendingChannelId = useAppStore((s) => s.setPendingChannelId);
  const [displayMode, setDisplayMode] = useState<'grid' | 'list'>(globalMode);
  const scrollRef = useRef<HTMLDivElement>(null);

  const currentGenre = genres.find((g) => g.id === genre);

  // グローバル設定変更を即時反映
  useEffect(() => { setDisplayMode(globalMode); }, [globalMode]);

  // ジャンル一覧は起動時に本家サイトから動的取得 (失敗時は静的一覧のまま)
  useEffect(() => {
    window.nndd
      .invoke<RankingGenreInfo[]>(window.nndd.channels.RANKING_GENRES)
      .then((list) => {
        if (list && list.length > 0) setGenres(list);
      })
      .catch(() => {});
  }, []);

  // ジャンル・期間・サブカテゴリを取得中に切り替えた場合、最後に投げた取得の結果だけを反映する
  const fetchSeqRef = useRef(0);
  /** 今出している一覧の条件 (ジャンル・期間・サブカテゴリ) */
  const shownKeyRef = useRef('');
  const fetchRanking = async (): Promise<void> => {
    const seq = ++fetchSeqRef.current;
    const key = `${genre}/${term}/${tag}`;
    setLoading(true);
    setError(null);
    try {
      const res = await window.nndd.invoke<{ items: RankingItem[]; trendTags: string[]; hasNext: boolean }>(
        window.nndd.channels.RANKING_FETCH,
        { genre, term, tag: tag || undefined }
      );
      if (seq !== fetchSeqRef.current) return;
      const mapped = res.items.map((d) => ({ ...d, registeredAt: new Date(d.registeredAt) }));
      setItems(mapped);
      selection.clear();
      shownKeyRef.current = key;
      setTrendTags(res.trendTags ?? []);
      void checkDownloaded(mapped.map((d) => d.videoId));
    } catch (e) {
      if (seq !== fetchSeqRef.current) return;
      setError(toUserFriendlyErrorMessage(e));
      // 切り替えに失敗したとき、前の条件の一覧を新しい条件のものと見間違えないよう消す
      if (shownKeyRef.current !== key) setItems([]);
    } finally {
      if (seq === fetchSeqRef.current) {
        setLoading(false);
        requestAnimationFrame(() => scrollRef.current?.scrollTo({ top: 0 }));
      }
    }
  };

  /** ジャンルを切り替える。サブカテゴリの選択は同時に戻す (別々に変えると、取得が2回走る) */
  const changeGenre = (id: string): void => {
    setGenre(id);
    setTag(ALL_TAG);
    setTrendTags([]);
  };

  useEffect(() => {
    fetchRanking();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- fetchRanking は毎回作り直されるため、条件の変化時だけ取得する
  }, [genre, term, tag, isLoggedIn]);

  const handlePlay = (videoId: string): void => {
    openVideo({ videoId });
  };
  const handleDownload = (videoId: string, kind?: DownloadKind): void => {
    void enqueueDownload(videoId, downloadedIds.has(videoId), kind).then(showToast);
  };
  const handleNiconico = (videoId: string): void => {
    window.nndd.invoke(window.nndd.channels.SYS_OPEN_PATH, watchUrl(videoId));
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
    const author = items.find((r) => r.authorId === userId);
    setPendingFollowUser({
      id: userId,
      nickname: author?.authorNickname ?? '',
      iconUrl: author?.authorIconUrl ?? '',
    });
    setActiveTab('follow');
  };

  return (
    <div className="h-full flex flex-col">
      <div className="flex items-center gap-2 p-2 border-b border-nndd-border bg-nndd-panel flex-wrap">
        <select
          value={genre}
          onChange={(e) => changeGenre(e.target.value)}
          className="bg-nndd-bg border border-nndd-border px-2 py-1 text-sm"
        >
          {genres.map((g) => (
            <option key={g.id} value={g.id}>{g.name}</option>
          ))}
        </select>
        {currentGenre?.hasTags && (
          <select
            value={tag}
            onChange={(e) => setTag(e.target.value)}
            className="bg-nndd-bg border border-nndd-border px-2 py-1 text-sm"
          >
            <option value={ALL_TAG}>すべて</option>
            {trendTags.map((t) => (
              <option key={t} value={t}>{t}</option>
            ))}
          </select>
        )}
        <div className="flex gap-1">
          {RANKING_TERMS.map((t) => (
            <button
              key={t.id}
              onClick={() => setTerm(t.id)}
              className={[
                'text-xs px-3 py-1 rounded',
                term === t.id ? 'bg-nndd-accent text-white' : 'bg-nndd-border hover:bg-nndd-accent/70'
              ].join(' ')}
            >
              {t.name}
            </button>
          ))}
        </div>
        <button
          onClick={fetchRanking}
          disabled={loading}
          className="text-xs px-3 py-1 bg-nndd-border rounded hover:bg-nndd-accent disabled:opacity-50"
        >
          更新
        </button>
        <span className="text-xs text-nndd-subtext">{items.length} 件</span>
        <BulkDownloadButton
          videoIds={videoIds}
          selectedIds={selection.selectedIds}
          downloadedIds={downloadedIds}
          onClearSelection={selection.clear}
          disabled={loading}
        />
        <span className="ml-auto" />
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

      <div ref={scrollRef} className="flex-1 overflow-auto p-3">
        {error && <ErrorNotice kind="video" className="text-sm mb-3">エラー: {error}</ErrorNotice>}
        {loading && <div className="text-nndd-subtext text-sm">読み込み中…</div>}
        {!loading && items.length === 0 && !error && (
          <div className="text-nndd-subtext text-sm">ランキングが取得できませんでした。</div>
        )}
        {items.length > 0 && (
          <VirtualizedItemList
            items={items}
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
                    rank: r.rank,
                    description: r.description,
                    isChannelVideo: r.isChannelVideo,
                    isPremiumVideo: r.isPremiumVideo,
                    authorId: r.authorId,
                    authorNickname: r.authorNickname,
                    authorIconUrl: r.authorIconUrl,
                  }}
                  onPlay={handlePlay}
                  onDownload={handleDownload}
                  onNiconico={handleNiconico}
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
    </div>
  );
}
