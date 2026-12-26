import { useEffect, useRef, useState } from 'react';
import type { HistoryItem, NicoWatchHistoryItem, ResumePosition } from '@shared/types';
import { IpcChannel } from '@shared/types';
import { watchUrl } from '@shared/utils/nicoUrl';
import { toUserFriendlyErrorMessage } from '@shared/utils/errorMessage';
import { useAppStore } from '@renderer/store/useAppStore';
import { ContextMenuPopup, MenuItem } from '@renderer/components/common/VideoCard';

type HistorySource = 'app' | 'nico';

/** アプリ内履歴で表示する件数 (新しい順) */
const APP_HISTORY_LIMIT = 1000;

interface HistoryMenu {
  x: number;
  y: number;
  videoId: string;
  /** アプリ内履歴の行ID。ニコ動履歴では undefined */
  id?: number;
  source: HistorySource;
}

/**
 * 履歴タブ。
 * 元: NNDD.mxml の Canvas label="履歴"
 *  - アプリ内視聴履歴 / ニコニコ動画本家の視聴履歴 (起動時自動取得) を切替表示
 *  - 履歴クリアボタン (アプリ内履歴のみ)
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

  const handleContextMenu = (e: React.MouseEvent, m: Omit<HistoryMenu, 'x' | 'y'>): void => {
    e.preventDefault();
    setMenu({ x: e.clientX, y: e.clientY, ...m });
  };

  const handleRemove = async (m: HistoryMenu): Promise<void> => {
    setMenu(null);
    if (m.source === 'app') {
      if (m.id === undefined) return;
      await window.nndd
        .invoke(window.nndd.channels.HISTORY_REMOVE, m.id)
        .catch((e: unknown) => showToast(`履歴を削除できませんでした: ${toUserFriendlyErrorMessage(e)}`));
      reload();
      return;
    }
    const account = activeAccountId;
    try {
      const list = await window.nndd.invoke<NicoWatchHistoryItem[]>(
        window.nndd.channels.NICO_HISTORY_REMOVE,
        m.videoId
      );
      if (account === accountRef.current) setNicoItems(list);
    } catch (err) {
      window.alert(`ニコ動履歴の削除に失敗しました: ${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const handlePlay = (videoId: string): void => {
    void window.nndd.invoke(window.nndd.channels.VIDEO_OPEN_PLAYER, { videoId });
  };

  const handleOpenNiconico = (videoId: string): void => {
    void window.nndd.invoke(
      window.nndd.channels.SYS_OPEN_PATH,
      watchUrl(videoId)
    );
  };

  return (
    <div className="h-full flex flex-col">
      <div className="flex items-center justify-between p-2 border-b border-nndd-border bg-nndd-panel">
        <div className="flex items-center gap-2">
          <div className="flex rounded overflow-hidden border border-nndd-border">
            <button
              onClick={() => setSource('app')}
              className={`text-xs px-3 py-1 ${source === 'app' ? 'bg-nndd-accent text-white' : 'bg-nndd-panel hover:bg-nndd-border'}`}
            >
              アプリ内履歴
            </button>
            <button
              onClick={() => setSource('nico')}
              className={`text-xs px-3 py-1 ${source === 'nico' ? 'bg-nndd-accent text-white' : 'bg-nndd-panel hover:bg-nndd-border'}`}
            >
              ニコ動履歴
            </button>
          </div>
          <span className="text-sm text-nndd-subtext">
            {source === 'app' ? (items.length >= APP_HISTORY_LIMIT ? `新しい順に ${APP_HISTORY_LIMIT} 件` : `${items.length} 件`) : `${nicoItems.length} 件`}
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
        {source === 'app' ? (
          items.length === 0 ? (
            <div className="p-4 text-nndd-subtext">{loadError ? `履歴を読み込めませんでした: ${loadError}` : '履歴はありません。'}</div>
          ) : (
            <table className="nndd-datagrid">
              <thead>
                <tr>
                  <th>タイトル</th>
                  <th className="w-32">動画ID</th>
                  <th className="w-40">視聴日時</th>
                  <th className="w-20">ローカル</th>
                  <th className="w-36">操作</th>
                </tr>
              </thead>
              <tbody>
                {items.map((it, i) => {
                  const resume = resumes[it.videoId];
                  return (
                  <tr
                    key={i}
                    onDoubleClick={() => handlePlay(it.videoId)}
                    onContextMenu={(e) => handleContextMenu(e, { videoId: it.videoId, id: it.id, source: 'app' })}
                    className="cursor-pointer"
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
                    <td>{it.watchedAt.toLocaleString('ja-JP')}</td>
                    <td>
                      {it.isLocal && <span>○</span>}
                    </td>
                    <td>
                      <div className="inline-flex items-center gap-1">
                        <button
                          onClick={() => handlePlay(it.videoId)}
                          className="text-xs px-2 py-0.5 bg-nndd-border hover:bg-nndd-accent rounded"
                          title={it.isLocal ? 'ローカルファイルで再生' : 'ストリーミングで再生'}
                        >
                          ▶
                        </button>
                        {it.videoId && (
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
          )
        ) : nicoItems.length === 0 ? (
          <div className="p-4 text-nndd-subtext">
            {nicoLoaded ? 'ニコ動履歴はありません。ニコニコ動画にログインしていない可能性があります。' : '読込中…'}
          </div>
        ) : (
          <table className="nndd-datagrid">
            <thead>
              <tr>
                <th>タイトル</th>
                <th className="w-32">動画ID</th>
                <th className="w-40">視聴日時</th>
                <th className="w-36">操作</th>
              </tr>
            </thead>
            <tbody>
              {nicoItems.map((it, i) => (
                <tr
                  key={i}
                  onDoubleClick={() => handlePlay(it.videoId)}
                  onContextMenu={(e) => handleContextMenu(e, { videoId: it.videoId, source: 'nico' })}
                  className="cursor-pointer"
                >
                  <td>{it.title}</td>
                  <td>{it.videoId}</td>
                  <td>{it.watchedAt ? new Date(it.watchedAt).toLocaleString('ja-JP') : '-'}</td>
                  <td>
                    <div className="inline-flex items-center gap-1">
                      <button
                        onClick={() => handlePlay(it.videoId)}
                        className="text-xs px-2 py-0.5 bg-nndd-border hover:bg-nndd-accent rounded"
                        title="ストリーミングで再生"
                      >
                        ▶
                      </button>
                      <button
                        onClick={() => handleOpenNiconico(it.videoId)}
                        className="text-xs px-2 py-0.5 bg-nndd-border hover:bg-nndd-accent rounded"
                        title="ニコニコ動画で再生"
                      >
                        ニコ動で開く
                      </button>
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
      {menu && (
        <ContextMenuPopup x={menu.x} y={menu.y} onClose={() => setMenu(null)}>
          <MenuItem onClick={() => { setMenu(null); handlePlay(menu.videoId); }}>▶ 再生</MenuItem>
          <MenuItem onClick={() => { setMenu(null); handleOpenNiconico(menu.videoId); }}>ニコニコ動画で開く</MenuItem>
          <MenuItem onClick={() => void handleRemove(menu)}>
            {menu.source === 'app' ? '履歴から削除' : 'ニコ動履歴から削除'}
          </MenuItem>
        </ContextMenuPopup>
      )}
    </div>
  );
}
