import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { LibraryDeleteResult, LibraryScanProgress, LibraryScanResult, NNDDREVideo } from '@shared/types';
import { IpcChannel } from '@shared/types';
import { tagDictionaryUrl, watchUrl } from '@shared/utils/nicoUrl';
import { ContextMenuPopup, MenuItem } from '../common/VideoCard';
import { useAppStore } from '@renderer/store/useAppStore';
import { compareText } from '../../util/compareText';
import { isVideoId } from '@shared/utils/videoId';
import { describeEnqueueMany, enqueueDownload, enqueueRenew, type LibraryRenewKind } from '../../util/enqueueDownload';
import { useConfig } from '@renderer/hooks/useConfig';
import { useSelectionKeys } from '@renderer/hooks/useListSelection';
import { useLibraryVideos } from '@renderer/hooks/library/useLibraryVideos';
import { useLibraryFolderTree } from '@renderer/hooks/library/useLibraryFolderTree';
import { useLanLibrary } from '@renderer/hooks/library/useLanLibrary';
import { useLibraryFolderCreate } from '@renderer/hooks/library/useLibraryFolderCreate';
import { useNgTags } from '@renderer/hooks/library/useNgTags';
import { useFreeSpace } from '@renderer/hooks/useFreeSpace';
import {
  LAN_FOLDER,
  bumpThumbRevision,
  dirOf,
  extractVideoId,
  isAudioOnlyVideo,
  isSameOrSubFolder,
  libraryTitle,
  type LibraryDisplayMode,
  type LibraryItemHandlers,
  type SortCol,
  type SortDir,
  type ViewMode
} from './libraryUtils';
import { FolderCreateArea, LibraryFolderList, LibraryTagList, ROOT_DROP, TabBtn } from './LibrarySidebarParts';
import { LanLibraryPane } from './LanLibraryPane';
import { ListFooter } from '../common/ListFooter';
import { LibraryToolbar } from './LibraryToolbar';
import { LibraryGridView } from './LibraryGridView';
import { LibraryTableView } from './LibraryTableView';
import { PastLogDialog } from './PastLogDialog';
import { VideoEditDialog } from './VideoEditDialog';
import { toUserFriendlyErrorMessage } from '@shared/utils/errorMessage';
import { canPlayStreaming, openVideo, openVideoStreaming } from '@renderer/util/openPlayer';

/** 「ライブラリが空」の更新確認を、アプリ起動中に一度だけ出すための印 (本家の askAndRenewAtBootTime 相当) */
let emptyLibraryPrompted = false;

/** 確認画面に並べる動画の名前の数 */
const CONFIRM_NAMES = 10;

/** 設定で無効にしているときは、一覧の読み込みも行わない (元: 本家の「ライブラリを有効にする」) */
export function LibraryView(): JSX.Element | null {
  const [enabled, , loading] = useConfig('ui.libraryEnabled');
  const setPendingSettingsTab = useAppStore((s) => s.setPendingSettingsTab);
  const setActiveTab = useAppStore((s) => s.setActiveTab);
  if (loading) return null;
  if (enabled) return <LibraryPane />;
  return (
    <div className="p-4 text-sm space-y-2">
      <p>ライブラリの表示は、設定で無効になっています。</p>
      <p className="text-xs text-nndd-subtext">DL済みかどうかの判定と、再生回数の記録は続けています。</p>
      <button
        onClick={() => { setPendingSettingsTab('library'); setActiveTab('settings'); }}
        className="text-xs px-3 py-1 bg-nndd-border rounded hover:opacity-80"
      >
        設定を開く
      </button>
    </div>
  );
}

