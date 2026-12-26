const collator = new Intl.Collator('ja');

/**
 * 日本語の並び順で文字列を比べる。
 * `localeCompare('ja')` は比較のたびに並び順の規則を引き直して遅いため、並び替えではこれを使う。
 */
export const compareText = collator.compare;
