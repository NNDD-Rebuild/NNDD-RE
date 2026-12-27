import { useCallback, useEffect, useRef, useState } from 'react';
import type { MutableRefObject } from 'react';
import type { LiveCommentRange, LiveListItem } from '@shared/types';
import { clipRanges, pushToCommentWindow, trimLiveComments } from './liveCommentUtils';

/** コメントリストの並び替え・再描画をまとめる間隔 (ms) */
const LIST_FLUSH_MS = 300;

export interface LiveCommentListOptions {
  /** 今映っている映像の vpos (1/100秒) を返す関数 */
  currentVposRef: MutableRefObject<() => number>;
  isTimeshiftRef: MutableRefObject<boolean>;
  /** 追っかけ再生 (巻き戻し) 中か */
  chasePlayRef: MutableRefObject<boolean>;
  /** 周辺取得で取得済みの範囲。行を捨てたら縮める */
  loadedRangesRef: MutableRefObject<LiveCommentRange[]>;
  /** 放送中に件数の上限で捨てたコメントの、最後の位置 (vpos ms) */
  droppedBeforeRef: MutableRefObject<number>;
  /** コメントウィンドウへ全件 (snapshot) を送る */
  sendSnapshotRef: MutableRefObject<() => void>;
}

export interface LiveCommentList {
  /** コメントリストの全行 (vposMs 昇順。LIST_FLUSH_MS ごとに更新) */
  listItems: LiveListItem[];
  /** コメントリストの全行 (最新。並べ替えは flush 時) */
  listItemsRef: MutableRefObject<LiveListItem[]>;
  /** コメントウィンドウへ未送信の追加分 */
  pendingPushRef: MutableRefObject<LiveListItem[]>;
  /** コメントウィンドウ (フロート) が開いて snapshot 送信済みか */
  commentWindowOpenRef: MutableRefObject<boolean>;
  addListItems: (items: LiveListItem[]) => void;
}

/**
 * 生放送のコメントリスト (コメント + お知らせ) の行を貯めるフック。
 * 開いているコメントウィンドウへは追加分だけ送る。
 * 件数の上限を超えたら、放送中は古い行から、タイムシフトは再生位置から遠い行から捨てる。
 * 巻き戻している間は、見ている位置の行を捨てないよう、低遅延の視聴に戻るまで待つ。
 */
export function useLiveCommentList({
  currentVposRef,
  isTimeshiftRef,
  chasePlayRef,
  loadedRangesRef,
  droppedBeforeRef,
  sendSnapshotRef
}: LiveCommentListOptions): LiveCommentList {
  /** コメントリストの全行 (vposMs 昇順) と重複判定用キー */
  const listItemsRef = useRef<LiveListItem[]>([]);
  const listKeysRef = useRef(new Set<string>());
  const listFlushTimer = useRef<number | null>(null);
  /** コメントウィンドウ (フロート) が開いて snapshot 送信済みか / 未送信の追加分 */
  const commentWindowOpenRef = useRef(false);
  const pendingPushRef = useRef<LiveListItem[]>([]);
  const [listItems, setListItems] = useState<LiveListItem[]>([]);

  /**
   * コメントリストへ行を追加する。過去コメントと生コメントは同じキーになるので重複は自然に除かれる。
   * 並べ替えと再描画は LIST_FLUSH_MS ごとにまとめる
   */
  const addListItems = useCallback((items: LiveListItem[]) => {
    for (const it of items) {
      if (listKeysRef.current.has(it.key)) continue;
      listKeysRef.current.add(it.key);
      listItemsRef.current.push(it);
      pendingPushRef.current.push(it);
    }
    if (listFlushTimer.current !== null) return;
    listFlushTimer.current = window.setTimeout(() => {
      listFlushTimer.current = null;
      listItemsRef.current.sort((a, b) => a.vposMs - b.vposMs);
      const kept = chasePlayRef.current
        ? listItemsRef.current
        : trimLiveComments(listItemsRef.current, isTimeshiftRef.current ? currentVposRef.current() * 10 : null);
      const trimmed = kept !== listItemsRef.current;
      if (trimmed) {
        if (!isTimeshiftRef.current) {
          droppedBeforeRef.current = Math.max(droppedBeforeRef.current, kept[0].vposMs);
          loadedRangesRef.current = clipRanges(loadedRangesRef.current, kept[0].vposMs);
        }
        listItemsRef.current = kept;
        listKeysRef.current = new Set(kept.map((it) => it.key));
      }
      setListItems([...kept]);
      // コメントウィンドウへは追加分だけ送る。行を捨てたときは全件を送り直して揃える
      if (commentWindowOpenRef.current && trimmed) {
        sendSnapshotRef.current();
      } else if (commentWindowOpenRef.current && pendingPushRef.current.length > 0) {
        pushToCommentWindow({ type: 'append', items: pendingPushRef.current });
      }
      pendingPushRef.current = [];
    }, LIST_FLUSH_MS);
    // 引数はすべて ref で不変
  }, []);

  useEffect(
    () => () => {
      if (listFlushTimer.current !== null) window.clearTimeout(listFlushTimer.current);
      listFlushTimer.current = null;
    },
    []
  );

  return { listItems, listItemsRef, pendingPushRef, commentWindowOpenRef, addListItems };
}