function LibraryPane(): JSX.Element {
  const [scanning, setScanning] = useState(false);
  const [scanProgress, setScanProgress] = useState<LibraryScanProgress | null>(null);
  const [selected, setSelected] = useState<number | null>(null);
  const [mode, setMode] = useState<ViewMode>('folder');
  const [selectedTag, setSelectedTag] = useState<string | null>(null);
  const [selectedFolder, setSelectedFolder] = useState<string | null>(null);
  const [searchText, setSearchText] = useState('');
  const [favoriteOnly, setFavoriteOnly] = useState(false);
  const globalLibraryMode = useAppStore((s) => s.libraryViewMode);
  const [displayMode, setDisplayMode] = useState<LibraryDisplayMode>(globalLibraryMode);
  const [sortCol, setSortCol] = useState<SortCol>('pubDate');
  const [sortDir, setSortDir] = useState<SortDir>('asc');
  const [ctxMenu, setCtxMenu] = useState<{ x: number; y: number; video: NNDDREVideo } | null>(null);
  const [tagCtxMenu, setTagCtxMenu] = useState<{ x: number; y: number; tag: string } | null>(null);
  const { ngTags, hideTag, showTag } = useNgTags();
  const [tagFilter, setTagFilter] = useState('');
  const setActiveTab = useAppStore((s) => s.setActiveTab);
  const setPendingSearchTag = useAppStore((s) => s.setPendingSearchTag);
  const showToast = useAppStore((s) => s.showToast);
  const ctxVideoId = ctxMenu ? extractVideoId(ctxMenu.video.videoName) : null;
  const [folderCtxMenu, setFolderCtxMenu] = useState<{ x: number; y: number; path: string } | null>(null);
  const [editing, setEditing] = useState<NNDDREVideo | null>(null);
  const [pastLogVideo, setPastLogVideo] = useState<NNDDREVideo | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [includeSubfolders, setIncludeSubfolders] = useConfig('ui.libraryIncludeSubfolders');

  // LAN
  const [lanEnabled, setLanEnabled] = useState(false);
  const lan = useLanLibrary();

  // 並び順の初期値。設定で変えたときにも反映する (この画面で変えた並び順は保存しない)
  const [defaultSortCol] = useConfig('ui.librarySortCol');
  const [defaultSortDir] = useConfig('ui.librarySortDir');
  useEffect(() => {
    setSortCol(defaultSortCol);
    setSortDir(defaultSortDir);
  }, [defaultSortCol, defaultSortDir]);

  // LAN の設定は、設定タブで変えたあとに戻ってきたときにも反映する
  const activeTab = useAppStore((s) => s.activeTab);
  useEffect(() => {
    if (activeTab !== 'library') return;
    window.nndd.invoke<{ enabled: boolean; address: string; port: number }>(
      window.nndd.channels.CONFIG_GET, 'remoteNndd'
    ).then((cfg) => {
      const enabled = !!(cfg?.enabled && cfg.address);
      setLanEnabled(enabled);
      if (!enabled) setSelectedFolder((cur) => (cur === LAN_FOLDER ? null : cur));
    }).catch(() => {});
  }, [activeTab]);

  useEffect(() => { setDisplayMode(globalLibraryMode); }, [globalLibraryMode]);

  const [selectedVideoIds, setSelectedVideoIds] = useState<Set<number>>(new Set());
  const lastClickedIdRef = useRef<number | null>(null);
  const [dragOverFolder, setDragOverFolder] = useState<string | null>(null);
  const [moveError, setMoveError] = useState<string | null>(null);
  const [moving, setMoving] = useState(false);
  // 一覧の仮想スクロール用。要素が付いた時点で描画し直せるよう ref ではなく state で持つ
  const [scrollElement, setScrollElement] = useState<HTMLDivElement | null>(null);

  // 動画一覧の読み込み (初回・タブ復帰時・DL 完了時に reload)
  const { videos, setVideos, commentOnlyVideos, setCommentOnlyVideos, loading, loadError, fsFolders, reload } = useLibraryVideos();

  const folderCreate = useLibraryFolderCreate(reload);
  const freeSpace = useFreeSpace(videos.length);

  // フォルダ選択中は、フォルダ・タグ両モードでそのフォルダ内の動画だけを対象にする
  const folderScope = selectedFolder !== null && selectedFolder !== LAN_FOLDER ? selectedFolder : null;
  const isInFolder = useCallback(
    (v: NNDDREVideo, folder: string): boolean =>
      includeSubfolders ? isSameOrSubFolder(dirOf(v.uri), folder) : dirOf(v.uri) === folder,
    [includeSubfolders]
  );

  const tagStats = useMemo(() => {
    const ng = new Set(ngTags);
    const words = tagFilter.toLowerCase().split(/\s+/).filter(Boolean);
    const map = new Map<string, number>();
    for (const v of videos) {
      if (folderScope !== null && !isInFolder(v, folderScope)) continue;
      for (const t of v.tagStrings) {
        if (ng.has(t)) continue;
        map.set(t, (map.get(t) ?? 0) + 1);
      }
    }
    return [...map.entries()]
      .filter(([t]) => {
        const lower = t.toLowerCase();
        return words.every((w) => lower.includes(w));
      })
      .sort((a, b) => b[1] - a[1]);
  }, [videos, ngTags, tagFilter, folderScope, isInFolder]);

  const handleHideTag = async (tag: string): Promise<void> => {
    await hideTag(tag);
    if (selectedTag === tag) setSelectedTag(null);
  };

  const { folderTree, folderVideoCounts, expandedFolders, toggleFolderExpand, remapExpandedFolders } =
    useLibraryFolderTree(videos, fsFolders, includeSubfolders);

  const handleFolderDragOver = (path: string, e: React.DragEvent): void => {
    const isFolderDrag = e.dataTransfer.types.includes('application/nndd-folder-path');
    // 「すべて」(ライブラリ直下) は、フォルダのドロップだけ受け付ける
    if (path === ROOT_DROP ? isFolderDrag : isFolderDrag || e.dataTransfer.types.includes('application/nndd-video-ids')) {
      e.preventDefault();
      e.dataTransfer.dropEffect = 'move';
      setDragOverFolder(path);
    }
  };

  const filtered = useMemo(() => {
    if (selectedFolder === LAN_FOLDER && mode === 'folder') return [];
    return (mode === 'commentOnly' ? commentOnlyVideos : videos).filter((v) => {
      if (mode === 'tag' && selectedTag) {
        if (!v.tagStrings.includes(selectedTag)) return false;
      }
      if ((mode === 'folder' || mode === 'tag') && folderScope !== null) {
        if (!isInFolder(v, folderScope)) return false;
      }
      if (favoriteOnly && !v.isFavorite) return false;
      if (searchText.trim()) {
        const q = searchText.trim().toLowerCase();
        const hit =
          v.videoName.toLowerCase().includes(q) ||
          v.description.toLowerCase().includes(q) ||
          v.tagStrings.some((t) => t.toLowerCase().includes(q));
        if (!hit) return false;
      }
      return true;
    });
  }, [videos, commentOnlyVideos, mode, selectedTag, selectedFolder, folderScope, isInFolder, favoriteOnly, searchText]);

  // 表示から外れた動画は選択からも外す (見えていない動画が、ドラッグでの移動などに巻き込まれないように)
  useEffect(() => {
    setSelectedVideoIds((prev) => {
      if (prev.size === 0) return prev;
      const visible = new Set(filtered.map((v) => v.id));
      const next = new Set([...prev].filter((id) => visible.has(id)));
      return next.size === prev.size ? prev : next;
    });
  }, [filtered]);

  const sorted = useMemo(() => {
    return [...filtered].sort((a, b) => {
      let cmp = 0;
      if (sortCol === 'videoName') {
        cmp = compareText(a.videoName, b.videoName);
      } else if (sortCol === 'time') {
        cmp = a.time - b.time;
      } else if (sortCol === 'playCount') {
        cmp = a.playCount - b.playCount;
      } else if (sortCol === 'creationDate') {
        cmp = a.creationDate.getTime() - b.creationDate.getTime();
      } else {
        const at = a.pubDate?.getTime() ?? 0;
        const bt = b.pubDate?.getTime() ?? 0;
        cmp = at - bt;
      }
      return sortDir === 'asc' ? cmp : -cmp;
    });
  }, [filtered, sortCol, sortDir]);

  const handleSort = (col: SortCol): void => {
    if (sortCol === col) {
      setSortDir((d) => (d === 'asc' ? 'desc' : 'asc'));
    } else {
      setSortCol(col);
      setSortDir('asc');
    }
  };

  const sortIndicator = (col: SortCol): string => {
    if (sortCol !== col) return '';
    return sortDir === 'asc' ? ' ▲' : ' ▼';
  };

  const handleVideoClick = (v: NNDDREVideo, e: React.MouseEvent): void => {
    const isMulti = e.ctrlKey || e.metaKey;
    // Ctrl+クリックで選択を外した動画を、Delete キーなどの対象に残さない
    setSelected(isMulti && selectedVideoIds.has(v.id) ? null : v.id);
    if (isMulti) {
      setSelectedVideoIds((prev) => {
        const next = new Set(prev);
        if (next.has(v.id)) next.delete(v.id);
        else next.add(v.id);
        return next;
      });
      lastClickedIdRef.current = v.id;
    } else if (e.shiftKey && sorted.some((x) => x.id === lastClickedIdRef.current)) {
      const lastIdx = sorted.findIndex((x) => x.id === lastClickedIdRef.current);
      const currIdx = sorted.findIndex((x) => x.id === v.id);
      const [from, to] = lastIdx <= currIdx ? [lastIdx, currIdx] : [currIdx, lastIdx];
      setSelectedVideoIds(new Set(sorted.slice(from, to + 1).map((x) => x.id)));
    } else {
      setSelectedVideoIds(new Set());
      lastClickedIdRef.current = v.id;
    }
  };

  const handleVideoDragStart = (e: React.DragEvent, v: NNDDREVideo): void => {
    // 選択していない動画をドラッグしたときは、その動画だけを対象にする
    const ids = selectedVideoIds.has(v.id) ? [...selectedVideoIds] : [v.id];
    e.dataTransfer.setData('application/nndd-video-ids', JSON.stringify(ids));
    e.dataTransfer.effectAllowed = 'move';
  };

  const handleFolderDrop = async (e: React.DragEvent, targetFolder: string): Promise<void> => {
    e.preventDefault();
    setDragOverFolder(null);
    const folderSrc = e.dataTransfer.getData('application/nndd-folder-path');
    if (folderSrc) {
      setMoveError(null);
      try {
        const dest = await window.nndd.invoke<string>(IpcChannel.LIBRARY_FOLDER_MOVE, {
          path: folderSrc,
          targetParent: targetFolder === ROOT_DROP ? null : targetFolder
        });
        remapFolders(folderSrc, dest);
        reload();
      } catch (err) {
        setMoveError(toUserFriendlyErrorMessage(err));
      }
      return;
    }
    if (targetFolder === ROOT_DROP) return;
    const raw = e.dataTransfer.getData('application/nndd-video-ids');
    if (!raw) return;
    const videoIds = JSON.parse(raw) as number[];
    setMoveError(null);
    setMoving(true);
    try {
      await window.nndd.invoke(IpcChannel.LIBRARY_VIDEO_MOVE, { videoIds, targetFolder });
      setSelectedVideoIds(new Set());
      reload();
    } catch (err) {
      setMoveError(toUserFriendlyErrorMessage(err));
      reload(); // 一部だけ移動できていることがある
    } finally {
      setMoving(false);
    }
  };

  const handlePlay = (v: NNDDREVideo): void => {
    const dir = dirOf(v.uri);
    const folderPlaylist = sorted
      .filter((x) => dirOf(x.uri) === dir)
      .map((x) => x.uri);
    openVideo({
      localPath: v.uri,
      videoId: extractVideoId(v.videoName) ?? undefined,
      folderPlaylist: folderPlaylist.length > 1 ? folderPlaylist : undefined
    });
  };

  const handleDelete = async (v: NNDDREVideo): Promise<void> => {
    const ok = confirm(
      `「${v.videoName}」を削除します。\n動画本体・サムネ・コメント・ThumbInfo.xml も削除されます。\nよろしいですか？`
    );
    if (!ok) return;
    setMoveError(null);
    try {
      await window.nndd.invoke(window.nndd.channels.LIBRARY_DELETE, v.id);
    } catch (err) {
      setMoveError(toUserFriendlyErrorMessage(err));
      reload(); // 一部のファイルだけ削除できていることがある
      return;
    }
    setSelected(null);
    reload();
  };

  const handleDeleteMany = async (targets: NNDDREVideo[]): Promise<void> => {
    if (targets.length === 0 || deleting) return;
    if (targets.length === 1) return handleDelete(targets[0]);
    const names = targets.slice(0, CONFIRM_NAMES).map((v) => `・${v.videoName}`).join('\n');
    const rest = targets.length > CONFIRM_NAMES ? `\nほか ${targets.length - CONFIRM_NAMES} 件` : '';
    const ok = confirm(
      `次の ${targets.length} 件を削除します。\n動画本体・サムネ・コメント・ThumbInfo.xml も削除されます。\nよろしいですか？\n\n${names}${rest}`
    );
    if (!ok) return;
    setMoveError(null);
    setDeleting(true);
    try {
      const r = await window.nndd.invoke<LibraryDeleteResult>(IpcChannel.LIBRARY_DELETE_MANY, targets.map((v) => v.id));
      if (r.failed.length > 0) {
        setMoveError(`${r.failed.length} 件を削除できませんでした。再生中・ダウンロード中なら終わってから、もう一度試してください: ${r.failed.join('、')}`);
      } else if (r.notFound > 0) {
        setMoveError(`${r.notFound} 件は、一覧の内容が変わっていたため削除していません。もう一度選んで削除してください`);
      } else showToast(`${r.deleted}件を削除しました`);
      setSelected(null);
    } catch (err) {
      setMoveError(toUserFriendlyErrorMessage(err));
    } finally {
      setDeleting(false);
      reload();
    }
  };

  /** 選択中の動画 (複数選択が無ければ、クリックした1件) */
  const selectedVideos = (): NNDDREVideo[] =>
    sorted.filter((v) => (selectedVideoIds.size > 0 ? selectedVideoIds.has(v.id) : v.id === selected));

  /** 選択している動画を右クリックしたときは選択中の全部、そうでなければその1件 */
  const ctxTargets = ctxMenu
    ? selectedVideoIds.has(ctxMenu.video.id) ? selectedVideos() : [ctxMenu.video]
    : [];

  /** コメントなどを取り直せる動画。保存した生放送 (lv…) は、番組が残っていないので対象にしない */
  const renewable = (targets: NNDDREVideo[]): { videoId: string; title: string; audioOnly: boolean }[] =>
    targets.flatMap((v) => {
      const videoId = extractVideoId(v.videoName);
      return videoId && isVideoId(videoId)
        ? [{ videoId, title: libraryTitle(v.videoName), audioOnly: isAudioOnlyVideo(v) }]
        : [];
    });

  const handleRenew = async (targets: NNDDREVideo[], kind: LibraryRenewKind): Promise<void> => {
    const items = renewable(targets);
    if (items.length === 0) return;
    // 取り直した動画は .mp4 (音声のみは .m4a) で保存する。元が別の形式なら、元のファイルは残る
    const kept = targets.filter((v) => renewable([v]).length > 0 && !/\.(?:mp4|m4a|xml)$/i.test(v.uri)).length;
    if (
      kind === 'all' &&
      !confirm(
        `${items.length} 件の動画をダウンロードし直します (DLリストに追加します)。\n今の動画ファイルは、ダウンロードが終わったときに置き換わります。${kept > 0 ? `\nこのうち ${kept} 件は .flv など別の形式なので、.mp4 を新しく保存し、今のファイルも残します。` : ''}\nよろしいですか？`
      )
    ) return;
    const r = await enqueueRenew(items, kind);
    const skipped = targets.length - items.length;
    const message = describeEnqueueMany(r, skipped > 0 ? [`動画IDが無いもの・生放送の${skipped}件は対象外`] : []);
    if (r.failed > 0) showToast(`${message}。${r.failed}件は追加できませんでした: ${r.error}`, 6000);
    else showToast(message);
  };

  /** 右クリックメニューの「更新」の項目。count は、複数を対象にするときに出す件数 */
  const renewMenuItems = (targets: NNDDREVideo[], showCount: boolean, close: () => void): JSX.Element | null => {
    const count = renewable(targets).length;
    if (count === 0) return null;
    const suffix = showCount ? ` (${count}件)` : '';
    const item = (kind: LibraryRenewKind, label: string): JSX.Element => (
      <MenuItem onClick={() => { void handleRenew(targets, kind); close(); }}>{label}{suffix}</MenuItem>
    );
    return (
      <>
        {item('comment', '💬 コメントを更新')}
        {item('exceptVideo', '💬 動画以外 (コメント・サムネイル・動画情報) を取り直す')}
        {item('all', '⬇ 動画も含めてすべて取り直す')}
      </>
    );
  };

  useSelectionKeys(
    activeTab === 'library' && !(selectedFolder === LAN_FOLDER && mode === 'folder') &&
      editing === null && pastLogVideo === null && ctxMenu === null && folderCtxMenu === null && tagCtxMenu === null,
    {
      selectAll: () => setSelectedVideoIds(new Set(sorted.map((v) => v.id))),
      clear: () => setSelectedVideoIds(new Set()),
      remove: () => void handleDeleteMany(selectedVideos())
    }
  );

  const handleToggleFavorite = async (v: NNDDREVideo): Promise<void> => {
    const next = !v.isFavorite;
    setMoveError(null);
    const show = (isFavorite: boolean): void => {
      const apply = (prev: NNDDREVideo[]): NNDDREVideo[] => prev.map((x) => (x.id === v.id ? { ...x, isFavorite } : x));
      setVideos(apply);
      setCommentOnlyVideos(apply);
    };
    // 保存を待たずに表示を変える (続けて押したときに、前の状態のまま切り替えないように)
    show(next);
    try {
      await window.nndd.invoke(window.nndd.channels.LIBRARY_SET_FAVORITE, v.id, next);
    } catch (err) {
      show(!next);
      setMoveError(toUserFriendlyErrorMessage(err));
    }
  };

  const handleVideoContextMenu = (e: React.MouseEvent, v: NNDDREVideo): void => {
    e.preventDefault();
    e.stopPropagation();
    setCtxMenu({ x: e.clientX, y: e.clientY, video: v });
  };

  const handleOpenFolder = (v: NNDDREVideo): void => {
    const dir = dirOf(v.uri);
    window.nndd.invoke(window.nndd.channels.SYS_OPEN_PATH, dir);
  };

  const handleOpenNiconico = (v: NNDDREVideo): void => {
    const videoId = extractVideoId(v.videoName);
    if (!videoId) return;
    window.nndd.invoke(window.nndd.channels.SYS_OPEN_PATH, watchUrl(videoId));
  };

  // スキャンはメインウィンドウを閉じても main 側で続くので、進捗は常時購読しておく
  useEffect(() => {
    return window.nndd.on(
      window.nndd.channels.LIBRARY_SCAN_PROGRESS,
      (progress: LibraryScanProgress) => setScanProgress(progress)
    );
  }, []);

  /**
   * @param full true なら変更の有無に関わらず全件の付帯情報(ThumbInfo等)を読み直す
   * @param folder 指定すると、そのフォルダとその中だけを調べる
   */
  const handleScan = async (full = false, folder?: string): Promise<void> => {
    setScanning(true);
    setScanProgress(null);
    setMoveError(null);
    try {
      const r = await window.nndd.invoke<LibraryScanResult>(window.nndd.channels.LIBRARY_SCAN, { full, folder });
      reload();
      const summary = `追加 ${r.added} / 更新 ${r.updated} / 削除 ${r.removed} / 変更なし ${r.unchanged}`;
      if (r.cancelled) showToast(`スキャンを中断しました (${summary})`);
      else if (r.removalSkipped === 'notFound' && folder !== undefined) {
        setMoveError('フォルダが見つからないため、更新できませんでした');
      } else if (r.removalSkipped === 'notFound') {
        setMoveError('保存先のフォルダが見つからないため、スキャンできませんでした。ドライブの接続と、設定の保存先を確認してください');
      } else if (r.removalSkipped === 'empty') {
        showToast(`ライブラリが空に見えるため、DBからの削除は行いませんでした。フォルダ/ドライブの接続を確認してください (${summary})`, 6000);
      } else if (r.removalSkipped === 'unreadable') {
        showToast(`読み込めないフォルダ・未接続のドライブがあるため、その配下の動画はDBから削除していません (${summary})`, 6000);
      } else showToast(`スキャン完了: ${summary}`);
    } catch (err) {
      setMoveError(`ライブラリの更新に失敗しました: ${toUserFriendlyErrorMessage(err)}`);
      reload(); // 途中まで反映されていることがある
    } finally {
      setScanning(false);
      setScanProgress(null);
    }
  };

  const handleScanCancel = (): void => {
    window.nndd.invoke(window.nndd.channels.LIBRARY_SCAN_CANCEL);
  };

  // ライブラリが空なら、最初に開いたときに一度だけ更新 (スキャン) するか確認する
  useEffect(() => {
    // 読み込みに失敗したときは、空かどうか分からない
    if (loading || loadError || emptyLibraryPrompted) return;
    emptyLibraryPrompted = true;
    if (videos.length > 0 || commentOnlyVideos.length > 0) return;
    if (window.confirm('ライブラリに動画が登録されていません。\n今すぐ動画の保存先をスキャンしてライブラリを更新しますか?\n(動画が多いと時間がかかることがあります。後から「ライブラリを更新」でも実行できます。)')) {
      void handleScan();
    }
    // 読み込みが終わった最初の1回だけ判定する
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [loading, loadError]);

  /** フォルダの移動・名前変更のあと、選択中のフォルダと、開いているフォルダを新しいパスに付け替える */
  const remapFolders = (oldPath: string, newPath: string): void => {
    remapExpandedFolders(oldPath, newPath);
    setSelectedFolder((cur) => {
      if (cur === null || cur === LAN_FOLDER) return cur;
      return isSameOrSubFolder(cur, oldPath) ? newPath + cur.slice(oldPath.length) : cur;
    });
  };

  const handleFolderRename = async (folderPath: string, newName: string): Promise<void> => {
    setMoveError(null);
    try {
      const dest = await window.nndd.invoke<string>(IpcChannel.LIBRARY_FOLDER_RENAME, { path: folderPath, newName });
      remapFolders(folderPath, dest);
      reload();
    } catch (err) {
      setMoveError(toUserFriendlyErrorMessage(err));
    }
  };

  const handleFolderDelete = async (folderPath: string): Promise<void> => {
    const label = folderPath.split(/[/\\]/).pop() || folderPath;
    const ok = confirm(
      `フォルダ「${label}」を削除します。\n配下の動画ファイルもすべて削除されます。\nよろしいですか？`
    );
    if (!ok) return;
    setMoveError(null);
    try {
      await window.nndd.invoke(IpcChannel.LIBRARY_FOLDER_DELETE, folderPath);
      // 配下のフォルダを選択していたときも、選択を解除する
      setSelectedFolder((cur) => (cur !== null && isSameOrSubFolder(cur, folderPath) ? null : cur));
    } catch (err) {
      setMoveError(toUserFriendlyErrorMessage(err));
    }
    reload();
  };

  /** 表示中の一覧を連続再生 (選択中の動画、なければクリック中の動画、なければ先頭から) */
  const handleContinuousPlay = (audioOnly: boolean): void => {
    if (sorted.length === 0) return;
    const paths = sorted.map((x) => x.uri);
    const startIdx = selectedVideoIds.size > 0
      ? sorted.findIndex((x) => selectedVideoIds.has(x.id))
      : selected !== null
      ? sorted.findIndex((x) => x.id === selected)
      : 0;
    const startVideo = sorted[startIdx >= 0 ? startIdx : 0];
    openVideo({
      localPath: startVideo.uri,
      videoId: extractVideoId(startVideo.videoName) ?? undefined,
      folderPlaylist: paths,
      enableFolderAutoNext: true,
      audioOnly: audioOnly || undefined,
    });
  };

  const itemHandlers: LibraryItemHandlers = {
    onClick: handleVideoClick,
    // 「コメントのみ」は動画ファイルが無いので再生操作を出さない
    onPlay: mode === 'commentOnly' ? undefined : handlePlay,
    onDragStart: handleVideoDragStart,
    onContextMenu: handleVideoContextMenu,
    onToggleFavorite: handleToggleFavorite,
    onOpenFolder: handleOpenFolder,
    onOpenNiconico: handleOpenNiconico,
    onDelete: handleDelete
  };

  const isLanTab = selectedFolder === LAN_FOLDER && mode === 'folder';

  return (
    <div className="h-full flex">
      {/* 左ペイン: タグ / フォルダ */}
      <aside className="w-64 border-r border-nndd-border bg-nndd-panel flex flex-col">
        <div className="flex border-b border-nndd-border text-xs">
          <TabBtn active={mode === 'folder'} onClick={() => setMode('folder')}>フォルダ</TabBtn>
          <TabBtn active={mode === 'tag'} onClick={() => setMode('tag')}>タグ</TabBtn>
          <TabBtn active={mode === 'commentOnly'} onClick={() => setMode('commentOnly')}>コメントのみ</TabBtn>
        </div>

        <div className="flex-1 overflow-auto p-2 text-sm">
          {mode === 'tag' && (
            <LibraryTagList
              tagStats={tagStats}
              selectedTag={selectedTag}
              onSelectTag={setSelectedTag}
              onContextMenuTag={(e, tag) => {
                e.preventDefault();
                e.stopPropagation();
                setTagCtxMenu({ x: e.clientX, y: e.clientY, tag });
              }}
              hiddenTags={ngTags}
              onShowTag={(tag) => void showTag(tag)}
              tagFilter={tagFilter}
              onTagFilterChange={setTagFilter}
              scopeLabel={folderScope !== null ? (folderScope.split(/[/\\]/).pop() || folderScope) : null}
              onClearScope={() => setSelectedFolder(null)}
            />
          )}

          {mode === 'folder' && (
            <LibraryFolderList
              totalCount={videos.length}
              selectedFolder={selectedFolder}
              onSelectFolder={setSelectedFolder}
              folderTree={folderTree}
              dragOverFolder={dragOverFolder}
              expandedFolders={expandedFolders}
              folderVideoCounts={folderVideoCounts}
              onToggleExpand={toggleFolderExpand}
              onDeleteFolder={(path) => void handleFolderDelete(path)}
              onRenameFolder={handleFolderRename}
              onContextMenuFolder={(e, path) => {
                e.preventDefault();
                e.stopPropagation();
                setFolderCtxMenu({ x: e.clientX, y: e.clientY, path });
              }}
              includeSubfolders={includeSubfolders}
              onIncludeSubfoldersChange={(v) => void setIncludeSubfolders(v)}
              onDragOverFolder={handleFolderDragOver}
              onDragLeaveFolder={() => setDragOverFolder(null)}
              onDropFolder={handleFolderDrop}
              lanEnabled={lanEnabled}
              lanReachable={lan.lanReachable}
              lanLoading={lan.lanLoading}
              lanVideoCount={lan.lanVideos.length}
              onSelectLan={() => {
                setSelectedFolder(LAN_FOLDER);
                void lan.loadLan();
              }}
            />
          )}
        </div>

        {/* フォルダ追加エリア */}
        {mode === 'folder' && !isLanTab && (
          <FolderCreateArea
            folderCreateError={folderCreate.folderCreateError}
            showFolderInput={folderCreate.showFolderInput}
            setShowFolderInput={folderCreate.setShowFolderInput}
            newFolderName={folderCreate.newFolderName}
            setNewFolderName={folderCreate.setNewFolderName}
            onCreate={folderCreate.handleFolderCreate}
          />
        )}
      </aside>

      {/* 右ペイン */}
      <main className="flex-1 flex flex-col">
        {isLanTab ? (
          /* LANライブラリペイン */
          <LanLibraryPane
            lanSearchText={lan.lanSearchText}
            onLanSearchTextChange={lan.setLanSearchText}
            lanReachable={lan.lanReachable}
            lanLoading={lan.lanLoading}
            lanVideos={lan.lanVideos}
            playingLanId={lan.playingLanId}
            onReload={lan.loadLan}
            onPlay={lan.handleLanPlay}
          />
        ) : (
          /* ローカルライブラリペイン */
          <>
            <LibraryToolbar
              searchText={searchText}
              onSearchTextChange={setSearchText}
              favoriteOnly={favoriteOnly}
              onToggleFavoriteOnly={() => setFavoriteOnly((v) => !v)}
              filteredCount={filtered.length}
              moving={moving}
              deleting={deleting}
              selectedCount={selectedVideoIds.size}
              moveError={moveError ?? (loadError && `ライブラリを読み込めませんでした: ${loadError}`)}
              displayMode={displayMode}
              onToggleDisplayMode={() => setDisplayMode(displayMode === 'table' ? 'grid' : 'table')}
              continuousPlayDisabled={sorted.length === 0 || mode === 'commentOnly'}
              onContinuousPlay={handleContinuousPlay}
              scanning={scanning}
              scanProgress={scanProgress}
              onScan={(full) => void handleScan(full)}
              onScanCancel={handleScanCancel}
            />
            <div ref={setScrollElement} className="flex-1 overflow-auto">
              {loading ? (
                <div className="p-4 text-nndd-subtext">読み込み中…</div>
              ) : filtered.length === 0 ? (
                <div className="p-4 text-nndd-subtext">
                  {mode === 'commentOnly' && commentOnlyVideos.length === 0
                    ? 'コメントのみで取得した動画はありません。動画カードのDLメニューから「コメントのみダウンロード」するとここに表示されます。'
                    : mode !== 'commentOnly' && videos.length === 0
                    ? 'ライブラリは空です。動画をダウンロードするとここに表示されます。'
                    : '該当する動画はありません。'}
                </div>
              ) : displayMode === 'grid' ? (
                <LibraryGridView
                  videos={sorted}
                  scrollElement={scrollElement}
                  selected={selected}
                  selectedVideoIds={selectedVideoIds}
                  {...itemHandlers}
                />
              ) : (
                <LibraryTableView
                  videos={sorted}
                  scrollElement={scrollElement}
                  selected={selected}
                  selectedVideoIds={selectedVideoIds}
                  onSort={handleSort}
                  sortIndicator={sortIndicator}
                  {...itemHandlers}
                />
              )}
            </div>
            {/* 下部の状態表示 (本家と同じ: 項目数と保存先ドライブの空き容量) */}
            <ListFooter>
              {mode === 'commentOnly' ? commentOnlyVideos.length : videos.length} 項目
              {filtered.length !== (mode === 'commentOnly' ? commentOnlyVideos.length : videos.length)
                ? ` (表示中 ${filtered.length} 項目)`
                : ''}
              {freeSpace ? `, ${freeSpace}` : ''}
            </ListFooter>
          </>
        )}
      </main>
      {tagCtxMenu && (
        <ContextMenuPopup
          x={tagCtxMenu.x}
          y={tagCtxMenu.y}
          onClose={() => setTagCtxMenu(null)}
        >
          <MenuItem onClick={() => { setPendingSearchTag(tagCtxMenu.tag); setActiveTab('search'); setTagCtxMenu(null); }}>
            検索
          </MenuItem>
          <MenuItem
            onClick={() => {
              void window.nndd.invoke(window.nndd.channels.SYS_OPEN_PATH, tagDictionaryUrl(tagCtxMenu.tag));
              setTagCtxMenu(null);
            }}
          >
            ニコニコ大百科で開く
          </MenuItem>
          <MenuItem onClick={() => { void handleHideTag(tagCtxMenu.tag); setTagCtxMenu(null); }}>
            タグを隠す
          </MenuItem>
        </ContextMenuPopup>
      )}
      {ctxMenu && (
        <ContextMenuPopup
          x={ctxMenu.x}
          y={ctxMenu.y}
          onClose={() => setCtxMenu(null)}
        >
          {mode !== 'commentOnly' && (
            <MenuItem onClick={() => { handlePlay(ctxMenu.video); setCtxMenu(null); }}>▶ 再生</MenuItem>
          )}
          {mode !== 'commentOnly' && ctxVideoId && canPlayStreaming(ctxVideoId) && (
            <MenuItem onClick={() => { openVideoStreaming(ctxVideoId); setCtxMenu(null); }}>☁ ストリーミング再生</MenuItem>
          )}
          <MenuItem onClick={() => { void handleToggleFavorite(ctxMenu.video); setCtxMenu(null); }}>
            {ctxMenu.video.isFavorite ? '☆ お気に入りから外す' : '★ お気に入りに追加'}
          </MenuItem>
          {mode === 'commentOnly' && ctxVideoId && (
            <MenuItem onClick={() => { void enqueueDownload(ctxVideoId, false, 'video').then(showToast); setCtxMenu(null); }}>
              ⬇ 動画をダウンロード
            </MenuItem>
          )}
          {renewMenuItems(ctxTargets, ctxTargets.length > 1, () => setCtxMenu(null))}
          {renewable([ctxMenu.video]).length > 0 && (
            <MenuItem onClick={() => { setPastLogVideo(ctxMenu.video); setCtxMenu(null); }}>🕘 過去ログを取得…</MenuItem>
          )}
          <MenuItem onClick={() => { setEditing(ctxMenu.video); setCtxMenu(null); }}>✎ 動画を編集</MenuItem>
          <MenuItem onClick={() => { void handleDeleteMany(ctxTargets); setCtxMenu(null); }}>
            🗑 削除{ctxTargets.length > 1 ? ` (${ctxTargets.length}件)` : ''}
          </MenuItem>
        </ContextMenuPopup>
      )}
      {folderCtxMenu && (
        <ContextMenuPopup x={folderCtxMenu.x} y={folderCtxMenu.y} onClose={() => setFolderCtxMenu(null)}>
          <MenuItem
            disabled={scanning}
            onClick={() => { void handleScan(false, folderCtxMenu.path); setFolderCtxMenu(null); }}
          >
            🔄 このフォルダの一覧を更新 (サブフォルダも含む)
          </MenuItem>
          {renewMenuItems(videos.filter((v) => isInFolder(v, folderCtxMenu.path)), true, () => setFolderCtxMenu(null))}
        </ContextMenuPopup>
      )}
      {pastLogVideo && <PastLogDialog video={pastLogVideo} onClose={() => setPastLogVideo(null)} />}
      {editing && (
        <VideoEditDialog
          video={editing}
          onCancel={() => setEditing(null)}
          onSaved={(complete) => {
            bumpThumbRevision(editing.uri);
            reload();
            if (!complete) return;
            setEditing(null);
            showToast('動画の情報を変更しました');
          }}
        />
      )}
    </div>
  );
}
