import { useEffect, useSyncExternalStore } from 'react';
import { UI_FONT_FAMILY } from '@shared/constants';
import { UI_FONT_SCALE } from '@shared/config/nnddConfig';
import { useConfig } from './useConfig';

/** html の文字サイズが 16px のときを 1 とする (rem を使わず px で大きさを決めている場所で掛ける) */
const BASE_ROOT_PX = 16;
/** 引用符で囲むと意味が変わる CSS の総称フォント名 */
const GENERIC_FONTS = new Set(['serif', 'sans-serif', 'monospace', 'cursive', 'fantasy', 'system-ui', 'ui-sans-serif', 'ui-serif', 'ui-monospace']);

const listeners = new Set<() => void>();

/** 設定の文字列 (カンマ区切りのフォント名) を CSS の font-family にする。無いフォントは後ろの既定のフォントで表示される */
function toFontFamily(names: string): string {
  const list = names
    .split(',')
    .map((n) => n.trim().replace(/^["']|["']$/g, '').trim())
    .filter(Boolean)
    .map((n) => (GENERIC_FONTS.has(n) ? n : `"${n.replace(/["\\]/g, '\\$&')}"`));
  return list.length > 0 ? `${list.join(', ')}, ${UI_FONT_FAMILY}` : '';
}

/** 設定 `ui.fontFamily` / `ui.fontScale` をウィンドウ全体に反映する。開いている間の変更にも追従する */
export function useApplyUiFont(): void {
  const [family] = useConfig('ui.fontFamily');
  const [scale] = useConfig('ui.fontScale');

  useEffect(() => {
    document.body.style.fontFamily = toFontFamily(family);
  }, [family]);

  useEffect(() => {
    const value = Math.min(UI_FONT_SCALE.max, Math.max(UI_FONT_SCALE.min, scale));
    document.documentElement.style.setProperty('--nndd-font-scale', String(value));
    for (const l of [...listeners]) l();
  }, [scale]);
}

const subscribe = (l: () => void): (() => void) => {
  listeners.add(l);
  return () => {
    listeners.delete(l);
  };
};

const getRemScale = (): number => (parseFloat(getComputedStyle(document.documentElement).fontSize) || BASE_ROOT_PX) / BASE_ROOT_PX;

/** 今の文字の倍率 (設定と、Linux での底上げを合わせたもの) */
export function useRemScale(): number {
  return useSyncExternalStore(subscribe, getRemScale);
}
