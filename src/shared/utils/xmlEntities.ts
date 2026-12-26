const NAMED: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };

/** XML・HTML の実体参照を戻す。1回の置換で処理し、戻した結果をもう一度戻さない (`&amp;lt;` → `&lt;`) */
export function decodeXmlEntities(s: string): string {
  return s.replace(/&(?:#(\d{1,7})|#x([0-9a-f]{1,6})|(amp|lt|gt|quot|apos));/gi, (raw, dec, hex, name) => {
    if (name) return NAMED[(name as string).toLowerCase()];
    const code = dec ? Number(dec) : parseInt(hex as string, 16);
    return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : raw;
  });
}
