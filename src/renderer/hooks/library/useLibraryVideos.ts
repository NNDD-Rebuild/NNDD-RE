import { useEffect, useRef, useState } from 'react';
import type { NNDDREVideo } from '@shared/types';
import { toUserFriendlyErrorMessage } from '@shared/utils/errorMessage';
import { useAppStore } from '@renderer/store/useAppStore';

/** DL 完了による再読み込みをまとめる間隔。一括DLで短い動画やコメントだけの取得が続くと、完了のたびに全件を読み直すことになるため */
const DOWNLOAD_RELOAD_DELAY_MS = 1500;

/**
 * ライブラリタブの動画一覧 + フォルダ一覧の読み込み。
 * 初回マウント時・ライブラリタブに戻ったとき・DL 完了時に reload する。
 * effect はこの順で宣言する (元の LibraryView 内と同じ順序): 初回ロード → タブ復帰 → DL 完了の購読。
 */
export function useLibraryVideos() {
  const [videos, setVideos] = useState<NNDDREVideo[]>([]);
  /** 「コメントのみ」で取得した (動画ファイルを持たない) 動画 */
  const [commentOnlyVideos, setCommentOnlyVideos] = useState<NNDDREVideo[]>([]);
  const [loading, setLoading] = useState(true);
  /** 最後の読み込みに失敗したときの理由 (一覧は前の内容のまま) */
  const [loadError, setLoadError] = useState<string | null>(null);
  const [fsFolders, setFsFolders] = useState<string[]>([]);

  // 再読み込みは表示中の一覧を残したまま裏で差し替える (「読み込み中…」表示にすると
  // 一覧がアンマウントされスクロール位置が失われるため、それは初回ロード時だけ)。
  // 連続で呼ばれた場合は最後に投げた要求の結果だけを反映する。
  const reloadSeqRef = useRef(0);
  const reload = (): void => {
    const seq = ++reloadSeqRef.current;
    const fixDates = (rows: NNDDREVideo[]): NNDDREVideo[] =>
      rows.map((v) => ({
        ...v,
        modificationDate: new Date(v.modificationDate),
        creationDate: new Date(v.creationDate),
        lastPlayDate: v.lastPlayDate ? new Date(v.lastPlayDate) : null,
        pubDate: v.pubDate ? new Date(v.pubDate) : null
      }));
    Promise.all([
      window.nndd.invoke<NNDDREVideo[]>(window.nndd.channels.LIBRARY_LIST),
      window.nndd.invoke<string[]>(window.nndd.channels.LIBRARY_FOLDER_LIST),
      window.nndd.invoke<NNDDREVideo[]>(window.nndd.channels.LIBRARY_LIST_COMMENT_ONLY)
    ])
      .then(([rows, dirs, commentOnlyRows]) => {
        if (seq !== reloadSeqRef.current) return;
        setVideos(fixDates(rows));
        setCommentOnlyVideos(fixDates(commentOnlyRows));
        setFsFolders(dirs);
        setLoadError(null);
        setLoading(false);
      })
      .catch((e: unknown) => {
        if (seq !== reloadSeqRef.current) return;
        setLoadError(toUserFriendlyErrorMessage(e));
        setLoading(false);
      });
  };

  useEffect(reload, []);

  // タブ切替ではアンマウントせず状態 (選択フォルダ・検索語・スクロール位置等) を保持する。
  // 非表示中にプレイヤー側で再生回数・お気に入り等が変わっている可能性があるため、
  // ライブラリタブに戻ったときは裏で最新の一覧を取り直す。
  const activeTab = useAppStore((s) => s.activeTab);
  const wasActiveRef = useRef(activeTab === 'library');
  useEffect(() => {
    const isActive = activeTab === 'library';
    if (isActive && !wasActiveRef.current) reload();
    wasActiveRef.current = isActive;
  }, [activeTab]);

  useEffect(() => {
    let timer: number | null = null;
    const off = window.nndd.on(
      window.nndd.channels.DOWNLOAD_PROGRESS_EVENT,
      (...args: unknown[]) => {
        const item = args[0] as { status?: string } | null;
        if (item?.status !== 'success' || timer !== null) return;
        timer = window.setTimeout(() => {
          timer = null;
          reload();
        }, DOWNLOAD_RELOAD_DELAY_MS);
      }
    );
    return () => {
      off();
      if (timer !== null) window.clearTimeout(timer);
    };
  }, []);

  return { videos, setVideos, commentOnlyVideos, setCommentOnlyVideos, loading, loadError, fsFolders, reload };
}
