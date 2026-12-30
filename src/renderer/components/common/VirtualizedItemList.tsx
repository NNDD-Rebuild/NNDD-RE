import React, { useEffect, useState } from 'react';
import { useVirtualizer } from '@tanstack/react-virtual';
import { useAppStore } from '../../store/useAppStore';
import { measureVisibleElement, observeVisibleElementRect, useRemeasureOnChange } from './virtualizerOptions';

/**
 * Ranking/Search/Follow/MyList 共通の仮想化リスト。
 * grid: `grid-cols-[repeat(auto-fill,minmax(260px,1fr))]` 相当をJSで再現 (列数をコンテナ幅から算出)。
 * list: 縦1列。
 * 行の高さは初期値を概算し、実測 (measureElement) で自動補正する。
 */

const GRID_MIN_CARD_WIDTH = 260;
const GRID_GAP = 12; // gap-3
const GRID_TEXT_BLOCK_HEIGHT = 100; // サムネ下 (padding + title2行 + stats + actions) の概算
const LIST_THUMB_HEIGHT = 72; // サムネ (標準の幅 128px のとき)
const LIST_PADDING = 24; // 行の余白の概算
const LIST_TEXT_HEIGHT = 64; // サムネを小さくしたときに残る、題名と再生数などの高さの概算
const LIST_GAP = 4; // gap-1

interface VirtualizedItemListProps<T> {
  items: T[];
  layout: 'grid' | 'list';
  getKey: (item: T) => string;
  renderItem: (item: T) => React.ReactNode;
  /** 既存のスクロールコンテナ (overflow-auto) の ref をそのまま渡す */
  scrollElementRef: React.RefObject<HTMLDivElement>;
  /** 最後から2行目が表示範囲に入ったとき (入っている間は onNearEnd の参照が変わるたび) 呼ぶ。自動読み込み用 */
  onNearEnd?: () => void;
  /** true なら、表示サイズの設定を使わず標準の大きさで並べる */
  fixedSize?: boolean;
}

export function VirtualizedItemList<T>({
  items,
  layout,
  getKey,
  renderItem,
  scrollElementRef,
  onNearEnd,
  fixedSize = false
}: VirtualizedItemListProps<T>): JSX.Element | null {
  const [containerWidth, setContainerWidth] = useState(0);
  const thumbScale = useAppStore((s) => s.thumbScale);
  const scale = fixedSize ? 1 : thumbScale;
  const minCardWidth = GRID_MIN_CARD_WIDTH * scale;

  useEffect(() => {
    const el = scrollElementRef.current;
    if (!el) return;
    const ro = new ResizeObserver((entries) => {
      const w = entries[0]?.contentRect.width;
      if (w) setContainerWidth(w);
    });
    ro.observe(el);
    setContainerWidth(el.clientWidth);
    return () => ro.disconnect();
  }, [scrollElementRef]);

  const gap = layout === 'grid' ? GRID_GAP : LIST_GAP;
  const columnCount = layout === 'grid'
    ? Math.max(1, Math.floor((containerWidth + gap) / (minCardWidth + gap)))
    : 1;

  const cardWidth = layout === 'grid' && columnCount > 0 && containerWidth > 0
    ? (containerWidth - gap * (columnCount - 1)) / columnCount
    : minCardWidth;
  const estimatedRowHeight = layout === 'grid'
    ? Math.round((cardWidth * 9) / 16) + GRID_TEXT_BLOCK_HEIGHT + gap
    : Math.max(LIST_TEXT_HEIGHT, Math.round(LIST_THUMB_HEIGHT * scale)) + LIST_PADDING + gap;

  const rowCount = Math.ceil(items.length / columnCount);

  const virtualizer = useVirtualizer({
    count: rowCount,
    getScrollElement: () => scrollElementRef.current,
    estimateSize: () => estimatedRowHeight,
    overscan: 3,
    observeElementRect: observeVisibleElementRect,
    measureElement: measureVisibleElement
  });
  useRemeasureOnChange(virtualizer, scale);

  const visibleEndRow = virtualizer.range?.endIndex ?? -1;
  useEffect(() => {
    if (onNearEnd && rowCount > 0 && visibleEndRow >= rowCount - 2) onNearEnd();
  }, [onNearEnd, visibleEndRow, rowCount]);

  // コンテナ幅計測前は描画しない (列数0での誤描画を避ける)
  if (containerWidth === 0 || items.length === 0) return null;

  const gridStyle: React.CSSProperties = layout === 'grid'
    ? { display: 'grid', gridTemplateColumns: `repeat(${columnCount}, minmax(0, 1fr))`, gap: `${GRID_GAP}px` }
    : { display: 'flex', flexDirection: 'column', gap: `${LIST_GAP}px` };

  return (
    <div style={{ height: virtualizer.getTotalSize(), position: 'relative', width: '100%' }}>
      {virtualizer.getVirtualItems().map((virtualRow) => {
        const startIdx = virtualRow.index * columnCount;
        const rowItems = items.slice(startIdx, startIdx + columnCount);
        return (
          <div
            key={virtualRow.key}
            data-index={virtualRow.index}
            ref={virtualizer.measureElement}
            style={{
              position: 'absolute',
              top: 0,
              left: 0,
              width: '100%',
              transform: `translateY(${virtualRow.start}px)`,
              paddingBottom: `${gap}px`,
              ...gridStyle
            }}
          >
            {rowItems.map((item) => (
              <React.Fragment key={getKey(item)}>{renderItem(item)}</React.Fragment>
            ))}
          </div>
        );
      })}
    </div>
  );
}
