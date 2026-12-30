import type { KeyboardEvent } from 'react';

/**
 * 入力欄で Enter / Escape が押されたか。
 * 日本語入力の変換中 (候補の確定・取り消し) に押されたものは、入力の確定や中止として扱わない。
 */
export function isPlainKey(e: KeyboardEvent, key: 'Enter' | 'Escape'): boolean {
  return e.key === key && !e.nativeEvent.isComposing;
}

/** 文字を入力・選択する部品か (画面全体のキー操作を横取りしない)。スライダーとチェックボックスは文字を扱わないので含めない */
export function isEditable(target: EventTarget | null): boolean {
  const el = target as HTMLElement | null;
  if (!el) return false;
  if (el instanceof HTMLInputElement) return !/^(?:range|checkbox|radio|button)$/.test(el.type);
  return /^(?:TEXTAREA|SELECT)$/.test(el.tagName) || el.isContentEditable;
}
