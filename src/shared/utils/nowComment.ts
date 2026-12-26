import type { NNDDREComment } from '../types';

/**
 * 今コメ一覧 (`[NowComment].json`) の 1 件。
 * 通常コメントは番号、かんたんコメントは `easy:番号`。両者は番号が別々に振られるため区別する。
 */
export type NowCommentId = number | string;

const isEasy = (c: NNDDREComment): boolean => c.fork === 'easy' || c.fork === '2';
const isOwner = (c: NNDDREComment): boolean => c.fork === 'owner' || c.fork === '1';

/** 今コメ一覧として保存する ID。投稿者コメントは別ファイルにあり常に全件表示するので含めない */
export function toNowCommentIds(comments: NNDDREComment[]): NowCommentId[] {
  return comments.filter((c) => !isOwner(c)).map((c) => (isEasy(c) ? `easy:${c.no}` : c.no));
}

/** 通常コメント XML の内容を、今コメ一覧にあるものだけに絞る */
export function filterNowComments(comments: NNDDREComment[], ids: NowCommentId[]): NNDDREComment[] {
  const set = new Set(ids);
  // 番号だけで保存していた頃の一覧では、かんたんコメントも番号で照合する
  const numbersOnly = ids.every((id) => typeof id === 'number');
  return comments.filter((c) => set.has(isEasy(c) && !numbersOnly ? `easy:${c.no}` : c.no));
}
