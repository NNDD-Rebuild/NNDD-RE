import { useEffect, useRef, useState } from 'react';
import { useVirtualizer } from '@tanstack/react-virtual';
import { observeVisibleElementRect } from '../../common/virtualizerOptions';
import { moveInList, shuffleList } from '@renderer/util/listOrder';

/** 再生中の一覧。並べ替えてもこのプレイヤーの再生順が変わるだけで、保存済みのプレイリストは変わらない */
export interface PlayQueue {
  /** list: 検索結果・プレイリスト (動画ID) / folder: ライブラリのフォルダ (ファイルのパス) */
  kind: 'list' | 'folder';
  entries: string[];
  /** 再生中の動画の位置。一覧に無ければ -1 */
  currentIndex: number;
  labelOf: (entry: string) => string;
}

export interface PlayQueueControls {
  queue: PlayQueue;
  onPlay: (index: number) => void;
  onChange: (entries: string[]) => void;
  repeatAll: boolean;
  onRepeatAllChange: (v: boolean) => void;
  /** フォルダ内連続再生。OFF のあいだは、フォルダの一覧では自動で次へ進まない */
  autoNextFolder: boolean;
  onAutoNextFolderChange: (v: boolean) => void;
}

const ROW_HEIGHT = 28;
const BUTTON_CLASS = 'px-2 py-0.5 text-xs bg-nndd-border rounded hover:bg-nndd-accent hover:text-white disabled:opacity-40';

/** プレイリストタブ: 連続再生中の一覧の表示・並べ替えと、全体リピートの切り替え */
export function PlaylistTabContent({
  queue,
  onPlay,
  onChange,
  repeatAll,
  onRepeatAllChange,
  autoNextFolder,
  onAutoNextFolderChange
}: PlayQueueControls): JSX.Element {
  const { entries, currentIndex } = queue;
  const scrollRef = useRef<HTMLDivElement>(null);
  const [dragIndex, setDragIndex] = useState<number | null>(null);
  const [overIndex, setOverIndex] = useState<number | null>(null);

  const virtualizer = useVirtualizer({
    count: entries.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => ROW_HEIGHT,
    overscan: 10,
    observeElementRect: observeVisibleElementRect
  });

  // 動画が切り替わったら、その行が見えるところまで動かす
  const currentEntry = entries[currentIndex];
  useEffect(() => {
    if (currentIndex >= 0) virtualizer.scrollToIndex(currentIndex, { align: 'auto' });
  // eslint-disable-next-line react-hooks/exhaustive-deps -- 並べ替えただけのときは動かさない
  }, [currentEntry]);

  const endDrag = (): void => {
    setDragIndex(null);
    setOverIndex(null);
  };

  /** 再生中の動画を先頭に残して並べ替える (残りがすべてこのあとに再生される) */
  const handleShuffle = (): void => {
    const current = entries[currentIndex];
    if (current === undefined) {
      onChange(shuffleList(entries));
      return;
    }
    onChange([current, ...shuffleList(entries.filter((_, i) => i !== currentIndex))]);
  };

  return (
    <div className="flex flex-col h-full min-h-0">
      <div className="shrink-0 px-3 py-2 border-b border-nndd-border flex flex-wrap items-center gap-x-2 gap-y-1">
        <button className={BUTTON_CLASS} disabled={entries.length < 2} onClick={handleShuffle} title="再生順をばらばらにする (再生中の動画は先頭に残す)">
          🔀 シャッフル
        </button>
        <button className={BUTTON_CLASS} disabled={entries.length < 2} onClick={() => onChange([...entries].reverse())} title="再生順を逆にする">
          ⇅ 逆順
        </button>
        <button className={BUTTON_CLASS} disabled={entries.length === 0} onClick={() => onChange([])} title="一覧を空にして、連続再生をやめる (保存済みのプレイリストは消えない)">
          クリア
        </button>
        <label className="flex items-center gap-1 text-xs text-nndd-subtext cursor-pointer select-none" title="最後まで再生したら、先頭に戻って続ける">
          <input
            type="checkbox"
            checked={repeatAll}
            onChange={(e) => onRepeatAllChange(e.target.checked)}
            className="accent-nndd-accent"
          />
          全体リピート
        </label>
        {queue.kind === 'folder' && entries.length > 0 && (
          <label className="flex items-center gap-1 text-xs text-nndd-subtext cursor-pointer select-none">
            <input
              type="checkbox"
              checked={autoNextFolder}
              onChange={(e) => onAutoNextFolderChange(e.target.checked)}
              className="accent-nndd-accent"
            />
            フォルダ連続再生
          </label>
        )}
        <span className="ml-auto text-xs text-nndd-subtext whitespace-nowrap">
          {currentIndex >= 0 ? `${currentIndex + 1} / ` : ''}{entries.length} 件
        </span>
      </div>
      {entries.length === 0 && (
        <div className="p-3 text-xs text-nndd-subtext">
          連続再生中の一覧はありません。検索結果・プレイリスト・ライブラリの「連続再生」から開くと、ここに表示します。
        </div>
      )}
      <div ref={scrollRef} className="flex-1 min-h-0 overflow-y-auto">
        <div style={{ height: virtualizer.getTotalSize(), position: 'relative' }}>
          {virtualizer.getVirtualItems().map(({ index, start }) => {
            const label = queue.labelOf(entries[index]);
            const isCurrent = index === currentIndex;
            return (
              <button
                key={index}
                draggable
                onDragStart={(e) => {
                  e.dataTransfer.effectAllowed = 'move';
                  setDragIndex(index);
                }}
                onDragOver={(e) => {
                  if (dragIndex === null) return;
                  e.preventDefault();
                  if (overIndex !== index) setOverIndex(index);
                }}
                onDrop={(e) => {
                  if (dragIndex === null) return;
                  e.preventDefault();
                  if (dragIndex !== index) onChange(moveInList(entries, dragIndex, index));
                  endDrag();
                }}
                onDragEnd={endDrag}
                onClick={() => onPlay(index)}
                title={`${label}\n(クリックで再生 / ドラッグで並べ替え)`}
                className={[
                  'absolute left-0 w-full flex items-center gap-2 px-2 text-left text-xs hover:bg-nndd-border/50',
                  isCurrent ? 'bg-nndd-accent/20 font-semibold' : '',
                  dragIndex === index ? 'opacity-40' : '',
                  overIndex === index && dragIndex !== null && dragIndex !== index
                    ? dragIndex < index ? 'border-b-2 border-nndd-accent' : 'border-t-2 border-nndd-accent'
                    : ''
                ].join(' ')}
                style={{ height: ROW_HEIGHT, transform: `translateY(${start}px)` }}
              >
                <span className="w-8 shrink-0 text-right text-nndd-subtext">{isCurrent ? '▶' : index + 1}</span>
                <span className="truncate">{label}</span>
              </button>
            );
          })}
        </div>
      </div>
    </div>
  );
}
