import type { LiveCommentRange, LiveCommentWindowMessage, NNDDREComment } from '@shared/types';
import { CommentPosition, IpcChannel } from '@shared/types';

/** 生放送プレイヤー → コメントウィンドウ (main が中継) */
export function pushToCommentWindow(msg: LiveCommentWindowMessage): void {
  window.nndd.send(IpcChannel.LIVE_COMMENT_WINDOW_PUSH, msg);
}

/** niconicomments の流れコメントは vpos の 1 秒前に右端から出現する */
export const NAKA_LEAD_MS = 1000;

/** 過去コメントと生コメントの重複判定キー (vpos は描画用に調整する前の値) */
export function commentKey(c: NNDDREComment): string {
  return `${c.no}-${c.userId}-${c.vposMs}`;
}

/**
 * 生放送コメントの vpos は投稿した瞬間の時刻なので、流れコメントはその時刻に右端から出るのが正しい。
 * niconicomments は vpos の 1 秒前に出現させるため、流れコメントだけ出現時刻分ずらす
 * (ue/shita の固定コメントは vpos ちょうどに表示されるのでそのまま)。
 */
export function alignNaka(c: NNDDREComment): NNDDREComment {
  return c.positionCommand === CommentPosition.NAKA ? { ...c, vposMs: c.vposMs + NAKA_LEAD_MS } : c;
}

/** 保持するコメントの上限。全件取得する番組 (1 万件まで) と、その後に届く分が収まる件数にする */
export const MAX_LIVE_COMMENTS = 30_000;
/** 上限をこれだけ超えるまでは捨てない (届くたびに作り直さないため) */
const TRIM_SLACK = 3_000;

/**
 * vposMs 昇順のコメントが上限を超えていたら、MAX_LIVE_COMMENTS 件に減らす。超えていなければ引数をそのまま返す。
 * @param centerMs 残す範囲の中心 (再生位置)。null なら古いものから捨てる
 */
export function trimLiveComments<T extends { vposMs: number }>(sorted: T[], centerMs: number | null): T[] {
  if (sorted.length <= MAX_LIVE_COMMENTS + TRIM_SLACK) return sorted;
  const newest = sorted.length - MAX_LIVE_COMMENTS;
  if (centerMs === null) return sorted.slice(newest);
  let lo = 0;
  let hi = sorted.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (sorted[mid].vposMs < centerMs) lo = mid + 1;
    else hi = mid;
  }
  const start = Math.min(Math.max(0, lo - MAX_LIVE_COMMENTS / 2), newest);
  return sorted.slice(start, start + MAX_LIVE_COMMENTS);
}

/** 取得済みの範囲を fromMs〜toMs に縮める (範囲外のコメントを捨てたので、必要になったら取り直せるようにする) */
export function clipRanges(ranges: LiveCommentRange[], fromMs: number, toMs = Infinity): LiveCommentRange[] {
  return ranges
    .map((r) => ({ fromVposMs: Math.max(r.fromVposMs, fromMs), toVposMs: Math.min(r.toVposMs, toMs) }))
    .filter((r) => r.fromVposMs < r.toVposMs);
}
