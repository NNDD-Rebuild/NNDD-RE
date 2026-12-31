import type { NNDDREComment } from '@shared/types';

/** 1つの動画の中でコメントを見分けるキー (投稿者コメントと一般のコメントは番号が重なる) */
export function commentKey(c: Pick<NNDDREComment, 'thread' | 'fork' | 'no'>): string {
  return `${c.thread}-${c.fork ?? ''}-${c.no}`;
}

/** 映像の上でクリックしたコメントを、一覧で選ぶ合図。同じコメントを続けてクリックしても届くように、毎回新しいオブジェクトを渡す */
export interface CommentSelectRequest {
  key: string;
}
