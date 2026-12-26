import type { KeyboardEvent } from 'react';

/**
 * 入力欄で Enter / Escape が押されたか。
 * 日本語入力の変換中 (候補の確定・取り消し) に押されたものは、入力の確定や中止として扱わない。
 */
export function isPlainKey(e: KeyboardEvent, key: 'Enter' | 'Escape'): boolean {
  return e.key === key && !e.nativeEvent.isComposing;
}
