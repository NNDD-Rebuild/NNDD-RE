import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { MyListItem } from '@shared/types';
import { IpcChannel, RssType } from '@shared/types';
import type { DownloadKind } from '@shared/types/download';
import { toUserFriendlyErrorMessage } from '@shared/utils/errorMessage';
import { channelUrl, watchUrl } from '@shared/utils/nicoUrl';
import { useAppStore } from '@renderer/store/useAppStore';
import { useLibraryCheck } from '@renderer/hooks/useLibraryCheck';
import { useWatchedIds } from '@renderer/hooks/useWatchedIds';
import { openVideo } from '@renderer/util/openPlayer';
import { enqueueDownload } from '../../util/enqueueDownload';
import { ErrorNotice } from '../common/ErrorNotice';
import { VideoCard } from '../common/VideoCard';
import { ThumbScaleSlider } from '../common/ThumbScaleSlider';
import { VirtualizedItemList } from '../common/VirtualizedItemList';

interface FollowingChannel {
  /** ch 接頭辞つき */
  id: string;
  name: string;
  iconUrl: string;
}

/** チャンネルの動画一覧ページの 1 ページあたりの件数 (サイト側で固定) */
const PAGE_SIZE = 20;

const BUTTON = 'text-xs px-2 py-1 bg-nndd-border rounded hover:bg-nndd-accent hover:text-white disabled:opacity-50';

