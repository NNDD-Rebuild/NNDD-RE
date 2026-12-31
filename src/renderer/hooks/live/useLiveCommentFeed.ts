import { useCallback, useEffect, useRef } from 'react';
import type { Dispatch, MutableRefObject, SetStateAction } from 'react';
import type { LiveCommentRange, LiveListItem, LiveStartResult, NNDDREComment } from '@shared/types';
import { CommentPosition } from '@shared/types';
import type { CommentRenderer } from '../../components/player/CommentRenderer';
import { alignNaka, clipRanges, commentKey, MAX_LIVE_COMMENTS, NAKA_LEAD_MS, trimLiveComments } from './liveCommentUtils';

/**
 * 全件取得中、描画エンジンへ過去コメントを反映する間隔 (ms)。
 * 反映 (setComments) は毎回エンジンの作り直しになるので、取得中は間引いて再生を邪魔しない
 */
const ARCHIVE_APPLY_INTERVAL_MS = 5000;
/**
 * 届いた時点で表示位置を過ぎているコメントを「今」に寄せる許容幅 (ms)。
 * これより古いものは元の位置のまま = 画面には流さない。
 */
const LATE_COMMENT_WINDOW_MS = 10_000;
/**
 * 「今」に寄せる対象は、投稿からこの時間 (ms) 以内に届いたコメント (= リアルタイムの生コメント) だけ。
 * 接続直後にコメントサーバーからまとめて届く直前区間の分まで寄せると、開いた瞬間に一斉に流れてしまう
 */
const REALTIME_ARRIVAL_MS = 5_000;
/** 巻き戻せない番組で、描画用に保持する生コメントの件数 */
const LIVE_KEEP_WITHOUT_REWIND = 5_000;

export interface LiveCommentFeedOptions {
  rendererRef: MutableRefObject<CommentRenderer | null>;
  /** 今映っている映像の vpos (1/100秒) を返す関数 */
  currentVposRef: MutableRefObject<() => number>;
  isTimeshiftRef: MutableRefObject<boolean>;
  /** 追っかけ再生へ切り替えられるか。巻き戻して流す分があるので、生コメントを多めに残す */
  chasePlayAvailableRef: MutableRefObject<boolean>;
  /** 追っかけ再生 (巻き戻し) 中か */
  chasePlayRef: MutableRefObject<boolean>;
  commentFetchModeRef: MutableRefObject<LiveStartResult['commentFetchMode']>;
  /** 周辺取得モードで取得済みの範囲。コメントを捨てたら、その分を縮めて取り直せるようにする */
  loadedRangesRef: MutableRefObject<LiveCommentRange[]>;
  /** 放送中に件数の上限で捨てたコメントの、最後の位置 (vpos ms)。巻き戻したときに、ここまでは取り直す */
  droppedBeforeRef: MutableRefObject<number>;
  addListItems: (items: LiveListItem[]) => void;
  setArchiveLoading: Dispatch<SetStateAction<boolean>>;
}

export interface LiveCommentFeed {
  /** LiveEvent `comments` (生コメント) の処理 */
  handleLiveComments: (comments: NNDDREComment[]) => void;
  /** LiveEvent `archiveComments` (過去コメント) の処理 */
  handleArchiveComments: (comments: NNDDREComment[], done: boolean) => void;
  /** 追っかけ再生に切り替わったとき、件数の上限で描画エンジンから外したコメントを入れ直す */
  restoreTrimmedComments: () => void;
}

/**
 * 生放送で届くコメント (生コメント・過去コメント) を描画エンジンとコメントリストへ流すフック。
 * 生コメントと過去コメントの重複を除き、届くのが遅れた生コメントは「今」に寄せて流す。
 */
