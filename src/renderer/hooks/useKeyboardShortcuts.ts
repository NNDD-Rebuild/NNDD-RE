import { useEffect } from 'react';

export interface KeyboardShortcutHandlers {
  togglePlay?: () => void;
  toggleMute?: () => void;
  toggleFullscreen?: () => void;
  toggleComments?: () => void;
  toggleSidebar?: () => void;
  seek?: (deltaSec: number) => void;
  volumeUp?: () => void;
  volumeDown?: () => void;
  skipNext?: () => void;
  skipPrev?: () => void;
}

/** キー入力を自分で使う要素か。音量バーやチェックボックスは、触れた後もショートカットが効くよう含めない */
function usesKeyInput(el: HTMLElement | null): boolean {
  if (!el) return false;
  if (el instanceof HTMLInputElement) return !['range', 'checkbox', 'radio', 'button'].includes(el.type);
  return el.tagName === 'TEXTAREA' || el.tagName === 'SELECT' || el.isContentEditable;
}

/**
 * 動画プレイヤー用のキーボードショートカット。
 *
 *  - Space: 再生/一時停止
 *  - F11 / F / Ctrl+F: フルスクリーン切替
 *  - M: ミュート
 *  - V: コメント表示切替
 *  - I: サイドパネルの開閉
 *  - ← → : -5/+5秒
 *  - Shift + ← → : -10/+10秒
 *  - ↑ ↓: 音量+/-
 *
 * Ctrl+F のほかは、Ctrl / Alt / Command との組み合わせでは動かない
 */
export function useKeyboardShortcuts(
  handlers: KeyboardShortcutHandlers,
  enabled = true
): void {
  useEffect(() => {
    if (!enabled) return;
    const onKey = (e: KeyboardEvent): void => {
      if (usesKeyInput(e.target as HTMLElement | null)) return;
      if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && e.code === 'KeyF') {
        e.preventDefault();
        if (!e.repeat) handlers.toggleFullscreen?.();
        return;
      }
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      // 押し続けたときに繰り返すのは、シークと音量だけ
      if (e.repeat && !e.code.startsWith('Arrow')) {
        if (e.code === 'Space' || e.code === 'F11') e.preventDefault();
        return;
      }

      switch (e.code) {
        case 'Space':
          e.preventDefault();
          handlers.togglePlay?.();
          break;
        case 'KeyF':
        case 'F11':
          e.preventDefault();
          handlers.toggleFullscreen?.();
          break;
        case 'KeyM':
          e.preventDefault();
          handlers.toggleMute?.();
          break;
        case 'KeyV':
          e.preventDefault();
          handlers.toggleComments?.();
          break;
        case 'KeyI':
          if (!handlers.toggleSidebar) break;
          e.preventDefault();
          handlers.toggleSidebar();
          break;
        case 'ArrowLeft':
          e.preventDefault();
          handlers.seek?.(e.shiftKey ? -10 : -5);
          break;
        case 'ArrowRight':
          e.preventDefault();
          handlers.seek?.(e.shiftKey ? 10 : 5);
          break;
        case 'ArrowUp':
          e.preventDefault();
          handlers.volumeUp?.();
          break;
        case 'ArrowDown':
          e.preventDefault();
          handlers.volumeDown?.();
          break;
        case 'KeyN':
          if (e.shiftKey) {
            e.preventDefault();
            handlers.skipNext?.();
          }
          break;
        case 'KeyP':
          if (e.shiftKey) {
            e.preventDefault();
            handlers.skipPrev?.();
          }
          break;
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [enabled, handlers]);
}
