import { useCallback, useRef } from 'react';
import { createPortal } from 'react-dom';
import { useVirtualizer } from '@tanstack/react-virtual';
import type { NNDDREVideo } from '@shared/types';
import { useThumbPreview, type ThumbPreviewTarget } from '../../hooks/library/useThumbPreview';
import { useContextMenuPosition } from '../../hooks/useMenuPosition';
import { useAppStore } from '../../store/useAppStore';
import { measureVisibleElement, observeVisibleElementRect, useRemeasureOnChange } from '../common/virtualizerOptions';
import {
  extractVideoId,
  formatDuration,
  isAudioOnlyVideo,
  handleThumbError,
  thumbPrimaryUrl,
  type LibraryItemHandlers,
  type SortCol
} from './libraryUtils';

const COLUMN_COUNT = 7;
const ROW_HEIGHT_ESTIMATE = 33;
/** サムネイルの標準の幅と、その列の余白 (px) */
const THUMB_WIDTH = 36;
const THUMB_COLUMN_PADDING = 20;
/** サムネイルにマウスを乗せたときの、拡大の幅と、元の画像との間隔 (px) */
const PREVIEW_WIDTH = 320;
const PREVIEW_GAP = 8;

/** ローカルライブラリのテーブル (リスト) 表示。見出しクリックで並び替え。見えている行だけを描画する */
export function LibraryTableView({
  videos,
  scrollElement,
  selected,
  selectedVideoIds,
  onSort,
  sortIndicator,
  onClick,
  onPlay,
  onDragStart,
  onContextMenu,
  onToggleFavorite,
  onOpenFolder,
  onOpenNiconico,
  onDelete
}: {
  videos: NNDDREVideo[];
  /** 一覧を囲むスクロールコンテナ */
  scrollElement: HTMLDivElement | null;
  selected: number | null;
  selectedVideoIds: Set<number>;
  onSort: (col: SortCol) => void;
  sortIndicator: (col: SortCol) => string;
} & LibraryItemHandlers): JSX.Element {
  const thumbWidth = THUMB_WIDTH * useAppStore((s) => s.thumbScale);
  const getItemKey = useCallback((index: number) => videos[index].id, [videos]);
  const virtualizer = useVirtualizer<HTMLDivElement, Element>({
    count: videos.length,
    getScrollElement: () => scrollElement,
    estimateSize: () => Math.max(ROW_HEIGHT_ESTIMATE, Math.round((thumbWidth * 9) / 16) + 5),
    getItemKey,
    overscan: 10,
    observeElementRect: observeVisibleElementRect,
    measureElement: measureVisibleElement
  });
  useRemeasureOnChange(virtualizer, thumbWidth);
  const preview = useThumbPreview(scrollElement, videos);
  const rows = virtualizer.getVirtualItems();
  // 表の行は絶対配置にできないため、見えていない分の高さは前後の空行で確保する
  const paddingTop = rows.length > 0 ? rows[0].start : 0;
  const paddingBottom = rows.length > 0 ? virtualizer.getTotalSize() - rows[rows.length - 1].end : 0;

  // table-fixed: 描画中の行の内容で列幅が決まると、スクロールのたびに列幅と行の高さが変わってしまうため
  return (
    <>
      <table className="nndd-datagrid table-fixed">
        <thead>
          <tr>
            <th className="w-8"></th>
            <th style={{ width: thumbWidth + THUMB_COLUMN_PADDING }}></th>
            <th className="cursor-pointer select-none hover:opacity-70" onClick={() => onSort('videoName')}>タイトル{sortIndicator('videoName')}</th>
            <th className="w-24 cursor-pointer select-none hover:opacity-70" onClick={() => onSort('time')}>時間{sortIndicator('time')}</th>
            <th className="w-20 cursor-pointer select-none hover:opacity-70" onClick={() => onSort('playCount')}>再生数{sortIndicator('playCount')}</th>
            <th className="w-32 cursor-pointer select-none hover:opacity-70" onClick={() => onSort('pubDate')}>投稿日{sortIndicator('pubDate')}</th>
            <th className="w-56">操作</th>
          </tr>
        </thead>
        <tbody>
          <SpacerRow height={paddingTop} />
          {rows.map(({ index }) => {
            const v = videos[index];
            return (
              <tr
                key={v.id}
                data-index={index}
                ref={virtualizer.measureElement}
                draggable
                className={[
                  selectedVideoIds.has(v.id) ? 'selected ring-1 ring-nndd-accent' : selected === v.id ? 'selected' : ''
                ].join(' ')}
                onClick={(e) => onClick(v, e)}
                onDoubleClick={onPlay && (() => onPlay(v))}
                onDragStart={(e) => onDragStart(e, v)}
                onContextMenu={(e) => onContextMenu(e, v)}
              >
                <td className="p-0.5 text-center">
                  <button
                    onClick={(e) => { e.stopPropagation(); void onToggleFavorite(v); }}
                    title={v.isFavorite ? 'お気に入りから外す' : 'お気に入りに追加'}
                    className={v.isFavorite ? 'text-yellow-400' : 'text-nndd-subtext hover:text-yellow-400'}
                  >
                    {v.isFavorite ? '★' : '☆'}
                  </button>
                </td>
                <td className="p-0.5">
                  <img
                    key={thumbPrimaryUrl(v)}
                    src={thumbPrimaryUrl(v)}
                    alt=""
                    loading="lazy"
                    className="aspect-video object-cover rounded-sm"
                    style={{ width: thumbWidth }}
                    onError={(e) => handleThumbError(e, v)}
                    onPointerEnter={preview.show}
                    onPointerLeave={preview.hide}
                    onPointerDown={preview.hide}
                  />
                </td>
                <td
                  title={v.videoName}
                  className={`break-words${onPlay ? ' cursor-pointer hover:underline' : ''}`}
                  onClick={onPlay && ((e) => { e.stopPropagation(); onPlay(v); })}
                >
                  {v.videoName}
                  {isAudioOnlyVideo(v) && (
                    <span className="ml-1.5 text-[10px] px-1 py-0.5 rounded bg-purple-600 text-white" title="音声のみ">
                      ♪ 音声のみ
                    </span>
                  )}
                </td>
                <td>{formatDuration(v.time)}</td>
                <td>{v.playCount}</td>
                <td>{v.pubDate ? v.pubDate.toLocaleDateString('ja-JP') : '-'}</td>
                <td className="whitespace-nowrap">
                  {onPlay && (
                    <button onClick={(e) => { e.stopPropagation(); onPlay(v); }} className="text-xs px-2 py-0.5 bg-nndd-accent text-white rounded mr-1">再生</button>
                  )}
                  <button onClick={(e) => { e.stopPropagation(); onOpenFolder(v); }} className="text-xs px-2 py-0.5 bg-nndd-border rounded mr-1">フォルダ</button>
                  {extractVideoId(v.videoName) && (
                    <button onClick={(e) => { e.stopPropagation(); onOpenNiconico(v); }} className="text-xs px-2 py-0.5 bg-nndd-border rounded mr-1" title="ニコニコ動画で開く">nico</button>
                  )}
                  <button onClick={(e) => { e.stopPropagation(); void onDelete(v); }} className="text-xs px-2 py-0.5 bg-nndd-border hover:bg-red-700 hover:text-white rounded">削除</button>
                </td>
              </tr>
            );
          })}
          <SpacerRow height={paddingBottom} />
        </tbody>
      </table>
      {preview.target && <ThumbPreview target={preview.target} />}
    </>
  );
}

/** サムネイルの拡大。元の画像の右に出し、マウスの操作は下の一覧へ通す */
function ThumbPreview({ target: { src, rect } }: { target: ThumbPreviewTarget }): JSX.Element {
  const ref = useRef<HTMLDivElement>(null);
  const height = (PREVIEW_WIDTH * 9) / 16;
  useContextMenuPosition(ref, rect.right + PREVIEW_GAP, rect.top + rect.height / 2 - height / 2);
  return createPortal(
    <div
      ref={ref}
      data-thumb-preview
      className="fixed z-50 pointer-events-none rounded shadow-lg overflow-hidden"
    >
      {/* 4:3 の画像は、左右や (画像に含まれる) 上下に黒い帯が出ないよう、一覧と同じく 16:9 に切り抜く */}
      <img src={src} alt="" className="block object-cover" style={{ width: PREVIEW_WIDTH, height }} />
    </div>,
    document.body
  );
}

function SpacerRow({ height }: { height: number }): JSX.Element | null {
  if (height <= 0) return null;
  return (
    <tr aria-hidden="true">
      <td colSpan={COLUMN_COUNT} style={{ height, padding: 0, border: 0 }} />
    </tr>
  );
}
