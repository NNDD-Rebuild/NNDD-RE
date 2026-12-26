import { useLayoutEffect, type RefObject } from 'react';

/** メニューとウィンドウの端との間隔 */
const EDGE_MARGIN = 4;

/** 右クリックメニューを (x, y) に置く。ウィンドウからはみ出すときは、実際の大きさに合わせて内側へずらす */
export function useContextMenuPosition(ref: RefObject<HTMLElement>, x: number, y: number): void {
  // 項目が増減して大きさが変わることがあるので、描画のたびに合わせる
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const { width, height } = el.getBoundingClientRect();
    el.style.left = `${Math.max(EDGE_MARGIN, Math.min(x, window.innerWidth - width - EDGE_MARGIN))}px`;
    el.style.top = `${Math.max(EDGE_MARGIN, Math.min(y, window.innerHeight - height - EDGE_MARGIN))}px`;
  });
}

/**
 * サブメニューを親の項目の右に置く。右に入らなければ左に、下にはみ出すなら上へずらす。
 * サブメニューの要素は、親の項目を囲む position: relative の要素の直下に置くこと。
 */
export function useSubMenuPosition(ref: RefObject<HTMLElement>): void {
  // 一覧の読み込みが終わると大きさが変わるので、描画のたびに合わせる
  useLayoutEffect(() => {
    const el = ref.current;
    const parent = el?.parentElement;
    if (!el || !parent) return;
    const p = parent.getBoundingClientRect();
    const { width, height } = el.getBoundingClientRect();
    const roomRight = window.innerWidth - p.right - EDGE_MARGIN;
    const roomLeft = p.left - EDGE_MARGIN;
    let left = p.width;
    if (width > roomRight) {
      // どちらにも入らないときは、画面の右端に寄せて親の項目に重ねる
      left = width <= roomLeft ? -width : Math.max(EDGE_MARGIN, window.innerWidth - width - EDGE_MARGIN) - p.left;
    }
    const top = Math.max(EDGE_MARGIN, Math.min(p.top, window.innerHeight - height - EDGE_MARGIN)) - p.top;
    el.style.left = `${left}px`;
    el.style.top = `${top}px`;
  });
}