export function useLiveCommentFeed({
  rendererRef,
  currentVposRef,
  isTimeshiftRef,
  chasePlayAvailableRef,
  chasePlayRef,
  commentFetchModeRef,
  loadedRangesRef,
  droppedBeforeRef,
  addListItems,
  setArchiveLoading
}: LiveCommentFeedOptions): LiveCommentFeed {
  /** 生コメントの投稿→受信の最小の遅れ (ms)。PC とサーバーの時計のずれの推定に使う */
  const minArrivalDelayRef = useRef(Infinity);
  /** 受信した生コメント (描画用に調整済み。key は調整前の重複判定キー) と、過去コメントとの重複判定キー */
  const liveAddedRef = useRef<Array<{ key: string; comment: NNDDREComment }>>([]);
  const liveKeysRef = useRef(new Set<string>());
  /** 過去コメント (取得順)。描画エンジンへは並べ替えてから渡す */
  const archiveRef = useRef<NNDDREComment[]>([]);
  const archiveFlushTimer = useRef<number | null>(null);
  /** 最後に描画エンジンへ渡したときの過去コメントの件数 */
  const appliedArchiveCountRef = useRef(0);

  const handleLiveComments = useCallback(
    (received: NNDDREComment[]): void => {
      // 「接続し直す」のあとは直近の分がもう一度届くので、受信済みのものを除く
      const comments = received.filter((c) => !liveKeysRef.current.has(commentKey(c)));
      if (comments.length === 0) return;
      // コメントサーバーからの到着は投稿時刻より遅れるため、そのまま渡すと
      // 「既に流れ始めていたはずの位置」= 画面の途中から出現する。
      // 既に出現済みのはずのものは、出現時刻 (vpos - 1秒) が今になるよう寄せて右端から流す
      const nowMs = currentVposRef.current() * 10;
      const arrivedAtMs = Date.now();
      // 投稿→受信の遅れ。PC の時計がずれていても判定できるよう、これまでの最小の遅れを基準にする
      for (const c of comments) {
        if (c.date > 0) minArrivalDelayRef.current = Math.min(minArrivalDelayRef.current, arrivedAtMs - c.date * 1000);
      }
      const adjusted = comments.map(alignNaka).map((c) => {
        // 投稿から時間が経って届いたもの (直前区間のまとめ読み等) は元の時刻のまま
        const realtime =
          c.date > 0 && arrivedAtMs - c.date * 1000 - minArrivalDelayRef.current <= REALTIME_ARRIVAL_MS;
        // 出現時刻が今になる vpos (流れコメントは 1 秒前に出現するので +1 秒)
        const appearMs = nowMs + (c.positionCommand === CommentPosition.NAKA ? NAKA_LEAD_MS : 0);
        return realtime && c.vposMs < appearMs && appearMs - c.vposMs <= LATE_COMMENT_WINDOW_MS
          ? { ...c, vposMs: Math.ceil(appearMs) }
          : c;
      });
      // 追っかけ再生に切り替えられるときは、巻き戻して流す分も残す
      const keep = chasePlayAvailableRef.current ? MAX_LIVE_COMMENTS : LIVE_KEEP_WITHOUT_REWIND;
      // 巻き戻している間は、見ている位置のコメントを押し出さないよう捨てない (戻ったあとの追加で減らす)
      rendererRef.current?.addComments(adjusted, chasePlayRef.current ? Infinity : keep);
      // 過去コメントとの突き合わせ用に受信分を覚えておく
      const live = liveAddedRef.current;
      comments.forEach((c, i) => {
        const key = commentKey(c);
        live.push({ key, comment: adjusted[i] });
        liveKeysRef.current.add(key);
      });
      // 届くたびに詰め直さないよう、1 割超えてからまとめて捨てる
      if (live.length > keep * 1.1) {
        for (const x of live.splice(0, live.length - keep)) liveKeysRef.current.delete(x.key);
        if (chasePlayAvailableRef.current) {
          droppedBeforeRef.current = Math.max(droppedBeforeRef.current, live[0].comment.vposMs);
        }
      }
      addListItems(comments.map((c) => ({ key: commentKey(c), vposMs: c.vposMs, comment: c })));
    },
    [currentVposRef, rendererRef, chasePlayAvailableRef, chasePlayRef, droppedBeforeRef, addListItems]
  );

  /** 放送中: 開いた時点より前のコメント + 受信済みの生コメント (重複は生コメント側を優先) を描画エンジンへ渡す */
  const applyLive = useCallback((): void => {
    const past = archiveRef.current.filter((c) => !liveKeysRef.current.has(commentKey(c))).map(alignNaka);
    const merged = [...past, ...liveAddedRef.current.map((x) => x.comment)];
    rendererRef.current?.setComments(chasePlayRef.current ? merged : merged.slice(-MAX_LIVE_COMMENTS));
  }, [rendererRef, chasePlayRef]);

  const restoreTrimmedComments = useCallback((): void => {
    if (archiveRef.current.length + liveAddedRef.current.length > MAX_LIVE_COMMENTS) applyLive();
  }, [applyLive]);

  const handleArchiveComments = useCallback(
    (comments: NNDDREComment[], done: boolean): void => {
      if (comments.length > 0) archiveRef.current = archiveRef.current.concat(comments);
      if (done) setArchiveLoading(false);
      addListItems(comments.map((c) => ({ key: commentKey(c), vposMs: c.vposMs, comment: c })));
      // ページ毎に届くので、まとめてからエンジンへ渡す (setComments は毎回作り直しになる)
      const delay = done
        ? 0
        : commentFetchModeRef.current === 'seek' || droppedBeforeRef.current > -Infinity
          ? 300
          : ARCHIVE_APPLY_INTERVAL_MS;
      if (archiveFlushTimer.current !== null) {
        // 全件取得では、届くたびに待ち時間を数え直さない (数え直すと、取り終わるまで一度も反映されない)
        if (delay === ARCHIVE_APPLY_INTERVAL_MS) return;
        window.clearTimeout(archiveFlushTimer.current);
      }
      archiveFlushTimer.current = window.setTimeout(() => {
        archiveFlushTimer.current = null;
        // 周辺取得では同じ範囲を重ねて取得することがあるので重複を除く
        const unique = new Map(archiveRef.current.map((c) => [commentKey(c), c]));
        // 取得済みのコメントしか届かなかったら、エンジンは作り直さない
        if (unique.size === appliedArchiveCountRef.current) {
          archiveRef.current = [...unique.values()];
          return;
        }
        const all = [...unique.values()].sort((a, b) => a.vposMs - b.vposMs);
        const sorted = trimLiveComments(
          all,
          isTimeshiftRef.current || chasePlayRef.current ? currentVposRef.current() * 10 : null
        );
        archiveRef.current = sorted;
        appliedArchiveCountRef.current = sorted.length;
        if (sorted !== all) {
          // 捨てた範囲へシークしたときに取り直せるよう、取得済みの範囲から外す
          const from = sorted[0] === all[0] ? -Infinity : sorted[0].vposMs;
          const to = sorted[sorted.length - 1] === all[all.length - 1] ? Infinity : sorted[sorted.length - 1].vposMs;
          loadedRangesRef.current = clipRanges(loadedRangesRef.current, from, to);
        }
        if (isTimeshiftRef.current) {
          rendererRef.current?.setComments(sorted.map(alignNaka));
        } else {
          applyLive();
        }
      }, delay);
    },
    [
      setArchiveLoading,
      addListItems,
      applyLive,
      isTimeshiftRef,
      chasePlayRef,
      rendererRef,
      commentFetchModeRef,
      currentVposRef,
      loadedRangesRef,
      droppedBeforeRef
    ]
  );

  useEffect(
    () => () => {
      if (archiveFlushTimer.current !== null) window.clearTimeout(archiveFlushTimer.current);
      archiveFlushTimer.current = null;
    },
    []
  );

  return { handleLiveComments, handleArchiveComments, restoreTrimmedComments };
}
