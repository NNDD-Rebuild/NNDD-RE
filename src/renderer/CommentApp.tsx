import { useCallback, useEffect, useRef, useState } from 'react';
import type { NNDDREComment, PlayerLocalFiles } from '@shared/types';
import { toUserFriendlyErrorMessage } from '@shared/utils/errorMessage';
import { IpcChannel } from '@shared/types';
import { CommentList } from './components/player/CommentList';
import { isSavedLiveId } from '@shared/utils/liveId';
import { readLocalComments } from './hooks/player/playerUtils';
import type { CommentSelectRequest } from './util/commentKey';
import { ensureCommandResolved } from './util/commentCommands';
import { useNgList } from './hooks/player/useNgList';
import { useApplyTheme } from './hooks/useApplyTheme';

interface InitData {
  videoId: string;
  title: string;
  comments: NNDDREComment[];
  localCommentXmlPath?: string;
  ichibaHtmlPath?: string;
  viewerId?: string;
}

type Tab = 'comments' | 'pastComments';

/** 分割チャンクサイズ (過去コメント非同期ロード用) */
const CHUNK_SIZE = 2000;

/**
 * コメント一覧専用ウィンドウのルートコンポーネント。
 * タブ: コメントリスト (今ログ) | 過去コメント
 */
export default function CommentApp(): JSX.Element {
  const [videoId, setVideoId] = useState('');
  const [title, setTitle] = useState('コメント一覧');
  const [comments, setComments] = useState<NNDDREComment[]>([]);
  const [currentTimeSec, setCurrentTimeSec] = useState(0);
  /** プレイヤーの映像の上でクリックしたコメント */
  const [commentSelect, setCommentSelect] = useState<CommentSelectRequest | null>(null);
  const { ngList, addNg: handleAddNg, removeNg: handleRemoveNg } = useNgList();
  const [tab, setTab] = useState<Tab>('comments');
  const [localXmlPath, setLocalXmlPath] = useState<string | undefined>(undefined);
  const [viewerId, setViewerId] = useState<string | undefined>(undefined);
  const [ichibaHtmlPath, setIchibaHtmlPath] = useState<string | undefined>(undefined);

  // 過去コメント
  const now = new Date();
  const localDateStr = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
  const localTimeStr = `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;
  const [pastComments, setPastComments] = useState<NNDDREComment[]>([]);
  /** プレイヤーに描画させる過去コメント。一覧は少しずつ増やすが、こちらは最初から全件を入れて 1 回だけ送る */
  const [pastForPlayer, setPastForPlayer] = useState<NNDDREComment[]>([]);
  const [pastDateFrom, setPastDateFrom] = useState('');
  const [pastTimeFrom, setPastTimeFrom] = useState('00:00');
  const [pastDate, setPastDate] = useState(localDateStr);
  const [pastTime, setPastTime] = useState(localTimeStr);
  const [pastLoading, setPastLoading] = useState(false);
  const [pastError, setPastError] = useState<string | null>(null);
  // ストリーミング時の過去コメント取得件数上限
  const [pastFetchMaxCount, setPastFetchMaxCount] = useState(10_000);
  const [pastProgressMsg, setPastProgressMsg] = useState<string | null>(null);

  /** 動画が変わるたびに増える番号 */
  const videoSeqRef = useRef(0);
  /** 過去コメントの取得ごとに増える番号。動画の切り替えや取り直しのあとに届いた、前の結果を捨てる */
  const pastSeqRef = useRef(0);

  useApplyTheme();

  // 過去コメント取得 (ストリーミング時) の進捗通知を購読
  useEffect(() => {
    return window.nndd.on(IpcChannel.PAST_COMMENT_FETCH_PROGRESS, (...args: unknown[]) => {
      setPastProgressMsg(args[0] as string);
    });
  }, []);

  // 初期化データ受信 (ウィンドウ起動 / 動画切替)
  useEffect(() => {
    const off = window.nndd.on(
      IpcChannel.COMMENT_WINDOW_INIT,
      (data: InitData) => {
        videoSeqRef.current++;
        pastSeqRef.current++;
        setVideoId(data.videoId);
        setTitle(data.title);
        setComments(data.comments.map(ensureCommandResolved));
        setLocalXmlPath(data.localCommentXmlPath);
        setIchibaHtmlPath(data.ichibaHtmlPath);
        setViewerId(data.viewerId);
        setCurrentTimeSec(0);
        setPastComments([]);
        setPastForPlayer([]);
        setPastError(null);
        setPastLoading(false);
        setPastProgressMsg(null);
        setTab('comments');
        document.title = `コメント一覧 — ${data.title}`;
        window.nndd.send(IpcChannel.COMMENT_WINDOW_PAST_PUSH, null);
      }
    );
    return off;
  }, []);

  // コメント配列プッシュ
  useEffect(() => {
    const off = window.nndd.on(
      IpcChannel.COMMENT_WINDOW_PUSH,
      (cs: NNDDREComment[], id?: string) => {
        setComments(cs.map(ensureCommandResolved));
        setViewerId(id);
      }
    );
    return off;
  }, []);

  // IPC リスナー登録完了を main に通知 (初期化データ送信のトリガー)。
  // ready-to-show は renderer 初回描画完了時に発火するが、React の
  // useEffect 実行より先行することがあるため、能動的な握手で取りこぼしを防ぐ。
  useEffect(() => {
    window.nndd.send(IpcChannel.COMMENT_WINDOW_READY);
  }, []);

  // 映像の上でクリックしたコメント
  useEffect(() => {
    return window.nndd.on(IpcChannel.COMMENT_WINDOW_SELECT, (r: CommentSelectRequest) => setCommentSelect(r));
  }, []);

  // 再生位置プッシュ
  useEffect(() => {
    const off = window.nndd.on(
      IpcChannel.COMMENT_WINDOW_TIME,
      (timeSec: number) => setCurrentTimeSec(timeSec)
    );
    return off;
  }, []);

  // タブ切替時に過去コメントの有効/無効をプレイヤーに通知
  const prevTabRef = useRef<Tab>(tab);
  useEffect(() => {
    const prev = prevTabRef.current;
    prevTabRef.current = tab;
    if (tab === 'pastComments') {
      // 0 件なら null を送り、前に取得した過去コメントを消して、今のコメントの表示に戻す
      window.nndd.send(IpcChannel.COMMENT_WINDOW_PAST_PUSH, pastForPlayer.length > 0 ? pastForPlayer : null);
    } else if (prev === 'pastComments') {
      window.nndd.send(IpcChannel.COMMENT_WINDOW_PAST_PUSH, null);
    }
  }, [tab, pastForPlayer]);

  const handleSeek = useCallback((timeSec: number): void => {
    window.nndd.send(IpcChannel.COMMENT_WINDOW_SEEK, timeSec);
  }, []);

  const handleRefetch = useCallback(async (): Promise<string | undefined> => {
    if (!videoId || !localXmlPath) return;
    const seq = videoSeqRef.current;
    // 差分取得 + 今コメ更新
    const result = await window.nndd.invoke<{ added: number; incomplete: boolean; files: PlayerLocalFiles }>(
      IpcChannel.PAST_COMMENT_REFETCH,
      videoId,
      localXmlPath
    );
    // 動画を開いたときと同じ形で読み直す。取得中に別の動画へ切り替わっていたら書き換えない
    const cs = await readLocalComments(result.files, isSavedLiveId(videoId));
    if (cs && seq === videoSeqRef.current) setComments(cs);
    // 動画の上に流れるコメントも読み直させる
    window.nndd.send(IpcChannel.COMMENT_WINDOW_REFETCHED, videoId, result.files);
    return `+${result.added} 件追加${result.incomplete ? ' (途中で切れました。もう一度実行すると続きを取得します)' : ''}`;
  }, [videoId, localXmlPath]);

  const getWhenUnixSec = useCallback((): number => {
    try {
      return Math.floor(new Date(`${pastDate}T${pastTime}`).getTime() / 1000);
    } catch {
      return Math.floor(Date.now() / 1000);
    }
  }, [pastDate, pastTime]);

  const getFromUnixSec = useCallback((): number => {
    if (!pastDateFrom) return 0;
    try {
      return Math.floor(new Date(`${pastDateFrom}T${pastTimeFrom}`).getTime() / 1000);
    } catch {
      return 0;
    }
  }, [pastDateFrom, pastTimeFrom]);

  /**
   * 取得済みコメントを CHUNK_SIZE ずつ非同期で state に積み込む (大量データの表示用)。
   * プレイヤー側への描画用のプッシュは、タブと pastForPlayer を見る上の effect が行う。
   */
  const loadPastCommentsChunked = useCallback((cs: NNDDREComment[], seq: number): void => {
    const resolved = cs.map(ensureCommandResolved);
    setPastForPlayer(resolved);

    if (resolved.length <= CHUNK_SIZE) {
      setPastComments(resolved);
    } else {
      setPastComments(resolved.slice(0, CHUNK_SIZE));
      let offset = CHUNK_SIZE;
      const loadNext = (): void => {
        if (seq !== pastSeqRef.current) return;
        offset += CHUNK_SIZE;
        const chunk = resolved.slice(offset - CHUNK_SIZE, offset);
        setPastComments((prev) => [...prev, ...chunk]);
        if (offset < resolved.length) {
          setTimeout(loadNext, 16);
        }
      };
      setTimeout(loadNext, 16);
    }
  }, []);

  /**
   * ローカルXMLを日時フィルタして過去コメント取得。
   */
  const handleFilterFromLocal = useCallback(async (): Promise<void> => {
    if (!localXmlPath) return;
    const seq = ++pastSeqRef.current;
    setPastLoading(true);
    setPastError(null);
    setPastComments([]);
    setPastForPlayer([]); // 取得に失敗しても、前回の分を映像に残さない
    try {
      const cs = await window.nndd.invoke<NNDDREComment[]>(
        IpcChannel.PAST_COMMENT_FETCH_LOCAL,
        localXmlPath,
        getWhenUnixSec(),
        getFromUnixSec()
      );
      if (seq === pastSeqRef.current) loadPastCommentsChunked(cs, seq);
    } catch (e) {
      if (seq === pastSeqRef.current) setPastError(toUserFriendlyErrorMessage(e));
    } finally {
      if (seq === pastSeqRef.current) setPastLoading(false);
    }
  }, [localXmlPath, getWhenUnixSec, getFromUnixSec, loadPastCommentsChunked]);

  /**
   * ストリーミング再生時、ニコニコから直接過去コメントを取得。
   * 件数上限(pastFetchMaxCount)まで取得するため、取得中は進捗を表示する。
   * From指定がある場合は取得後にクライアント側で絞り込む。
   */
  const handleFetchPastCommentsFromNico = useCallback(async (): Promise<void> => {
    if (!videoId) return;
    const seq = ++pastSeqRef.current;
    setPastLoading(true);
    setPastError(null);
    setPastComments([]);
    setPastForPlayer([]); // 取得に失敗しても、前回の分を映像に残さない
    setPastProgressMsg(null);
    try {
      const whenSec = getWhenUnixSec();
      const { comments: cs, incomplete } = await window.nndd.invoke<{ comments: NNDDREComment[]; incomplete: boolean }>(
        IpcChannel.PAST_COMMENT_FETCH,
        videoId,
        whenSec,
        pastFetchMaxCount
      );
      const fromSec = getFromUnixSec();
      const filtered = fromSec ? cs.filter((c) => c.date >= fromSec) : cs;
      if (seq !== pastSeqRef.current) return;
      loadPastCommentsChunked(filtered, seq);
      if (incomplete) setPastError('途中で切れたため、一部しか取得できませんでした');
    } catch (e) {
      if (seq === pastSeqRef.current) setPastError(toUserFriendlyErrorMessage(e));
    } finally {
      if (seq === pastSeqRef.current) setPastLoading(false);
      if (seq === pastSeqRef.current) setPastProgressMsg(null);
    }
  }, [videoId, getWhenUnixSec, getFromUnixSec, pastFetchMaxCount, loadPastCommentsChunked]);

  // handleFilterFromLocal の最新参照 (タブ自動ロード用)
  const handleFilterRef = useRef(handleFilterFromLocal);
  useEffect(() => { handleFilterRef.current = handleFilterFromLocal; }, [handleFilterFromLocal]);

  // 過去コメントタブに切替わった際に初回自動ロード
  useEffect(() => {
    if (tab !== 'pastComments') return;
    if (pastComments.length > 0 || pastLoading) return;
    if (!localXmlPath) return;
    handleFilterRef.current();
  // tab が変わった時だけ発火
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tab]);

  const handleResetDate = useCallback((): void => {
    const d = new Date();
    setPastDate(`${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`);
    setPastTime(`${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`);
  }, []);

  return (
    <div className="flex flex-col h-screen bg-nndd-bg text-nndd-text">
      <div className="shrink-0 px-3 py-1 bg-nndd-panel border-b border-nndd-border text-xs text-nndd-subtext flex items-center gap-2">
        <span className="flex-1 truncate">{title || 'コメント一覧'}</span>
        {ichibaHtmlPath && (
          <button
            onClick={() => window.nndd.invoke(IpcChannel.SYS_OPEN_PATH, ichibaHtmlPath)}
            className="shrink-0 px-2 py-0.5 bg-nndd-border rounded hover:bg-nndd-accent hover:text-white"
            title="ニコニコ市場情報を開く (旧NNDD互換ファイル)"
          >
            🛒 市場
          </button>
        )}
      </div>

      {/* タブバー */}
      <div className="flex shrink-0 border-b border-nndd-border">
        <TabButton
          label={`コメントリスト${comments.length > 0 ? ` (${comments.length.toLocaleString()})` : ''}`}
          active={tab === 'comments'}
          onClick={() => setTab('comments')}
        />
        {/* 生放送は過去コメ/今コメの区別がなく、コメントリストに全件出すので過去コメントタブは出さない */}
        {!isSavedLiveId(videoId) && (
          <TabButton
            label={`過去コメント${pastComments.length > 0 ? ` (${pastComments.length.toLocaleString()})` : ''}`}
            active={tab === 'pastComments'}
            onClick={() => setTab('pastComments')}
            tooltip="タブが開いている間は動画にも過去コメントが描画されます"
          />
        )}
      </div>

      <div className="flex-1 min-h-0 overflow-hidden">
        {tab === 'comments' ? (
          <CommentList
            comments={comments}
            selectRequest={commentSelect}
            ngList={ngList}
            myUserId={viewerId}
            onSeek={handleSeek}
            currentTimeMs={currentTimeSec * 1000}
            onAddNg={handleAddNg}
            onRemoveNg={handleRemoveNg}
            onRefetchComments={videoId && localXmlPath ? handleRefetch : undefined}
          />
        ) : (
          <div className="flex flex-col h-full min-h-0">
            <div className="shrink-0 p-2 border-b border-nndd-border bg-nndd-panel">
              <div className="flex items-center gap-1 flex-wrap mb-1">
                <span className="text-xs text-nndd-subtext w-6">From</span>
                <input
                  type="date"
                  value={pastDateFrom}
                  onChange={(e) => setPastDateFrom(e.target.value)}
                  className="text-xs bg-nndd-bg border border-nndd-border rounded px-1 py-0.5 text-nndd-text"
                />
                <input
                  type="time"
                  value={pastTimeFrom}
                  onChange={(e) => setPastTimeFrom(e.target.value)}
                  className="text-xs bg-nndd-bg border border-nndd-border rounded px-1 py-0.5 text-nndd-text"
                />
              </div>
              <div className="flex items-center gap-1 flex-wrap mb-1">
                <span className="text-xs text-nndd-subtext w-6">To</span>
                <input
                  type="date"
                  value={pastDate}
                  onChange={(e) => setPastDate(e.target.value)}
                  className="text-xs bg-nndd-bg border border-nndd-border rounded px-1 py-0.5 text-nndd-text"
                />
                <input
                  type="time"
                  value={pastTime}
                  onChange={(e) => setPastTime(e.target.value)}
                  className="text-xs bg-nndd-bg border border-nndd-border rounded px-1 py-0.5 text-nndd-text"
                />
                <button
                  onClick={handleResetDate}
                  title="現在時刻にリセット"
                  className="text-xs px-2 py-0.5 bg-nndd-border rounded hover:bg-nndd-accent/50 text-nndd-text"
                >
                  リセット
                </button>
              </div>
              <div className="flex items-center gap-1 flex-wrap">
                {localXmlPath ? (
                  <button
                    onClick={handleFilterFromLocal}
                    disabled={pastLoading}
                    title="ローカルXMLから指定日時以前のコメントを読み込みます"
                    className="text-xs px-2 py-0.5 bg-nndd-accent text-white rounded hover:opacity-80 disabled:opacity-50"
                  >
                    {pastLoading ? '読込中…' : 'フィルタ'}
                  </button>
                ) : videoId ? (
                  <>
                    <select
                      value={pastFetchMaxCount}
                      onChange={(e) => setPastFetchMaxCount(Number(e.target.value))}
                      disabled={pastLoading}
                      title="取得する過去コメントの最大件数"
                      className="text-xs bg-nndd-bg border border-nndd-border rounded px-1 py-0.5 text-nndd-text disabled:opacity-50"
                    >
                      {[1000, 5000, 10000, 30000, 50000].map((n) => (
                        <option key={n} value={n}>{n.toLocaleString()}件まで</option>
                      ))}
                    </select>
                    <button
                      onClick={handleFetchPastCommentsFromNico}
                      disabled={pastLoading}
                      title="ニコニコから直接、指定日時以前の過去コメントを取得します(時間がかかる場合があります)"
                      className="text-xs px-2 py-0.5 bg-nndd-accent text-white rounded hover:opacity-80 disabled:opacity-50"
                    >
                      {pastLoading ? '取得中…' : '取得'}
                    </button>
                  </>
                ) : (
                  <span className="text-xs text-nndd-subtext">
                    過去コメントを取得できません
                  </span>
                )}
                {pastError && (
                  <span className="text-xs text-red-500 dark:text-red-400 truncate flex-1" title={pastError}>
                    ⚠ {pastError}
                  </span>
                )}
              </div>
              {pastLoading && pastProgressMsg && (
                <div className="text-xs text-nndd-subtext mt-0.5 truncate">{pastProgressMsg}</div>
              )}
            </div>

            <div className="flex-1 min-h-0 overflow-hidden">
              {pastComments.length > 0 ? (
                <CommentList
                  comments={pastComments}
                  selectRequest={commentSelect}
                  ngList={ngList}
                  myUserId={viewerId}
                  onSeek={handleSeek}
                  currentTimeMs={currentTimeSec * 1000}
                  onAddNg={handleAddNg}
                  onRemoveNg={handleRemoveNg}
                />
              ) : (
                <div className="flex items-center justify-center h-full text-nndd-subtext text-sm">
                  {pastLoading ? '読込中…' : '過去コメントなし'}
                </div>
              )}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

function TabButton({
  label,
  active,
  onClick,
  tooltip
}: {
  label: string;
  active: boolean;
  onClick: () => void;
  tooltip?: string;
}): JSX.Element {
  return (
    <button
      onClick={onClick}
      title={tooltip}
      className={[
        'flex-1 text-xs py-1.5 px-2 border-b-2 transition-colors truncate',
        active
          ? 'border-nndd-accent text-nndd-text font-bold'
          : 'border-transparent text-nndd-subtext hover:text-nndd-text'
      ].join(' ')}
    >
      {label}
    </button>
  );
}
