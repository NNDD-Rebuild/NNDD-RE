import { useCallback, useEffect, useRef, useState, type Dispatch, type MutableRefObject, type SetStateAction } from 'react';
import type { NNDDREComment, PlayerLocalFiles } from '@shared/types';
import { IpcChannel } from '@shared/types';
import type { PlayInfo } from './playerUtils';

/**
 * コメント一覧ウィンドウ (別ウィンドウ) との連携。
 *  - コメント配列のプッシュ
 *  - ウィンドウからのシーク要求 / 過去コメント配列の受信
 *  - 動画読み込み完了時の自動オープン (設定 player.commentListDisplay = 'window')
 *
 * 再生位置のプッシュ (COMMENT_WINDOW_TIME) は usePlaybackTicker が行う。
 *
 * @returns コメント一覧ウィンドウを開く関数
 */
export function useCommentWindow({
  comments,
  localCommentXmlPath,
  localIchibaHtmlPath,
  playInfoRef,
  videoElementRef,
  setPastComments,
  setShowPastComments,
  loading,
  src,
  audioOnly,
  commentListDisplay,
  viewerId,
  isWebPlayer,
  onLocalCommentsRefetched
}: {
  comments: NNDDREComment[];
  localCommentXmlPath: string | undefined;
  localIchibaHtmlPath: string | undefined;
  playInfoRef: MutableRefObject<PlayInfo | null>;
  videoElementRef: MutableRefObject<HTMLVideoElement | null>;
  setPastComments: Dispatch<SetStateAction<NNDDREComment[]>>;
  setShowPastComments: Dispatch<SetStateAction<boolean>>;
  loading: boolean;
  src: string;
  audioOnly: boolean;
  commentListDisplay: 'tab' | 'window';
  /** ログイン中の自分のユーザーID (自分のコメントを強調するため) */
  viewerId: string | undefined;
  isWebPlayer: boolean;
  /** コメントウィンドウで、再生中のローカル動画のコメントを取り直したときに呼ぶ */
  onLocalCommentsRefetched: (files: PlayerLocalFiles) => void;
}): () => void {
  // 値は参照していないが、オープン成功時の再描画を元の実装どおり維持するため残している
  const [, setCommentWindowOpen] = useState(false);

  // 変更時にプッシュ (ウィンドウが開いていれば main が転送)。
  // DL 済み動画では viewerId がウィンドウを開いた後に決まることがあるため、コメントと一緒に送り直す
  useEffect(() => {
    window.nndd.send(IpcChannel.COMMENT_WINDOW_PUSH, comments, viewerId);
  }, [comments, viewerId]);

  // コメントウィンドウからのシーク要求を受信
  useEffect(() => {
    const off = window.nndd.on(
      IpcChannel.PLAYER_SEEK,
      (timeSec: number) => {
        const v = videoElementRef.current;
        if (v) v.currentTime = timeSec;
      }
    );
    return off;
  }, []);

  // コメントウィンドウからの過去コメント配列を受信
  useEffect(() => {
    const off = window.nndd.on(
      IpcChannel.PLAYER_PAST_COMMENTS,
      (cs: NNDDREComment[] | null) => {
        if (cs === null || cs.length === 0) {
          // 既に空なら参照を変えない (ウィンドウを開いた時の null 通知でコメント描画エンジンが再構築されるのを防ぐ)
          setPastComments((prev) => (prev.length === 0 ? prev : []));
          setShowPastComments(false);
        } else {
          setPastComments(cs);
          setShowPastComments(true);
        }
      }
    );
    return off;
  }, []);

  // コメントウィンドウでの取り直しを反映する。取得中に別の動画へ切り替わっていたら何もしない
  const onRefetchedRef = useRef(onLocalCommentsRefetched);
  onRefetchedRef.current = onLocalCommentsRefetched;
  useEffect(() => {
    return window.nndd.on(IpcChannel.PLAYER_COMMENTS_REFETCHED, (videoId: string, files: PlayerLocalFiles) => {
      if (playInfoRef.current?.videoId === videoId && localCommentXmlPathRef.current) onRefetchedRef.current(files);
    });
  }, []);

  const commentsRef = useRef<NNDDREComment[]>([]);
  useEffect(() => { commentsRef.current = comments; }, [comments]);

  const localCommentXmlPathRef = useRef<string | undefined>(undefined);
  useEffect(() => {
    localCommentXmlPathRef.current = localCommentXmlPath;
  }, [localCommentXmlPath]);

  const localIchibaHtmlPathRef = useRef<string | undefined>(undefined);
  useEffect(() => {
    localIchibaHtmlPathRef.current = localIchibaHtmlPath;
  }, [localIchibaHtmlPath]);

  const viewerIdRef = useRef<string | undefined>(undefined);
  useEffect(() => {
    viewerIdRef.current = viewerId;
  }, [viewerId]);

  /** このプレイヤーで一度でも開いたか */
  const openedOnceRef = useRef(false);
  const openCommentWindow = useCallback((): void => {
    openedOnceRef.current = true;
    const info = playInfoRef.current;
    window.nndd
      .invoke(IpcChannel.COMMENT_WINDOW_OPEN, {
        videoId: info?.videoId ?? '',
        title: info?.title ?? '',
        comments: commentsRef.current,
        localCommentXmlPath: localCommentXmlPathRef.current,
        ichibaHtmlPath: localIchibaHtmlPathRef.current,
        viewerId: viewerIdRef.current
      })
      .then(() => setCommentWindowOpen(true))
      .catch(() => {});
  }, []); // commentsRef は ref なので deps 不要

  // 動画が変わったとき (loading 完了 + src セット) に自動オープン
  // (上の ref 同期 effect より後に置くこと。openCommentWindow は ref の最新値を読む)
  const autoOpenDoneRef = useRef(false);
  useEffect(() => {
    if (loading || !src) {
      autoOpenDoneRef.current = false; // リセット: 次の動画でまた発火可能に
      return;
    }
    if (autoOpenDoneRef.current) return;
    autoOpenDoneRef.current = true;
    if (commentListDisplay !== 'window' || audioOnly || isWebPlayer) return;
    if (!openedOnceRef.current) {
      openCommentWindow();
      return;
    }
    // 開いたあとユーザーが閉じていたら、次の動画では開き直さない (閉じると main がこの設定を false にする)
    const info = playInfoRef.current;
    window.nndd
      .invoke<boolean>(IpcChannel.CONFIG_GET, 'player.commentWindowAutoOpen')
      .then((stillOpen) => {
        if (stillOpen && playInfoRef.current === info) openCommentWindow();
      })
      .catch(() => {});
  }, [loading, src, commentListDisplay, openCommentWindow, audioOnly]);

  return openCommentWindow;
}
