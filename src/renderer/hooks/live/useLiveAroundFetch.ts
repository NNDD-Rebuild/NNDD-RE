import { useCallback, useEffect, useRef } from 'react';
import type { Dispatch, MutableRefObject, RefObject, SetStateAction } from 'react';
import type { LiveCommentRange, LiveProgramInfo, LiveStartResult } from '@shared/types';
import { IpcChannel } from '@shared/types';

/**
 * 周辺取得モード: 再生位置の前後この範囲 (ms) のコメントが無ければ取得する。
 * main 側 (LiveSession.fetchCommentsAround) は 1 回の取得でこれより広い範囲 (60 秒前〜300 秒後) を取る
 */
const AROUND_NEED_BEFORE_MS = 30_000;
const AROUND_NEED_AFTER_MS = 60_000;
/** 確認の間隔 (ms) */
const CHECK_INTERVAL_MS = 2000;
/** 取得に失敗したあと次に試すまでの時間の上限 (ms)。失敗が続くたびに倍にしていく */
const MAX_RETRY_DELAY_MS = 60_000;

export interface LiveAroundFetchOptions {
  videoRef: RefObject<HTMLVideoElement>;
  programRef: MutableRefObject<LiveProgramInfo | null>;
  isTimeshiftRef: MutableRefObject<boolean>;
  commentFetchModeRef: MutableRefObject<LiveStartResult['commentFetchMode']>;
  /** 視聴開始 (接続) した時刻 (unix ms)。これ以降のコメントは生コメントで届く */
  connectedAtRef: MutableRefObject<number>;
  /** 今映っている映像の vpos (1/100秒) を返す関数 */
  currentVposRef: MutableRefObject<() => number>;
  /** 取得済みの範囲 (vpos ms)。コメントを件数の上限で捨てたときは、useLiveCommentFeed が縮める */
  loadedRangesRef: MutableRefObject<LiveCommentRange[]>;
  /** 追っかけ再生 (巻き戻し) 中か */
  chasePlayRef: MutableRefObject<boolean>;
  /** 放送中に件数の上限で捨てたコメントの、最後の位置 (vpos ms)。巻き戻したら、全件取得の番組でもここまでは取り直す */
  droppedBeforeRef: MutableRefObject<number>;
  setArchiveLoading: Dispatch<SetStateAction<boolean>>;
}

/**
 * 周辺取得モード (コメントが多い番組) で、再生位置の前後のコメントを必要に応じて取得するフック。
 * 2 秒ごとと、シーク完了時に確認する。
 */
export function useLiveAroundFetch({
  videoRef,
  programRef,
  isTimeshiftRef,
  commentFetchModeRef,
  connectedAtRef,
  currentVposRef,
  loadedRangesRef,
  chasePlayRef,
  droppedBeforeRef,
  setArchiveLoading
}: LiveAroundFetchOptions): void {
  const aroundFetchingRef = useRef(false);
  /** 続けて失敗した回数と、次に試してよい時刻 */
  const failureRef = useRef({ count: 0, retryAt: 0 });

  /**
   * 周辺取得モード (コメントが多い番組): 再生位置の前後のコメントが未取得なら取得する。
   * シーク時と、再生が取得済み範囲の端に近づいたときに呼ばれる
   */
  const ensureCommentsAround = useCallback(async (): Promise<void> => {
    const droppedBefore = chasePlayRef.current ? droppedBeforeRef.current : -Infinity;
    if ((commentFetchModeRef.current !== 'seek' && droppedBefore === -Infinity) || aroundFetchingRef.current) return;
    const base = programRef.current?.vposBaseTimeMs;
    if (!base) return;
    const pos = currentVposRef.current() * 10;
    // 番組の開始より前は取得できないので、必要な範囲に含めない
    const needFrom = Math.max(0, pos - AROUND_NEED_BEFORE_MS);
    if (commentFetchModeRef.current !== 'seek' && needFrom >= droppedBefore) return;
    // 放送中は接続した時刻より後のコメントは生コメントで届くので、そこまで (件数の上限で捨てた分があれば、そこまで) で足りる
    const needTo = isTimeshiftRef.current
      ? pos + AROUND_NEED_AFTER_MS
      : Math.min(pos + AROUND_NEED_AFTER_MS, Math.max(connectedAtRef.current - base, droppedBefore));
    if (needTo <= needFrom) return;
    const covered = loadedRangesRef.current.some((r) => r.fromVposMs <= needFrom && r.toVposMs >= needTo);
    if (covered || Date.now() < failureRef.current.retryAt) return;
    aroundFetchingRef.current = true;
    setArchiveLoading(true);
    let failed = true;
    try {
      const range = await window.nndd.invoke<LiveCommentRange | null>(
        IpcChannel.LIVE_FETCH_COMMENTS_AROUND,
        Math.max(0, pos)
      );
      if (range) {
        failed = false;
        // コメントが多く、ページ数の上限で必要な範囲の始点まで届かないことがある。
        // 同じ位置から取り直しても結果は変わらないので、必要だった範囲は取得済みとして扱う
        loadedRangesRef.current.push({
          fromVposMs: Math.min(range.fromVposMs, needFrom),
          toVposMs: Math.max(range.toVposMs, needTo)
        });
      }
    } catch (e) {
      console.warn('fetch comments around failed', e);
    } finally {
      const count = failed ? failureRef.current.count + 1 : 0;
      failureRef.current = {
        count,
        retryAt: failed ? Date.now() + Math.min(CHECK_INTERVAL_MS * 2 ** (count - 1), MAX_RETRY_DELAY_MS) : 0
      };
      aroundFetchingRef.current = false;
      setArchiveLoading(false);
    }
    // 引数は ref と state の setter で不変。分割前と同じくマウント時の関数を使い続ける
  }, []);

  useEffect(() => {
    const t = window.setInterval(() => void ensureCommentsAround(), CHECK_INTERVAL_MS);
    const video = videoRef.current;
    const onSeeked = (): void => void ensureCommentsAround();
    video?.addEventListener('seeked', onSeeked);
    return () => {
      window.clearInterval(t);
      video?.removeEventListener('seeked', onSeeked);
    };
  }, [ensureCommentsAround]);
}
