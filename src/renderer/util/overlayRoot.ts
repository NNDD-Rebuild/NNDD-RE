/**
 * メニューやダイアログを出す先の要素。
 * 全画面中はその要素の外にあるものが表示されないため、全画面の要素の中に出す
 */
export function overlayRoot(): Element {
  return document.fullscreenElement ?? document.body;
}
