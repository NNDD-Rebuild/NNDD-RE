import { measureElement, observeElementRect, type Virtualizer } from '@tanstack/react-virtual';

/**
 * 仮想スクロールの共通オプション。
 * タブが display:none で非表示化されると ResizeObserver が 0x0 を通知することがあり、
 * これをそのまま反映すると復帰時に実測キャッシュが壊れてスクロール位置がズレる (#タブ復帰時スクロール位置ズレ)。
 */

/** スクロールコンテナ側: 0x0 通知は無視し、直前の正しいサイズを保持する */
export function observeVisibleElementRect<T extends Element>(
  instance: Virtualizer<T, Element>,
  cb: (rect: { width: number; height: number }) => void
): void | (() => void) {
  return observeElementRect(instance, (rect) => {
    if (rect.width === 0 || rect.height === 0) return;
    cb(rect);
  });
}

/**
 * 行側にも 0x0 が個別に届く。
 * ここを素通しすると itemSizeCache が 0 で上書きされ、復帰直後に大きな delta が
 * 発生して scrollAdjustments が暴走し、スクロール位置が全く関係ない場所へ飛ぶ。
 * 0 実測値は破棄し、直前の実測値 (なければ概算値) を返す。
 */
export function measureVisibleElement<T extends Element>(
  el: Element,
  entry: ResizeObserverEntry | undefined,
  instance: Virtualizer<T, Element>
): number {
  const size = measureElement(el, entry, instance);
  if (size !== 0) return size;
  const index = instance.indexFromElement(el);
  const cached = instance.itemSizeCache.get(instance.options.getItemKey(index));
  return cached && cached > 0 ? cached : instance.options.estimateSize(index);
}