/** フォロー中タブの「チャンネル」。左でチャンネルを選ぶと、右にそのチャンネルの動画を出す */
export function FollowChannelsPane({ tabs }: { tabs: React.ReactNode }): JSX.Element {
  const [channels, setChannels] = useState<FollowingChannel[]>([]);
  const [channelsLoading, setChannelsLoading] = useState(false);
  const [channelsError, setChannelsError] = useState<string | null>(null);
  const [selected, setSelected] = useState<FollowingChannel | null>(null);

  const [items, setItems] = useState<MyListItem[]>([]);
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(1);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const globalMode = useAppStore((s) => s.contentViewMode);
  const showToast = useAppStore((s) => s.showToast);
  const isLoggedIn = useAppStore((s) => s.isLoggedIn);
  const activeAccountId = useAppStore((s) => s.accounts.activeId);
  const [displayMode, setDisplayMode] = useState<'grid' | 'list'>(globalMode);
  useEffect(() => { setDisplayMode(globalMode); }, [globalMode]);

  const { downloadedIds, checkDownloaded } = useLibraryCheck();
  const watchedIds = useWatchedIds(useMemo(() => items.map((i) => i.videoId), [items]));
  const scrollRef = useRef<HTMLDivElement>(null);
  /** 取得の連番。最後に投げた取得の結果だけを反映する */
  const channelsSeqRef = useRef(0);
  const itemsSeqRef = useRef(0);
  /** 最後に取得しようとしたページ (失敗したときの再試行用) */
  const requestedPageRef = useRef(1);

  const select = useCallback((ch: FollowingChannel | null): void => {
    ++itemsSeqRef.current;
    setSelected(ch);
    setItems([]);
    setTotal(0);
    setPage(1);
    setLoading(false);
    setError(null);
  }, []);

  const fetchChannels = useCallback(async (): Promise<void> => {
    const seq = ++channelsSeqRef.current;
    setChannelsLoading(true);
    setChannelsError(null);
    try {
      const list = await window.nndd.invoke<FollowingChannel[]>(IpcChannel.FOLLOW_CHANNELS);
      if (seq === channelsSeqRef.current) setChannels(list);
    } catch (e) {
      if (seq === channelsSeqRef.current) setChannelsError(toUserFriendlyErrorMessage(e));
    } finally {
      if (seq === channelsSeqRef.current) setChannelsLoading(false);
    }
  }, []);

  // フォロー中はアカウントごとに違うため、切り替えたら前のアカウントの一覧と選択を捨てて取り直す
  useEffect(() => {
    setChannels([]);
    select(null);
    void fetchChannels();
  }, [isLoggedIn, activeAccountId, fetchChannels, select]);

  const fetchPage = useCallback(async (ch: FollowingChannel, target: number): Promise<void> => {
    const seq = ++itemsSeqRef.current;
    requestedPageRef.current = target;
    setLoading(true);
    setError(null);
    try {
      const r = await window.nndd.invoke<{ items: MyListItem[]; total: number }>(
        IpcChannel.MYLIST_FETCH_PAGE,
        { url: channelUrl(ch.id), type: RssType.CHANNEL, page: target }
      );
      if (seq !== itemsSeqRef.current) return;
      setItems(r.items);
      setTotal(r.total);
      setPage(target);
      void checkDownloaded(r.items.map((i) => i.videoId));
      requestAnimationFrame(() => scrollRef.current?.scrollTo({ top: 0 }));
    } catch (e) {
      if (seq === itemsSeqRef.current) setError(toUserFriendlyErrorMessage(e));
    } finally {
      if (seq === itemsSeqRef.current) setLoading(false);
    }
  }, [checkDownloaded]);

  const handleSelect = (ch: FollowingChannel): void => {
    if (ch.id === selected?.id) {
      select(null);
      return;
    }
    select(ch);
    void fetchPage(ch, 1);
  };

  const handleReload = (): void => {
    void fetchChannels();
    if (selected) void fetchPage(selected, 1);
  };

  const hasNext = page * PAGE_SIZE < total;

  return (
    <div className="h-full flex">
      <aside className="w-48 border-r border-nndd-border bg-nndd-panel flex flex-col shrink-0">
        {tabs}
        <div className="flex-1 overflow-auto p-1">
          {channelsLoading && channels.length === 0 && (
            <div className="text-xs text-nndd-subtext px-2 py-1">読込中…</div>
          )}
          {channelsError && (
            <ErrorNotice kind="video" className="text-xs px-2 py-1 break-all">{channelsError}</ErrorNotice>
          )}
          {channels.map((c) => (
            <button
              key={c.id}
              onClick={() => handleSelect(c)}
              className={[
                'flex items-center gap-1.5 w-full text-left px-2 py-1 rounded text-xs',
                selected?.id === c.id ? 'bg-nndd-accent text-white' : 'hover:bg-nndd-border'
              ].join(' ')}
              title={c.name}
            >
              {c.iconUrl ? (
                <img src={c.iconUrl} alt="" className="w-5 h-5 rounded flex-shrink-0 object-cover" loading="lazy" />
              ) : (
                <div className="w-5 h-5 rounded bg-nndd-border flex-shrink-0" />
              )}
              <span className="truncate">{c.name}</span>
            </button>
          ))}
          {!channelsLoading && !channelsError && channels.length === 0 && (
            <div className="text-xs text-nndd-subtext px-2 py-1">チャンネルなし</div>
          )}
        </div>
      </aside>

      <div className="flex-1 flex flex-col min-w-0">
        <div className="shrink-0 px-3 py-2 border-b border-nndd-border bg-nndd-panel flex items-center gap-2">
          <span className="text-sm font-bold flex-1 truncate">
            {selected ? `${selected.name} の動画` : 'フォロー中のチャンネル'}
          </span>
          {selected && (
            <>
              <button
                onClick={() => void window.nndd.invoke(IpcChannel.SYS_OPEN_PATH, channelUrl(selected.id))}
                className={BUTTON}
                title="チャンネルページを外部ブラウザで開く"
              >
                ニコニコで開く
              </button>
              <button onClick={() => select(null)} className={BUTTON}>✕ 解除</button>
            </>
          )}
          <button
            onClick={handleReload}
            disabled={channelsLoading || loading}
            className={BUTTON}
            title="再読み込み"
          >
            {channelsLoading || loading ? '読込中…' : '↺'}
          </button>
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

        {selected && (items.length > 0 || loading) && (
          <div className="shrink-0 flex items-center gap-2 px-3 py-1.5 border-b border-nndd-border bg-nndd-panel text-xs">
            <span className="text-nndd-subtext">
              {total > 0
                ? `${total.toLocaleString()} 件中 ${(page - 1) * PAGE_SIZE + 1}–${Math.min(page * PAGE_SIZE, total)} 件表示`
                : loading ? '読込中…' : `ページ ${page}`}
            </span>
            <div className="flex items-center gap-1 ml-auto">
              <button
                onClick={() => void fetchPage(selected, page - 1)}
                disabled={page <= 1 || loading}
                className="px-2 py-0.5 bg-nndd-border rounded hover:bg-nndd-accent hover:text-white disabled:opacity-50"
              >◀ 前</button>
              <span className="text-nndd-subtext px-2">{page}</span>
              <button
                onClick={() => void fetchPage(selected, page + 1)}
                disabled={!hasNext || loading}
                className="px-2 py-0.5 bg-nndd-border rounded hover:bg-nndd-accent hover:text-white disabled:opacity-50"
              >次 ▶</button>
            </div>
          </div>
        )}

        <div ref={scrollRef} className="flex-1 overflow-auto p-3">
          {error && (
            <>
              <ErrorNotice kind="video" className="text-sm mb-3 whitespace-pre-wrap">⚠ {error}</ErrorNotice>
              {selected && (
                <button
                  onClick={() => void fetchPage(selected, requestedPageRef.current)}
                  className={`${BUTTON} mb-3`}
                >
                  再試行
                </button>
              )}
            </>
          )}
          {!selected && !channelsLoading && !channelsError && (
            <div className="text-nndd-subtext text-sm">
              {channels.length > 0
                ? '左の一覧からチャンネルを選ぶと、動画が表示されます。'
                : 'フォロー中のチャンネルが見つかりませんでした。'}
            </div>
          )}
          {loading && items.length === 0 && <div className="text-nndd-subtext text-sm">読込中…</div>}
          {selected && !loading && !error && items.length === 0 && (
            <div className="text-nndd-subtext text-sm">動画が見つかりませんでした。</div>
          )}
          {items.length > 0 && (
            <VirtualizedItemList
              items={items}
              layout={displayMode}
              scrollElementRef={scrollRef}
              getKey={(i) => i.videoId}
              renderItem={(i) => (
                <VideoCard
                  // 投稿日と再生数などは動画一覧ページから取れないため、渡さない (0 は表示されない)
                  data={{
                    videoId: i.videoId,
                    title: i.title,
                    thumbnailUrl: i.thumbnailUrl,
                    length: i.length,
                    viewCount: 0,
                    commentCount: 0,
                    mylistCount: 0,
                    isChannelVideo: true
                  }}
                  layout={displayMode === 'list' ? 'list' : undefined}
                  onPlay={(videoId) => openVideo({ videoId })}
                  onPlayAudioOnly={(videoId) => openVideo({ videoId, audioOnly: true })}
                  onDownload={(videoId: string, kind?: DownloadKind) =>
                    void enqueueDownload(videoId, downloadedIds.has(videoId), kind).then(showToast)}
                  onNiconico={(videoId) => void window.nndd.invoke(IpcChannel.SYS_OPEN_PATH, watchUrl(videoId))}
                  isDownloaded={downloadedIds.has(i.videoId)}
                  isWatched={watchedIds.has(i.videoId)}
                />
              )}
            />
          )}
        </div>
      </div>
    </div>
  );
}
