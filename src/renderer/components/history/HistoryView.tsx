import { useEffect, useMemo, useRef, useState } from 'react';
import type { HistoryItem, NicoWatchHistoryItem, ResumePosition } from '@shared/types';
import { IpcChannel } from '@shared/types';
import { isSavedLiveId } from '@shared/utils/liveId';
import { watchUrl } from '@shared/utils/nicoUrl';
import { toUserFriendlyErrorMessage } from '@shared/utils/errorMessage';
import { useAppStore } from '@renderer/store/useAppStore';
import { ContextMenuPopup, MenuItem } from '@renderer/components/common/VideoCard';
import { AddToPlaylistMenuItem } from '@renderer/components/common/AddToPlaylistMenuItem';
import { useListSelection, useSelectionKeys } from '@renderer/hooks/useListSelection';
import { enqueueDownload, enqueueNotDownloaded } from '@renderer/util/enqueueDownload';
import { canPlayStreaming, openVideo, openVideoStreaming, showFailure } from '@renderer/util/openPlayer';

type HistorySource = 'app' | 'nico';

/** アプリ内履歴で表示する件数 (新しい順) */
const APP_HISTORY_LIMIT = 1000;

/** 一覧の1行。アプリ内履歴とニコ動履歴で共通 */
interface HistoryRow {
  /** 選択に使うキー (アプリ内履歴は行ID、ニコ動履歴は動画IDと視聴日時) */
  key: string;
  videoId: string;
  title: string;
  thumbnailUrl: string;
  watchedAt: Date | null;
  /** アプリ内履歴の行ID。ニコ動履歴では undefined */
  id?: number;
  isLocal?: boolean;
}

interface HistoryMenu {
  x: number;
  y: number;
  /** 右クリックした行 */
  row: HistoryRow;
  /** 操作の対象 (選択している行すべて) */
  rows: HistoryRow[];
  /** DL済みの動画 (分かるまでは空) */
  downloadedIds: ReadonlySet<string>;
}

/**
 * 履歴タブ。
 * 元: NNDD.mxml の Canvas label="履歴"
 *  - アプリ内視聴履歴 / ニコニコ動画本家の視聴履歴 (起動時自動取得) を切替表示
 *  - 履歴クリアボタン (アプリ内履歴のみ)
 *  - 複数選択と右クリックメニュー (再生 / DLリスト・プレイリストへの追加 / URLコピー / 削除)
 */
