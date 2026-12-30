import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { isEditable } from '../util/keyboard';

/**
 * 一覧の複数選択 (クリックで1件、Ctrl で追加・解除、Shift で範囲)。
 * 一覧から消えた項目は、選択されていないものとして扱う。
 * @param ids 表示している順のキー
 */
export function useListSelection<K extends string | number>(
  ids: readonly K[]
): {
  selectedIds: ReadonlySet<K>;
  /** 行・カードのクリック */
  click: (id: K, e: React.MouseEvent) => void;
  /** その1件だけを選ぶ (選択していない行の右クリックなど) */
  selectOnly: (id: K) => void;
  selectAll: () => void;
  clear: () => void;
} {
  const [raw, setRaw] = useState<ReadonlySet<K>>(new Set());
  const anchorRef = useRef<K | null>(null);
  const selectedIds = useMemo(() => (raw.size === 0 ? raw : new Set(ids.filter((id) => raw.has(id)))), [ids, raw]);

  const selectOnly = (id: K): void => {
    setRaw(new Set([id]));
    anchorRef.current = id;
  };

  const click = (id: K, e: React.MouseEvent): void => {
    const anchor = anchorRef.current;
    if (e.shiftKey && anchor !== null && ids.includes(anchor)) {
      const from = ids.indexOf(anchor);
      const to = ids.indexOf(id);
      setRaw(new Set(ids.slice(Math.min(from, to), Math.max(from, to) + 1)));
      window.getSelection()?.removeAllRanges(); // Shift+クリックで選ばれた文字を戻す
      return; // 続けて Shift+クリックしたときも、同じ項目を起点にする
    }
    if (e.ctrlKey || e.metaKey) {
      const next = new Set(selectedIds);
      if (!next.delete(id)) next.add(id);
      setRaw(next);
      anchorRef.current = id;
      return;
    }
    selectOnly(id);
  };

  const selectAll = (): void => setRaw(new Set(ids));
  const clear = useCallback((): void => setRaw((prev) => (prev.size === 0 ? prev : new Set())), []);

  return { selectedIds, click, selectOnly, selectAll, clear };
}

/**
 * 一覧の選択のキー操作 (Ctrl+A で全選択、Esc で解除、Delete / Backspace で削除)。
 * @param enabled この一覧の画面を表示しているか (ほかのタブも裏で動いているため)
 */
export function useSelectionKeys(
  enabled: boolean,
  actions: { selectAll: () => void; clear: () => void; remove?: () => void }
): void {
  const actionsRef = useRef(actions);
  actionsRef.current = actions;
  useEffect(() => {
    if (!enabled) return;
    const onKeyDown = (e: KeyboardEvent): void => {
      if (isEditable(e.target) || e.altKey) return;
      const { selectAll, clear, remove } = actionsRef.current;
      if (remove && (e.key === 'Delete' || e.key === 'Backspace')) {
        if (e.repeat) return;
        e.preventDefault();
        remove();
      } else if ((e.ctrlKey || e.metaKey) && !e.shiftKey && e.key.toLowerCase() === 'a') {
        e.preventDefault();
        selectAll();
      } else if (e.key === 'Escape') {
        clear();
      }
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [enabled]);
}
