import { useEffect, useMemo, useRef, useState } from 'react';
import type { DownloadQueueItem, IpcChannelValue, MyListItem } from '@shared/types';
import { DownloadStatusType, IpcChannel, RssType } from '@shared/types';
import { extractLiveIdFromInput } from '@shared/utils/liveId';
import { extractVideoIdFromInput } from '@shared/utils/videoId';
import { useAppStore } from '@renderer/store/useAppStore';
import type { EnqueueResponse } from '@shared/types/download';
import {
  ALREADY_QUEUED_MESSAGE,
  describeEnqueueMany,
  enqueueLiveDownload,
  enqueueMany
} from '@renderer/util/enqueueDownload';
import { toUserFriendlyErrorMessage } from '@shared/utils/errorMessage';
import { useFreeSpace } from '@renderer/hooks/useFreeSpace';
import { isEditable, isPlainKey } from '@renderer/util/keyboard';

/** 進捗の通知を受けてから、一覧を読み直すまでの時間 (ms) */
const PROGRESS_RELOAD_MS = 250;

/**
 * DLリストタブ。
 * 元: NNDD.mxml の Canvas label="DLリスト"
 *
 * ダウンロードキュー一覧、進捗バー、新規追加、キャンセル/リトライ/削除。
 * コメントは fetchAllComments で過去ログ含む全量を自動取得。
 */