export function HistoryView(): JSX.Element {
  const activeTab = useAppStore((s) => s.activeTab);
  const activeAccountId = useAppStore((s) => s.accounts.activeId);
  const [source, setSource] = useState<HistorySource>('app');
  const [items, setItems] = useState<HistoryItem[]>([]);
  const [resumes, setResumes] = useState<Record<string, ResumePosition>>({});
  const [nicoItems, setNicoItems] = useState<NicoWatchHistoryItem[]>([]);
  const [nicoLoaded, setNicoLoaded] = useState(false);
  const [menu, setMenu] = useState<HistoryMenu | null>(null);

  const showToast = useAppStore((s) => s.showToast);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [syncing, setSyncing] = useState(false);
  /** 今のアカウント。通信中に切り替わったら、前のアカウントの履歴を表示しない */
  const accountRef = useRef(activeAccountId);
  accountRef.current = activeAccountId;

  const reload = (): void => {
    window.nndd
      .invoke<HistoryItem[]>(window.nndd.channels.HISTORY_LIST, APP_HISTORY_LIMIT)
      .then((list) => {
        setItems(list);
        setLoadError(null);
        window.nndd
          .invoke<Record<string, ResumePosition>>(IpcChannel.RESUME_LIST_BATCH, list.map((it) => it.videoId))
          .then(setResumes)
          .catch(() => {});
      })
      .catch((e: unknown) => setLoadError(toUserFriendlyErrorMessage(e)));
  };

  const reloadNico = (): void => {
    const account = activeAccountId;
    window.nndd
      .invoke<NicoWatchHistoryItem[]>(window.nndd.channels.NICO_HISTORY_LIST)
      .then((list) => {
        if (account !== accountRef.current) return;
        setNicoItems(list);
        setNicoLoaded(true);
      })
      .catch(() => {
        if (account === accountRef.current) setNicoLoaded(true);
      });
  };

  /** 更新ボタン用: ニコニコ本家APIへ差分取得しに行ってからDBの最新件数を反映する */
  const syncNico = (): void => {
    const account = activeAccountId;
    setSyncing(true);
    window.nndd
      .invoke<NicoWatchHistoryItem[]>(window.nndd.channels.NICO_HISTORY_SYNC)
      .then((list) => {
        if (account !== accountRef.current) return;
        setNicoItems(list);
        setNicoLoaded(true);
      })
      .catch((e: unknown) => {
        if (account === accountRef.current) showToast(`ニコ動履歴を更新できませんでした: ${toUserFriendlyErrorMessage(e)}`);
      })
      .finally(() => {
        if (account === accountRef.current) setSyncing(false);
      });
  };

  // 他タブへ移動している間もアンマウントされない (App.tsx で display:none 保持) ため、
  // 履歴タブが再びアクティブになるたびに読み直して新規記録を反映する。
  useEffect(() => {
    if (activeTab !== 'history') return;
    if (source === 'app') reload();
    else if (!nicoLoaded) reloadNico();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- タブ・表示元の切替時だけ読み直す (読込関数は毎回作り直されるため依存に含めない)
  }, [activeTab, source]);

  // アカウント切替時は前のアカウントのニコ動履歴を捨てて読み直す。
  // 起動時同期は起動したアカウント分しか取得しないので、切替先は本家から取得して補う。
  const prevAccountRef = useRef(activeAccountId);
  useEffect(() => {
    if (prevAccountRef.current === activeAccountId) return;
    prevAccountRef.current = activeAccountId;
    setNicoItems([]);
    setNicoLoaded(false);
    setSyncing(false);
    setMenu(null);
    if (activeAccountId === null) {
      setNicoLoaded(true);
      return;
    }
    reloadNico();
    syncNico();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- アカウント切替時だけ実行する
  }, [activeAccountId]);

  const handleClear = async (): Promise<void> => {
    if (!window.confirm('アプリ内の視聴履歴をすべて消去します。元に戻せません。\nよろしいですか？')) return;
    await window.nndd
      .invoke(window.nndd.channels.HISTORY_CLEAR)
      .catch((e: unknown) => showToast(`履歴を消去できませんでした: ${toUserFriendlyErrorMessage(e)}`));
    reload();
  };

  const rows = useMemo<HistoryRow[]>(
    () =>
      source === 'app'
        ? items.map((it) => ({ ...it, key: String(it.id) }))
        : nicoItems.map((it) => {
            const watchedAt = it.watchedAt && new Date(it.watchedAt);
            return {
              key: `${it.videoId}@${watchedAt ? watchedAt.getTime() : ''}`,
              videoId: it.videoId,
              title: it.title,
              thumbnailUrl: it.thumbnailUrl,
              watchedAt
            };
          }),
    [source, items, nicoItems]
  );
  const rowKeys = useMemo(() => rows.map((r) => r.key), [rows]);
  const selection = useListSelection(rowKeys);
  const selectedRows = rows.filter((r) => selection.selectedIds.has(r.key));
  const [removing, setRemoving] = useState(false);

  const changeSource = (next: HistorySource): void => {
    setSource(next);
    setMenu(null);
    selection.clear();
  };

  const handleContextMenu = (e: React.MouseEvent, row: HistoryRow): void => {
    e.preventDefault();
    // 選択していない行を右クリックしたら、その行だけを選び直す
    const inSelection = selection.selectedIds.has(row.key);
    if (!inSelection) selection.selectOnly(row.key);
    const targets = inSelection ? selectedRows : [row];
    setMenu({ x: e.clientX, y: e.clientY, row, rows: targets, downloadedIds: new Set() });
    window.nndd
      .invoke<string[]>(IpcChannel.LIBRARY_CHECK_BATCH, onlineIds(targets))
      .then((ids) => setMenu((m) => (m?.row === row && m.rows === targets ? { ...m, downloadedIds: new Set(ids) } : m)))
      .catch(() => {});
  };

  const removeAppRows = async (targets: HistoryRow[]): Promise<void> => {
    try {
      for (const r of targets) {
        if (r.id !== undefined) await window.nndd.invoke(IpcChannel.HISTORY_REMOVE, r.id);
      }
    } catch (e) {
      showToast(`履歴を削除できませんでした: ${toUserFriendlyErrorMessage(e)}`);
    }
    reload();
  };

  /** ニコ動履歴から削除する。ニコニコ側からも消える */
  const removeNicoRows = async (targets: HistoryRow[]): Promise<void> => {
    const account = activeAccountId;
    // 削除は動画ごと (同じ動画の履歴が複数あれば、まとめて消える)
    const ids = [...new Set(targets.map((r) => r.videoId))];
    let removed = 0;
    let list: NicoWatchHistoryItem[] | null = null;
    try {
      for (const videoId of ids) {
        // 削除は今のアカウントに対して行われる。途中で切り替わったら、残りは消さない
        if (account !== accountRef.current) break;
        list = await window.nndd.invoke<NicoWatchHistoryItem[]>(IpcChannel.NICO_HISTORY_REMOVE, videoId);
        removed++;
      }
    } catch (e) {
      const progress = ids.length > 1 ? ` (${ids.length}件中 ${removed}件を削除しました)` : '';
      window.alert(`ニコ動履歴の削除に失敗しました${progress}: ${toUserFriendlyErrorMessage(e)}`);
    }
    if (list && account === accountRef.current) setNicoItems(list);
  };

  const handleRemove = async (targets: HistoryRow[]): Promise<void> => {
    setMenu(null);
    if (removing || targets.length === 0) return;
    const nico = source === 'nico';
    if (targets.length > 1) {
      const message = nico
        ? `選択した ${targets.length} 件を、ニコニコ動画の視聴履歴から削除します。元に戻せません。\nよろしいですか？`
        : `選択した ${targets.length} 件を、アプリ内の視聴履歴から削除します。元に戻せません。\nよろしいですか？`;
      if (!window.confirm(message)) return;
    } else if (nico) {
      // ニコニコ側からも消えて取り消せないので、1件でも確認する
      const ok = window.confirm(`「${targets[0].title}」を、ニコニコ動画の視聴履歴から削除します。元に戻せません。\nよろしいですか？`);
      if (!ok) return;
    }
    setRemoving(true);
    try {
      await (nico ? removeNicoRows(targets) : removeAppRows(targets));
      selection.clear();
    } finally {
      setRemoving(false);
    }
  };

  /** 1件ならカードの「DL」ボタンと同じ (DL済みはコメントだけ取り直す)。複数なら、DL済みでない動画だけを追加する */
  const handleEnqueue = async (targets: HistoryRow[]): Promise<void> => {
    setMenu(null);
    const ids = onlineIds(targets);
    if (ids.length === 0) return;
    try {
      const downloaded = new Set(await window.nndd.invoke<string[]>(IpcChannel.LIBRARY_CHECK_BATCH, ids));
      if (ids.length === 1) {
        showToast(await enqueueDownload(ids[0], downloaded.has(ids[0])));
      } else {
        const r = await enqueueNotDownloaded(ids, downloaded);
        showToast(r.message, r.durationMs);
      }
    } catch (e) {
      showToast(`DLリストに追加できませんでした: ${toUserFriendlyErrorMessage(e)}`);
    }
  };

  const handleCopyUrls = async (targets: HistoryRow[]): Promise<void> => {
    setMenu(null);
    const urls = [...new Set(targets.filter(hasPage).map((r) => watchUrl(r.videoId)))];
    try {
      await navigator.clipboard.writeText(urls.join('\n'));
      showToast(urls.length === 1 ? 'URLをコピーしました' : `${urls.length}件のURLをコピーしました`);
    } catch (e) {
      showToast(`URLをコピーできませんでした: ${toUserFriendlyErrorMessage(e)}`);
    }
  };

  useSelectionKeys(activeTab === 'history', {
    selectAll: selection.selectAll,
    clear: selection.clear,
    remove: () => {
      // アプリ内履歴も、1件でも確認を出す (キーの押し間違いで消さないため)。ほかの場合の確認は handleRemove が出す
      if (source === 'app' && selectedRows.length === 1 && !window.confirm(`「${selectedRows[0].title}」を履歴から削除します。よろしいですか？`)) return;
      void handleRemove(selectedRows);
    }
  });

  const handlePlay = (videoId: string): void => {
    if (!isFilePath(videoId)) return openVideo({ videoId });
    window.nndd.invoke(IpcChannel.VIDEO_OPEN_FILE, videoId).catch((e: unknown) => showFailure('動画を開けませんでした', e));
  };

  const doubleClickAction = useAppStore((s) => s.doubleClickAction);
  const handleDoubleClick = (e: React.MouseEvent, row: HistoryRow): void => {
    if ((e.target as Element).closest('button') || !row.videoId) return;
    if (doubleClickAction === 'download' && onlineIds([row]).length > 0) void handleEnqueue([row]);
    else handlePlay(row.videoId);
  };

  const handleOpenNiconico = (videoId: string): void => {
    void window.nndd.invoke(
      window.nndd.channels.SYS_OPEN_PATH,
      watchUrl(videoId)
    );
  };

  const emptyMessage =
    source === 'app'
      ? loadError
        ? `履歴を読み込めませんでした: ${loadError}`
        : '履歴はありません。'
      : nicoLoaded
        ? 'ニコ動履歴はありません。ニコニコ動画にログインしていない可能性があります。'
        : '読込中…';
  const menuOnlineIds = menu ? onlineIds(menu.rows) : [];

  return (
    <div className="h-full flex flex-col">
      <div className="flex items-center justify-between p-2 border-b border-nndd-border bg-nndd-panel">
        <div className="flex items-center gap-2">
          <div className="flex rounded overflow-hidden border border-nndd-border">
            <button
              onClick={() => changeSource('app')}
              className={`text-xs px-3 py-1 ${source === 'app' ? 'bg-nndd-accent text-white' : 'bg-nndd-panel hover:bg-nndd-border'}`}
            >
              アプリ内履歴
            </button>
            <button
              onClick={() => changeSource('nico')}
              className={`text-xs px-3 py-1 ${source === 'nico' ? 'bg-nndd-accent text-white' : 'bg-nndd-panel hover:bg-nndd-border'}`}
            >
              ニコ動履歴
            </button>
          </div>
          <span className="text-sm text-nndd-subtext">
            {source === 'app' ? (items.length >= APP_HISTORY_LIMIT ? `新しい順に ${APP_HISTORY_LIMIT} 件` : `${items.length} 件`) : `${nicoItems.length} 件`}
            {selectedRows.length > 0 && ` (${selectedRows.length} 件を選択中)`}
            {removing && ' 削除中…'}
          </span>
        </div>
        {source === 'app' ? (
          <button
            onClick={handleClear}
            className="text-xs px-3 py-1 bg-nndd-border hover:bg-red-700 hover:text-white rounded"
          >
            履歴を全消去
          </button>
        ) : (
          <button
            onClick={syncNico}
            disabled={syncing}
            className="text-xs px-3 py-1 bg-nndd-border hover:bg-nndd-accent rounded disabled:opacity-50"
          >
            {syncing ? '更新中…' : '更新'}
          </button>
        )}
      </div>
      <div className="flex-1 overflow-auto">
        {rows.length === 0 ? (
          <div className="p-4 text-nndd-subtext">{emptyMessage}</div>
        ) : (
          <table className="nndd-datagrid">
            <thead>
              <tr>
                <th>タイトル</th>
                <th className="w-32">動画ID</th>
                <th className="w-40">視聴日時</th>
                {source === 'app' && <th className="w-20">ローカル</th>}
                <th className="w-36">操作</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((it) => {
                const resume = source === 'app' ? resumes[it.videoId] : undefined;
                return (
                  <tr
                    key={it.key}
                    onClick={(e) => {
                      if (!(e.target as Element).closest('button')) selection.click(it.key, e);
                    }}
                    onDoubleClick={(e) => handleDoubleClick(e, it)}
                    onContextMenu={(e) => handleContextMenu(e, it)}
                    className={`cursor-pointer ${selection.selectedIds.has(it.key) ? 'selected' : ''}`}
                  >
                    <td>
                      {it.title}
                      {resume && resume.durationSec > 0 && (
                        <span
                          className="ml-2 text-[10px] text-nndd-accent align-middle"
                          title={`${Math.floor(resume.positionSec)}秒 / ${Math.floor(resume.durationSec)}秒`}
                        >
                          ● 続きから ({Math.round((resume.positionSec / resume.durationSec) * 100)}%)
                        </span>
                      )}
                    </td>
                    <td>{it.videoId}</td>
                    <td>{it.watchedAt ? it.watchedAt.toLocaleString('ja-JP') : '-'}</td>
                    {source === 'app' && <td>{it.isLocal && <span>○</span>}</td>}
                    <td>
                      <div className="inline-flex items-center gap-1">
                        <button
                          onClick={() => handlePlay(it.videoId)}
                          className="text-xs px-2 py-0.5 bg-nndd-border hover:bg-nndd-accent rounded"
                          title="再生 (DL済みなら保存したファイルを再生します)"
                        >
                          ▶
                        </button>
                        {hasPage(it) && (
                          <button
                            onClick={() => handleOpenNiconico(it.videoId)}
                            className="text-xs px-2 py-0.5 bg-nndd-border hover:bg-nndd-accent rounded"
                            title="ニコニコ動画で再生"
                          >
                            ニコ動で開く
                          </button>
                        )}
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
      </div>
      {menu && (
        <ContextMenuPopup x={menu.x} y={menu.y} onClose={() => setMenu(null)}>
          {menu.row.videoId && (
            <MenuItem onClick={() => { setMenu(null); handlePlay(menu.row.videoId); }}>▶ 再生</MenuItem>
          )}
          {menu.downloadedIds.has(menu.row.videoId) && canPlayStreaming(menu.row.videoId) && (
            <MenuItem onClick={() => { setMenu(null); openVideoStreaming(menu.row.videoId); }}>☁ ストリーミング再生</MenuItem>
          )}
          {menuOnlineIds.length > 0 && (
            <MenuItem onClick={() => void handleEnqueue(menu.rows)}>
              {menuOnlineIds.length === 1 && menu.downloadedIds.has(menuOnlineIds[0])
                ? '💬 コメント全件再取得'
                : `⬇ DLリストに追加${countLabel(menuOnlineIds.length)}`}
            </MenuItem>
          )}
          {menuOnlineIds.length > 0 && (
            <AddToPlaylistMenuItem data={menu.rows.filter((r) => menuOnlineIds.includes(r.videoId))} />
          )}
          {hasPage(menu.row) && (
            <MenuItem onClick={() => { setMenu(null); handleOpenNiconico(menu.row.videoId); }}>🌐 ニコニコ動画で開く</MenuItem>
          )}
          {menu.rows.some(hasPage) && (
            <MenuItem onClick={() => void handleCopyUrls(menu.rows)}>🔗 URLをコピー{countLabel(menu.rows.filter(hasPage).length)}</MenuItem>
          )}
          <MenuItem onClick={() => { setMenu(null); selection.selectAll(); }}>☑ すべて選択</MenuItem>
          <div className="border-t border-nndd-border my-1" />
          <MenuItem disabled={removing} onClick={() => void handleRemove(menu.rows)}>
            <span className="text-red-500 dark:text-red-400">
              🗑 {source === 'app' ? '履歴から削除' : 'ニコ動履歴から削除'}{countLabel(menu.rows.length)}
            </span>
          </MenuItem>
        </ContextMenuPopup>
      )}
    </div>
  );
}

/** ニコニコの動画として扱える行の動画ID (重複なし)。IDの無いファイルと、保存した生放送は除く */
function onlineIds(rows: HistoryRow[]): string[] {
  return [...new Set(rows.map((r) => r.videoId).filter((id) => id && !isSavedLiveId(id) && !isFilePath(id)))];
}

/** ファイル名に動画IDが無い動画は、ID の代わりにファイルのパスで記録されている */
function isFilePath(videoId: string): boolean {
  return /[\\/]/.test(videoId);
}

/** ニコニコの動画ページがある行か */
function hasPage(row: HistoryRow): boolean {
  return !!row.videoId && !isFilePath(row.videoId);
}

/** メニューの項目に付ける件数。1件なら付けない */
function countLabel(n: number): string {
  return n > 1 ? ` (${n}件)` : '';
}
