import { useCallback, useEffect, useRef, useState } from 'react';

/** 拡大を出すまでの時間。一覧の上を通り過ぎただけでは出さない */
const SHOW_DELAY_MS = 200;

export interface ThumbPreviewTarget {
  src: string;
  /** 元のサムネイルの位置 */
  rect: DOMRect;
}

/**
 * 小さなサムネイルにマウスを乗せたときの、拡大表示の対象。
 * @param scrollElement スクロールするとマウスの下の行が替わるので、拡大を閉じる
 * @param content 一覧の内容。変わったら拡大を閉じる
 */
export function useThumbPreview(
  scrollElement: HTMLElement | null,
  content: unknown
): {
  target: ThumbPreviewTarget | null;
  show: (e: React.PointerEvent<HTMLImageElement>) => void;
  hide: () => void;
} {
  const [target, setTarget] = useState<ThumbPreviewTarget | null>(null);
  const timerRef = useRef<number | undefined>(undefined);

  const hide = useCallback((): void => {
    window.clearTimeout(timerRef.current);
    setTarget(null);
  }, []);

  const show = (e: React.PointerEvent<HTMLImageElement>): void => {
    if (e.pointerType !== 'mouse' || e.buttons !== 0) return;
    const img = e.currentTarget;
    window.clearTimeout(timerRef.current);
    timerRef.current = window.setTimeout(() => {
      // 画像が無い・まだ読めていないものは拡大しない
      if (img.isConnected && img.naturalWidth > 0) setTarget({ src: img.currentSrc, rect: img.getBoundingClientRect() });
    }, SHOW_DELAY_MS);
  };

  useEffect(() => hide, [hide, content]);
  useEffect(() => {
    scrollElement?.addEventListener('scroll', hide, { passive: true });
    return () => scrollElement?.removeEventListener('scroll', hide);
  }, [scrollElement, hide]);

  return { target, show, hide };
}