export function DownloadView(): JSX.Element {
  const [items, setItems] = useState<DownloadQueueItem[]>([]);
  const [loadError, setLoadError] = useState<string | null>(null);
  const showToast = useAppStore((s) => s.showToast);
  const [videoId, setVideoId] = useState('');
  const [mylistAdding, setMylistAdding] = useState(false);
  const [mylistError, setMylistError] = useState<string | null>(null);
  const [makeSubfolder, setMakeSubfolder] = useState(false);
  /** クリップボードから入力欄に入れた最後のURL */
  const lastClipboardUrlRef = useRef<string | null>(null);

  // 入力欄の値からマイリスト/シリーズ/投稿者URLかを判定 (サブフォルダ作成チェックボックスの表示制御用)
  const bulkAddKind = useMemo((): 'mylist' | 'series' | 'user' | null => {
    const v = videoId.trim();
    if (!v) return null;
    if (/nicovideo\.jp(?:\/user\/\d+)?\/mylist\/\d+/.test(v)) return 'mylist';
    if (/nicovideo\.jp(?:\/user\/\d+)?\/series\/\d+/.test(v)) return 'series';
    if (/nicovideo\.jp\/user\/\d+\/?(?:[?#].*)?$/.test(v)) return 'user';
    return null;
  }, [videoId]);

  const reload = (): void => {
    window.nndd
      .invoke<DownloadQueueItem[]>(window.nndd.channels.DOWNLOAD_LIST)
      .then((list) => {
        setItems(list);
        setLoadError(null);
      })
      .catch((e: unknown) => setLoadError(toUserFriendlyErrorMessage(e)));
  };

  /** キューを操作し、結果を読み直す */
  const operate = (channel: IpcChannelValue, id?: string): void => {
    window.nndd
      .invoke(channel, id)
      .catch((e: unknown) => showToast(`操作できませんでした: ${toUserFriendlyErrorMessage(e)}`))
      .then(reload);
  };

  useEffect(() => {
    reload();
    // 進捗は細かく届くので、一覧の読み直しはまとめる
    let timer: number | null = null;
    const off = window.nndd.on(window.nndd.channels.DOWNLOAD_PROGRESS_EVENT, () => {
      timer ??= window.setTimeout(() => {
        timer = null;
        reload();
      }, PROGRESS_RELOAD_MS);
    });
    return () => {
      off();
      if (timer !== null) window.clearTimeout(timer);
    };
  }, []);

  /** URL・ID 1件分の追加。結果の件数は counts に足す。マイリスト・シリーズ・投稿者のURLなら、その中の動画をすべて追加する */
  const addOne = async (id: string, counts: { added: number; already: number }): Promise<'added' | 'declined'> => {
    let videoIds: string[];
    let subDir: string | undefined;
    const mylistMatch = id.match(/nicovideo\.jp(?:\/user\/\d+)?\/mylist\/(\d+)/);
    const seriesMatch = id.match(/nicovideo\.jp(?:\/user\/\d+)?\/series\/(\d+)/);
    // 投稿者ページは nicovideo.jp/user/数字 単体のとき (mylist/seriesが続かない場合)
    const userMatch = id.match(/nicovideo\.jp\/user\/(\d+)\/?(?:[?#].*)?$/);
    if (mylistMatch || (userMatch && !seriesMatch)) {
      const target = mylistMatch ? id : { url: userMatch![1], type: RssType.USER_UPLOAD_VIDEO };
      const list = await window.nndd.invoke<MyListItem[]>(window.nndd.channels.MYLIST_RENEW, target);
      videoIds = list.map((it) => it.videoId);
      if (makeSubfolder) {
        const info = await window.nndd.invoke<{ name: string } | null>(window.nndd.channels.MYLIST_FETCH_INFO, target);
        subDir = info?.name;
      }
    } else if (seriesMatch) {
      const series = await window.nndd.invoke<{ name: string; items: { videoId: string }[] } | null>(
        IpcChannel.SERIES_FETCH_ALL,
        seriesMatch[1]
      );
      if (!series) throw new Error('シリーズの情報を取得できませんでした');
      videoIds = series.items.map((it) => it.videoId);
      if (makeSubfolder) subDir = series.name;
    } else {
      // 生放送 (lv12345 / 生放送のURL) はタイムシフトのダウンロード
      const liveId = extractLiveIdFromInput(id);
      if (liveId) {
        const message = await enqueueLiveDownload(liveId, liveId);
        if (message === null) return 'declined';
        if (message === ALREADY_QUEUED_MESSAGE) counts.already++;
        else counts.added++;
        return 'added';
      }
      // URL のまま登録すると、同じ動画をIDで登録したものと重複していても分からない
      const inputId = extractVideoIdFromInput(id);
      if (!inputId) throw new Error('動画IDかURLとして読み取れませんでした');
      const res = await window.nndd.invoke<EnqueueResponse>(window.nndd.channels.DOWNLOAD_ENQUEUE, { videoId: inputId });
      if (res.alreadyQueued) counts.already++;
      else counts.added++;
      return 'added';
    }
    const r = await enqueueMany(videoIds, subDir);
    counts.added += r.added;
    counts.already += r.already;
    if (r.failed > 0) throw new Error(`${videoIds.length}件中${r.failed}件を追加できませんでした (${r.error})`);
    return 'added';
  };

  /** 1行ずつ順に追加する。失敗した行があっても残りを続け、最後にまとめて表示する。戻り値はすべて追加できたか */
  const addLines = async (lines: string[]): Promise<boolean> => {
    setMylistAdding(true);
    setMylistError(null);
    const errors: string[] = [];
    let declined = false;
    const counts = { added: 0, already: 0 };
    for (const line of lines) {
      try {
        if ((await addOne(line, counts)) === 'declined') declined = true;
      } catch (e) {
        const message = toUserFriendlyErrorMessage(e);
        errors.push(lines.length > 1 ? `${line}: ${message}` : message);
      }
      reload();
    }
    setMylistAdding(false);
    if (errors.length > 0) setMylistError(errors.join(' / '));
    // 追加できた分は一覧に出るので、登録済みで増えなかったものがあるときだけ知らせる
    if (counts.already > 0) {
      showToast(counts.added === 0 && counts.already === 1 ? ALREADY_QUEUED_MESSAGE : describeEnqueueMany(counts));
    }
    const ok = errors.length === 0 && !declined;
    // 自動で入力欄に入ったURLを、貼り付けなどで追加したときは、入力欄に残さない
    if (ok) setVideoId((cur) => (cur === lastClipboardUrlRef.current && lines.includes(cur) ? '' : cur));
    return ok;
  };

  /** 入力欄の内容を追加する。追加できなかったときは、やり直せるよう入力を残す */
  const handleAdd = async (): Promise<void> => {
    const id = videoId.trim();
    if (id && (await addLines([id]))) setVideoId('');
  };

  const [dragOver, setDragOver] = useState(false);

  const isTextDrag = (e: React.DragEvent): boolean =>
    e.dataTransfer.types.includes('text/uri-list') || e.dataTransfer.types.includes('text/plain');

  /** URL (動画URLなど) のドロップで追加。複数行なら1行ずつ順に追加する */
  const handleDrop = async (e: React.DragEvent): Promise<void> => {
    setDragOver(false);
    if (!isTextDrag(e)) return;
    e.preventDefault();
    const raw = e.dataTransfer.getData('text/uri-list') || e.dataTransfer.getData('text/plain');
    const lines = raw.split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith('#'));
    await addLines(lines);
  };

  // Ctrl+V (貼り付け) で、クリップボードの動画URL・動画ID・マイリストURLをそのまま追加する (元: 本家の「クリップボード自動貼付」)。
  // 入力欄などに貼り付けるときは何もしない。DLリストタブを開いている間だけ有効
  const activeTab = useAppStore((s) => s.activeTab);
  const addLinesRef = useRef(addLines);
  addLinesRef.current = addLines;
  useEffect(() => {
    if (activeTab !== 'download') return;
    const onPaste = (e: ClipboardEvent): void => {
      if (isEditable(e.target)) return;
      const lines = (e.clipboardData?.getData('text/plain') ?? '')
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter((l) => l && (extractVideoIdFromInput(l) || extractLiveIdFromInput(l) || /nicovideo\.jp(?:\/user\/\d+)?\/mylist\/\d+/.test(l)));
      if (lines.length === 0) return;
      e.preventDefault();
      void addLinesRef.current(lines);
    };
    document.addEventListener('paste', onPaste);
    return () => document.removeEventListener('paste', onPaste);
  }, [activeTab]);

  // タブを開いたときと、他のアプリから戻ったときに、クリップボードの動画URLを入力欄に入れる (元: 本家の copyFromClipboradToDlUrl)。
  // 入力中の文字は消さない。一度入れたURLは、消したり追加したりしたあとに入れ直さない
  useEffect(() => {
    if (activeTab !== 'download') return;
    let alive = true;
    const fill = (): void => {
      Promise.all([
        window.nndd.invoke<string | null>(IpcChannel.SYS_CLIPBOARD_VIDEO_URL),
        window.nndd.invoke<DownloadQueueItem[]>(IpcChannel.DOWNLOAD_LIST)
      ])
        .then(([url, list]) => {
          if (!alive || !url || url === lastClipboardUrlRef.current) return;
          const id = extractVideoIdFromInput(url);
          if (list.some((it) => it.videoId === id)) return;
          setVideoId((cur) => {
            if (cur.trim()) return cur;
            lastClipboardUrlRef.current = url;
            return url;
          });
        })
        .catch(() => {
          // 読めなくても、手で入力できる
        });
    };
    fill();
    window.addEventListener('focus', fill);
    return () => {
      alive = false;
      window.removeEventListener('focus', fill);
    };
  }, [activeTab]);

  const [selectedIds, setSelectedIds] = useState<ReadonlySet<string>>(new Set());
  const [lastClickedId, setLastClickedId] = useState<string | null>(null);
  // 一覧から消えた項目は、選択されていないものとして扱う
  const selectedItems = items.filter((it) => selectedIds.has(it.id));

  /** 行のクリックで選択する (Ctrl で追加・解除、Shift で範囲)。行の中のボタンでは選択を変えない */
  const handleRowClick = (id: string, e: React.MouseEvent): void => {
    if ((e.target as HTMLElement).closest('button')) return;
    const ids = items.map((it) => it.id);
    if (e.shiftKey && lastClickedId && ids.includes(lastClickedId)) {
      const from = ids.indexOf(lastClickedId);
      const to = ids.indexOf(id);
      setSelectedIds(new Set(ids.slice(Math.min(from, to), Math.max(from, to) + 1)));
      window.getSelection()?.removeAllRanges(); // Shift+クリックで選ばれた文字を戻す
      return; // 続けて Shift+クリックしたときも、同じ行を起点にする
    }
    if (e.ctrlKey || e.metaKey) {
      const next = new Set(selectedIds);
      if (!next.delete(id)) next.add(id);
      setSelectedIds(next);
    } else {
      setSelectedIds(new Set([id]));
    }
    setLastClickedId(id);
  };

  /** 選択した項目をまとめて削除する。実行中の項目は残す */
  const handleRemoveSelected = async (): Promise<void> => {
    const targets = selectedItems.filter((it) => !isRunning(it.status));
    const unsaved = targets.filter((it) => it.hasUnsavedRecording).length;
    if (
      unsaved > 0 &&
      !window.confirm(`まだ動画として保存できていない録画が${unsaved}件あります。削除すると録画データも消えます。削除しますか?`)
    ) {
      return;
    }
    let left = selectedItems.length - targets.length;
    try {
      const results = await Promise.all(
        targets.map((it) => window.nndd.invoke<boolean>(IpcChannel.DOWNLOAD_REMOVE, it.id))
      );
      left += results.filter((ok) => !ok).length;
      if (left > 0) showToast(`実行中の${left}件は削除できません。キャンセルしてから削除してください`);
    } catch (e) {
      showToast(`操作できませんでした: ${toUserFriendlyErrorMessage(e)}`);
    }
    reload();
  };

  const onKeyRef = useRef<(e: KeyboardEvent) => void>(() => {});
  onKeyRef.current = (e) => {
    if (isEditable(e.target) || e.altKey) return;
    if (e.key === 'Delete' || e.key === 'Backspace') {
      if (e.repeat || selectedItems.length === 0) return;
      e.preventDefault();
      void handleRemoveSelected();
    } else if ((e.ctrlKey || e.metaKey) && !e.shiftKey && e.key.toLowerCase() === 'a' && items.length > 0) {
      e.preventDefault();
      setSelectedIds(new Set(items.map((it) => it.id)));
    } else if (e.key === 'Escape') {
      setSelectedIds(new Set());
    }
  };
  useEffect(() => {
    if (activeTab !== 'download') return;
    const onKeyDown = (e: KeyboardEvent): void => onKeyRef.current(e);
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [activeTab]);

  const handleCancel = (id: string): void => {
    operate(IpcChannel.DOWNLOAD_CANCEL, id);
  };
  const handlePause = (id: string): void => {
    operate(IpcChannel.DOWNLOAD_PAUSE, id);
  };
  const handleResume = (id: string): void => {
    operate(IpcChannel.DOWNLOAD_RESUME, id);
  };
  const handlePauseAll = (): void => {
    operate(IpcChannel.DOWNLOAD_PAUSE_ALL);
  };
  const handleResumeAll = (): void => {
    operate(IpcChannel.DOWNLOAD_RESUME_ALL);
  };
  const handleRemove = (id: string): void => {
    if (
      items.find((it) => it.id === id)?.hasUnsavedRecording &&
      !window.confirm('この録画はまだ動画として保存できていません。削除すると録画データも消えます。削除しますか?')
    ) {
      return;
    }
    operate(IpcChannel.DOWNLOAD_REMOVE, id);
  };
  const handleRetry = (id: string): void => {
    operate(IpcChannel.DOWNLOAD_RETRY, id);
  };
  const handleClearCompleted = (): void => {
    operate(IpcChannel.DOWNLOAD_CLEAR_COMPLETED);
  };
  const handleCancelAll = (): void => {
    if (!window.confirm('キュー内の全ダウンロードをキャンセルしますか?')) return;
    operate(IpcChannel.DOWNLOAD_CANCEL_ALL);
  };
  const hasPausedItems = items.some((it) => it.status === DownloadStatusType.PAUSED);
  // 録画は一時停止できない
  const hasPausableItems = items.some(
    (it) => !it.isRecording && (it.status === DownloadStatusType.WAIT || isRunning(it.status))
  );
  // 下部の状態表示 (本家と同じ: DL済み N 項目, 未DL N 項目, X GB 空き)。完了数が変わったら空き容量を取り直す
  const doneCount = items.filter(
    (it) => it.status === DownloadStatusType.SUCCESS
  ).length;
  const freeSpace = useFreeSpace(doneCount);
  const activeItems = items.filter((it) => isRunning(it.status));
  const nextItem = items.find((it) => it.status === DownloadStatusType.WAIT);

  return (
    <div
      className={['h-full flex flex-col', dragOver ? 'outline outline-2 -outline-offset-2 outline-nndd-accent' : ''].join(' ')}
      onDragOver={(e) => {
        if (!isTextDrag(e)) return;
        e.preventDefault();
        e.dataTransfer.dropEffect = 'copy';
        setDragOver(true);
      }}
      onDragLeave={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDragOver(false);
      }}
      onDrop={(e) => void handleDrop(e)}
    >
      <div className="flex items-center gap-2 p-2 border-b border-nndd-border bg-nndd-panel">
        <input
          value={videoId}
          onChange={(e) => { setVideoId(e.target.value); setMylistError(null); }}
          placeholder="動画ID (例: sm12345)、URL、またはマイリストURL"
          className="flex-1 bg-nndd-bg border border-nndd-border px-2 py-1 text-sm"
          onKeyDown={(e) => {
            if (isPlainKey(e, 'Enter')) void handleAdd();
          }}
        />
        {bulkAddKind && (
          <label className="flex items-center gap-1 text-xs text-nndd-subtext whitespace-nowrap cursor-pointer select-none">
            <input
              type="checkbox"
              checked={makeSubfolder}
              onChange={(e) => setMakeSubfolder(e.target.checked)}
            />
            サブフォルダを作成
          </label>
        )}
        <button
          onClick={() => void handleAdd()}
          disabled={mylistAdding}
          title="入力した動画ID・URLを追加します。動画やマイリストのURLをこの画面にドロップしても追加できます"
          className="text-xs px-3 py-1 bg-nndd-accent text-white rounded hover:opacity-80 disabled:opacity-50"
        >
          {mylistAdding ? '追加中…' : 'DLリストに追加'}
        </button>
        {mylistError && (
          <span className="text-xs text-red-500 dark:text-red-400 truncate max-w-xs" title={mylistError}>
            ⚠ {mylistError}
          </span>
        )}
        <button
          onClick={() => void handleRemoveSelected()}
          disabled={selectedItems.length === 0}
          title="選択した項目を一覧から削除します (Delete キー)。Ctrl・Shift を押しながらクリックすると、複数選択できます"
          className="text-xs px-3 py-1 bg-nndd-border text-nndd-text rounded hover:bg-red-700 hover:text-white disabled:opacity-50 whitespace-nowrap"
        >
          選択を削除{selectedItems.length > 0 ? ` (${selectedItems.length}件)` : ''}
        </button>
        <button
          onClick={handleClearCompleted}
          className="text-xs px-3 py-1 bg-nndd-border text-nndd-text rounded hover:bg-nndd-accent hover:text-white"
        >
          完了済みをクリア
        </button>
        {(hasPausableItems || !hasPausedItems) && (
          <button
            onClick={handlePauseAll}
            disabled={!hasPausableItems}
            className="text-xs px-3 py-1 bg-nndd-border text-nndd-text rounded hover:bg-nndd-accent hover:text-white disabled:opacity-50"
          >
            全て一時停止
          </button>
        )}
        {hasPausedItems && (
          <button
            onClick={handleResumeAll}
            className="text-xs px-3 py-1 bg-nndd-border text-nndd-text rounded hover:bg-nndd-accent hover:text-white"
          >
            全て再開
          </button>
        )}
        <button
          onClick={handleCancelAll}
          disabled={items.length === 0}
          className="text-xs px-3 py-1 bg-nndd-border text-nndd-text rounded hover:bg-red-700 hover:text-white disabled:opacity-50"
        >
          全キャンセル
        </button>
      </div>
      {(activeItems.length > 0 || nextItem) && (
        <div className="shrink-0 px-3 py-1.5 border-b border-nndd-border bg-nndd-panel text-sm">
          {activeItems.map((it) => (
            <NowRow key={it.id} label={it.isRecording ? '録画中' : 'DL中'} item={it} />
          ))}
          {nextItem && <NowRow label="次" item={nextItem} />}
        </div>
      )}
      <div className="flex-1 overflow-auto">
        {items.length === 0 ? (
          <div className="p-4 text-nndd-subtext">
            {loadError ? `DLリストを読み込めませんでした: ${loadError}` : 'キューに項目はありません。動画IDを入力して追加してください。'}
          </div>
        ) : (
          <table className="nndd-datagrid">
            <thead>
              <tr>
                <th className="w-32">状態</th>
                <th>動画名</th>
                <th className="w-32">進捗</th>
                <th className="w-64">メッセージ</th>
                <th className="w-48">操作</th>
              </tr>
            </thead>
            <tbody>
              {items.map((it) => (
                <tr
                  key={it.id}
                  className={selectedIds.has(it.id) ? 'selected' : undefined}
                  aria-selected={selectedIds.has(it.id)}
                  onClick={(e) => handleRowClick(it.id, e)}
                >
                  <td>{statusLabel(it.status)}</td>
                  <td title={it.videoId}>
                    {it.videoName || it.videoId}
                    {it.isAudioOnly && (
                      <span className="ml-1.5 text-xs px-1 py-0.5 rounded bg-purple-700 text-white" title="音声のみダウンロード">
                        ♪ 音声のみ
                      </span>
                    )}
                    {it.isRecording && (
                      <span className="ml-1.5 text-xs px-1 py-0.5 rounded bg-red-700 text-white" title="放送中の番組を録画 (番組の終了か停止まで)">
                        ● 録画{it.recordFromStart ? ' (最初から)' : ''}
                      </span>
                    )}
                    {it.isCommentOnly && (
                      <span className="ml-1.5 text-xs px-1 py-0.5 rounded bg-nndd-border" title={it.skipComments ? 'サムネイルと動画情報だけを再取得' : it.isCommentDiff ? 'コメントを差分取得して今コメを更新' : 'コメントのみ再取得'}>
                        {it.skipComments ? 'サムネのみ' : it.isCommentDiff ? '💬 コメント差分' : '💬 コメントのみ'}
                      </span>
                    )}
                    <span className="text-nndd-subtext ml-2 text-xs">
                      ({it.videoId})
                    </span>
                  </td>
                  <td>
                    {/* 録画は長さが決まっていないので進捗バーは出さず、経過はメッセージ列で見せる */}
                    {!(it.isRecording && isRunning(it.status)) && (
                      <>
                        <div className="w-full bg-nndd-border h-2 rounded overflow-hidden">
                          <div
                            className="h-2 bg-nndd-accent"
                            style={{ width: `${Math.floor(it.progress * 100)}%` }}
                          />
                        </div>
                        <span className="text-xs text-nndd-subtext">
                          {Math.floor(it.progress * 100)}%
                        </span>
                      </>
                    )}
                  </td>
                  <td className="text-xs text-nndd-subtext" title={itemMessage(it)}>{itemMessage(it)}</td>
                  <td>
                    {(isRunning(it.status) || it.status === DownloadStatusType.WAIT) && !(it.isRecording && isRunning(it.status)) && (
                      <button
                        onClick={() => handlePause(it.id)}
                        className="text-xs px-2 py-1 bg-nndd-border hover:bg-nndd-accent hover:text-white rounded mr-1"
                      >
                        一時停止
                      </button>
                    )}
                    {it.status === DownloadStatusType.PAUSED && (
                      <button
                        onClick={() => handleResume(it.id)}
                        className="text-xs px-2 py-1 bg-nndd-border hover:bg-nndd-accent hover:text-white rounded mr-1"
                      >
                        再開
                      </button>
                    )}
                    {isRunning(it.status) && (
                      <button
                        onClick={() => handleCancel(it.id)}
                        className="text-xs px-2 py-1 bg-nndd-border hover:bg-red-700 hover:text-white rounded mr-1"
                        title={it.isRecording ? 'ここまでの録画を保存して終了します' : undefined}
                      >
                        {it.isRecording ? '録画停止' : 'キャンセル'}
                      </button>
                    )}
                    {(it.status === DownloadStatusType.FAIL ||
                      it.status === DownloadStatusType.CANCELED) && (
                      <button
                        onClick={() => handleRetry(it.id)}
                        className="text-xs px-2 py-1 bg-nndd-border hover:bg-nndd-accent rounded mr-1"
                      >
                        リトライ
                      </button>
                    )}
                    {!isRunning(it.status) && (
                      <button
                        onClick={() => handleRemove(it.id)}
                        className="text-xs px-2 py-1 bg-nndd-border hover:bg-red-700 hover:text-white rounded"
                      >
                        削除
                      </button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
      <div className="shrink-0 px-3 py-1 border-t border-nndd-border bg-nndd-panel text-xs text-nndd-subtext">
        DL済み {doneCount} 項目, 未DL {items.length - doneCount} 項目{freeSpace ? `, ${freeSpace}` : ''}
      </div>
    </div>
  );
}

/** 「DL中」「次」の動画のタイトルを出す行 */
function NowRow({ label, item }: { label: string; item: DownloadQueueItem }): JSX.Element {
  return (
    <div className="flex gap-2">
      <span className="w-12 shrink-0 text-nndd-subtext">{label}</span>
      <span className="truncate" title={`${item.videoName} (${item.videoId})`}>
        {item.videoName || item.videoId}
      </span>
    </div>
  );
}

/** メッセージ列の内容。失敗した項目は理由を出す (保存できていない録画は、対処の案内が message に入っている) */
function itemMessage(it: DownloadQueueItem): string {
  if (it.status === DownloadStatusType.FAIL && it.errorMessage && !it.hasUnsavedRecording) {
    return toUserFriendlyErrorMessage(it.errorMessage);
  }
  return it.message;
}

function statusLabel(s: string): string {
  switch (s) {
    case DownloadStatusType.WAIT:       return '待機中';
    case DownloadStatusType.PAUSED:     return '一時停止中';
    case DownloadStatusType.WATCH:      return '視聴ページ取得';
    case DownloadStatusType.COMMENT:    return 'コメント取得';
    case DownloadStatusType.THUMB:      return 'サムネ取得';
    case DownloadStatusType.MASTER_PLAYLIST: return 'プレイリスト解析';
    case DownloadStatusType.KEY:        return '鍵取得';
    case DownloadStatusType.SEGMENT:    return 'セグメントDL';
    case DownloadStatusType.MERGE:      return '結合中';
    case DownloadStatusType.VIDEO:      return '動画取得';
    case DownloadStatusType.SUCCESS:    return '完了';
    case DownloadStatusType.FAIL:       return '失敗';
    case DownloadStatusType.CANCELED:   return 'キャンセル';
    default: return s;
  }
}

const RUNNING_STATUSES: ReadonlySet<string> = new Set([
  DownloadStatusType.WATCH,
  DownloadStatusType.COMMENT,
  DownloadStatusType.THUMB,
  DownloadStatusType.MASTER_PLAYLIST,
  DownloadStatusType.KEY,
  DownloadStatusType.SEGMENT,
  DownloadStatusType.MERGE,
  DownloadStatusType.VIDEO
]);

function isRunning(s: string): boolean {
  return RUNNING_STATUSES.has(s);
}
