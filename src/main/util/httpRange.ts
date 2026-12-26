/**
 * HTTP の Range ヘッダーの解釈結果。
 *  - full:          Range なし、または解釈できない形式 (複数範囲など)。全体を 200 で返す
 *  - partial:       start〜end (両端を含む) を 206 で返す
 *  - unsatisfiable: 範囲がファイルの外。416 を返す
 */
export type ByteRange =
  | { kind: 'full' }
  | { kind: 'partial'; start: number; end: number }
  | { kind: 'unsatisfiable' };

/** Range ヘッダー (bytes=a-b / bytes=a- / bytes=-n) を解釈する。終端がサイズを超える場合は末尾に丸める */
export function parseByteRange(header: string | null | undefined, size: number): ByteRange {
  const m = header ? /^bytes=(\d*)-(\d*)$/.exec(header.trim()) : null;
  if (!m || (m[1] === '' && m[2] === '') || size === 0) return { kind: 'full' };

  if (m[1] === '') {
    const suffix = parseInt(m[2], 10);
    if (suffix <= 0) return { kind: 'unsatisfiable' };
    return { kind: 'partial', start: Math.max(0, size - suffix), end: size - 1 };
  }
  const start = parseInt(m[1], 10);
  const end = m[2] === '' ? size - 1 : Math.min(parseInt(m[2], 10), size - 1);
  if (start >= size || end < start) return { kind: 'unsatisfiable' };
  return { kind: 'partial', start, end };
}
