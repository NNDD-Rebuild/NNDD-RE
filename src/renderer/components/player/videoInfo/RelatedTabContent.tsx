import { useState, useEffect, useMemo, useRef } from 'react';
import type { MyListItem } from '@shared/types';
import { toUserFriendlyErrorMessage } from '@shared/utils/errorMessage';
import { IpcChannel } from '@shared/types';
import type { RelatedSort } from '@shared/config/nnddConfig';
import { RELATED_SORT_OPTIONS, sortRelated } from '@renderer/util/relatedSort';
import { LazyThumbnail } from './LazyThumbnail';
import { openVideo } from '@renderer/util/openPlayer';

/** 関連動画タブ: 関連動画一覧・並び順・連続再生トグル */
export function RelatedTabContent({
  videoId,
  autoNext = false,
  onAutoNextChange,
  onLoaded,
  sort,
  onSortChange
}: {
  videoId: string;
  autoNext?: boolean;
  onAutoNextChange?: (v: boolean) => void;
  /** 並べ替える前の一覧を渡す */
  onLoaded?: (items: MyListItem[]) => void;
  sort: RelatedSort;
  onSortChange: (sort: RelatedSort) => void;
}): JSX.Element {
  const [items, setItems] = useState<MyListItem[]>([]);
  const sorted = useMemo(() => sortRelated(items, sort), [items, sort]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // 取得中に次の動画へ切り替わった場合、前の動画の関連動画で一覧と連続再生の候補 (onLoaded) を上書きしない。
  // タブを閉じても最新動画の結果は onLoaded へ届けるため、アンマウントでは無効化しない
  const seqRef = useRef(0);

  useEffect(() => {
    const seq = ++seqRef.current;
    setLoading(true);
    setError(null);
    window.nndd
      .invoke<MyListItem[]>(IpcChannel.VIDEO_GET_RELATED, videoId)
      .then((r) => {
        if (seq !== seqRef.current) return;
        setItems(r);
        onLoaded?.(r);
      })
      .catch((e: unknown) => {
        if (seq !== seqRef.current) return;
        setItems([]); // 前の動画の関連動画を残さない
        setError(toUserFriendlyErrorMessage(e));
      })
      .finally(() => {
        if (seq === seqRef.current) setLoading(false);
      });
  // videoId が変わるたびに再取得。onLoaded は親のコールバック(再生成される可能性あり)なので依存に含めない
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [videoId]);

  return (
    <div className="flex flex-col h-full min-h-0">
      <div className="shrink-0 px-3 py-2 border-b border-nndd-border flex flex-wrap items-center gap-2 text-xs">
        <label className="flex items-center gap-1 cursor-pointer select-none">
          <input
            type="checkbox"
            checked={autoNext}
            onChange={(e) => onAutoNextChange?.(e.target.checked)}
            className="accent-nndd-accent"
          />
          <span className="text-xs text-nndd-subtext">連続再生</span>
        </label>
        <select
          value={sort.key}
          onChange={(e) => onSortChange({ ...sort, key: e.target.value as RelatedSort['key'] })}
          title="関連動画の並び順 (連続再生もこの順に進みます)"
          className="ml-auto bg-nndd-bg border border-nndd-border px-1 py-0.5"
        >
          {RELATED_SORT_OPTIONS.map((o) => (
            <option key={o.key} value={o.key}>{o.label}</option>
          ))}
        </select>
        <button
          onClick={() => onSortChange({ ...sort, desc: !sort.desc })}
          title={sort.desc ? '降順 (クリックで昇順)' : '昇順 (クリックで降順)'}
          className="px-2 py-0.5 bg-nndd-border rounded hover:bg-nndd-accent hover:text-white"
        >
          {sort.desc ? '▼' : '▲'}
        </button>
      </div>
      <div className="flex-1 min-h-0 overflow-y-auto">
        {loading && (
          <div className="p-3 text-xs text-nndd-subtext">読込中…</div>
        )}
        {error && (
          <div className="p-3 text-xs text-red-500 dark:text-red-400">{error}</div>
        )}
        {!loading && !error && items.length === 0 && (
          <div className="p-3 text-xs text-nndd-subtext">関連動画がありません</div>
        )}
        {sorted.map((item) => (
          <div key={item.videoId} className="flex items-center gap-2 px-2 py-1.5">
            <button
              onClick={() =>
                openVideo({ videoId: item.videoId })
              }
              className="flex gap-2 flex-1 min-w-0 text-left hover:bg-nndd-border/50 rounded transition-colors"
            >
              {item.thumbnailUrl && (
                <LazyThumbnail url={item.thumbnailUrl} />
              )}
              <div className="flex-1 min-w-0">
                <div className="text-xs text-nndd-text leading-tight line-clamp-2">
                  {item.title}
                </div>
                <div className="text-xs text-nndd-subtext mt-0.5">
                  {item.length} ・ 再生 {item.viewCount.toLocaleString()}
                </div>
              </div>
            </button>
          </div>
        ))}
      </div>
    </div>
  );
}
