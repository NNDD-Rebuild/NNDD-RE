/** "M:SS" / "H:MM:SS" / 秒数 → 秒 */
export function lengthToSec(length: number | string): number {
  if (typeof length === 'number') return length;
  return length.split(':').reduce((acc, part) => acc * 60 + (Number(part) || 0), 0);
}
