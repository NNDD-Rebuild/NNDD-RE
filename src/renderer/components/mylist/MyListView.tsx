import { useEffect, useMemo, useRef, useState } from 'react';
import type { MyList, MyListItem, Playlist, PlaylistItem } from '@shared/types';
import type { PlaylistM3uImportResult, PlaylistSyncResult } from '@shared/types/playlist';
import { IpcChannel, RssType } from '@shared/types';
import { toUserFriendlyErrorMessage } from '@shared/utils/errorMessage';
import { seriesUrl, watchUrl } from '@shared/utils/nicoUrl';
import type { VideoCardData } from '../common/VideoCard';
import { ListFooter } from '../common/ListFooter';
import { VirtualizedItemList } from '../common/VirtualizedItemList';
import { ErrorNotice } from '../common/ErrorNotice';
import { ContextMenuPopup, MenuItem } from '../common/VideoCard';
import { useAppStore } from '../../store/useAppStore';
import { useWatchedIds } from '@renderer/hooks/useWatchedIds';
import { useConfig } from '@renderer/hooks/useConfig';
import { useLibraryCheck } from '@renderer/hooks/useLibraryCheck';
import { useMylistSearch } from '@renderer/hooks/mylist/useMylistSearch';
import { useMylistAccountImport } from '@renderer/hooks/mylist/useMylistAccountImport';
import { useMylistAddForm } from '@renderer/hooks/mylist/useMylistAddForm';
import { usePendingMylistNavigation } from '@renderer/hooks/mylist/usePendingMylistNavigation';
import { useMylistBulkMenu } from '@renderer/hooks/mylist/useMylistBulkMenu';
import {
  DEFAULT_MYLIST_SORT,
  pageSizeOf,
  sortMylistItems,
  type MylistSort,
  mylistItemToCard,
  playlistItemToCard,
  typeLabel,
  WATCH_LATER_NAME,
  type Selected,
  type SeriesFetchResult
} from './mylistUtils';
import { MyListAddForm, type AddKind } from './MyListAddForm';
import { AccountMylistPanel } from './AccountMylistPanel';
import { ListSidebarRow } from './ListSidebarRow';
import { MyListHeader } from './MyListHeader';
import { MylistEditDialog } from './MylistEditDialog';
import { MylistDeleteDialog } from './MylistDeleteDialog';
import { PlaylistDeleteDialog } from './PlaylistDeleteDialog';
import { MyListFilterBar } from './MyListFilterBar';
import { MyListPagination } from './MyListPagination';
import { MyListItemCell } from './MyListItemCell';
import type { DownloadKind } from '@shared/types/download';
import { enqueueDownload, enqueueNotDownloaded } from '../../util/enqueueDownload';
import { openVideo, showFailure } from '@renderer/util/openPlayer';
import { moveInList, shuffleList } from '@renderer/util/listOrder';
import { PlaylistOrderButtons } from './PlaylistOrderButtons';

/**
 * マイリストタブ。
 * 左ペイン: リモートマイリスト一覧 + ローカル完結の自作プレイリスト一覧 (2セクション)
 * 右ペイン: 選択中リストの動画一覧
 *  - フォルダを選ぶと、中のすべてのマイリストの動画をまとめて表示
 *  - グリッド/リスト切替 (グローバル設定に準じる)
 *  - Shift+クリックで範囲選択、Ctrl+クリックで複数選択
 *  - プレイリスト選択時のみ ▲▼ 並び替え・削除ボタンを表示
 */
export function MyListView(): JSX.Element {
  const [mylists, setMylists] = useState<MyList[]>([]);
  const [playlists, setPlaylists] = useState<Playlist[]>([]);
  const [selected, setSelected] = useState<Selected | null>(null);
  /** 通信を待った後に、今選択しているリストを確かめるための参照 */
  const selectedRef = useRef(selected);
  selectedRef.current = selected;
  const [items, setItems] = useState<VideoCardData[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  /** 表示中のリストの説明文 */
  const [description, setDescription] = useState<string | undefined>(undefined);
  /** フォルダの中のマイリストの読み込み状況 */
  const [folderLoad, setFolderLoad] = useState<{ done: number; total: number } | null>(null);
  const [renewingAll, setRenewingAll] = useState(false);
  const [autoDlResult, setAutoDlResult] = useState<string | null>(null);
  // ページネーション (マイリストのみ)
  const [currentPage, setCurrentPage] = useState(1);
  const currentPageRef = useRef(currentPage);
  currentPageRef.current = currentPage;
  const [totalItems, setTotalItems] = useState(0);
  const itemsRef = useRef(items);
  itemsRef.current = items;
  const totalItemsRef = useRef(totalItems);
  totalItemsRef.current = totalItems;

  // マイリストごとの並び順 (リストのURLをキーに設定へ保存)。取得順以外は全ページを取得して並べ替える
  const [mylistSortMap, setMylistSortMap] = useConfig('ui.mylistSort');
  // チャンネルの一覧には投稿日や再生数が含まれないため、並び替えは対象外
  const sortable = selected?.kind === 'folder' || (selected?.kind === 'mylist' && selected.mylist.type !== RssType.CHANNEL);
  const currentSort: MylistSort =
    (selected?.kind === 'mylist' || selected?.kind === 'folder') && sortable
      ? (mylistSortMap[selected.mylist.myListUrl] ?? DEFAULT_MYLIST_SORT)
      : DEFAULT_MYLIST_SORT;
  const sortActive = sortable && (currentSort.key !== 'default' || currentSort.desc);

  // 自分のマイリスト: 動画ID → サーバー側 itemId (削除用)
  const mylistItemIdsRef = useRef<Map<string, number>>(new Map());
  const rememberItemIds = (list: MyListItem[]): void => {
    for (const d of list) {
      if (d.itemId !== undefined) mylistItemIdsRef.current.set(d.videoId, d.itemId);
    }
  };

  // タイトル検索 (選択中リスト内) と、検索・一括DL用の全ページキャッシュ
  const {
    searchText,
    allItems,
    setAllItems,
    loadingAll,
    setLoadingAll,
    loadedCount,
    setLoadedCount,
    loadAllError,
    cancelLoadAllRef,
    filteredItems: searchedItems,
    loadAllPages,
    resetSearch,
    fetchAllMylistPages,
    handleSearchTextChange,
    handleSearchConfirm
  } = useMylistSearch({ selected, items, totalItems, useAllItems: sortActive, onFetched: rememberItemIds });
  // 並び順を適用した一覧 (以降の表示・連続再生・一括DLはすべてこれを使う)
  const filteredItems = useMemo(
    () => (selected?.kind === 'mylist' || selected?.kind === 'folder' ? sortMylistItems(searchedItems, currentSort) : searchedItems),
    [searchedItems, selected, currentSort]
  );
  const scrollRef = useRef<HTMLDivElement>(null);

  // プレイリスト作成フォーム (ニコニコ同期は意図せず外部にマイリストを作らないよう既定 OFF)
  // 追加フォームの種別と、プレイリスト・フォルダの新規作成名
  const [addKind, setAddKind] = useState<AddKind>('mylist');
  const [createName, setCreateName] = useState('');
  const [newPlaylistSync, setNewPlaylistSync] = useState(false);
  // マイリスト・フォルダ行の右クリックメニューと、登録内容の編集ダイアログ
  const [mylistCtx, setMylistCtx] = useState<{ x: number; y: number; ml: MyList } | null>(null);
  const [editTarget, setEditTarget] = useState<MyList | null>(null);
  // プレイリスト行の右クリックメニュー
  const [playlistCtx, setPlaylistCtx] = useState<{ x: number; y: number; pl: Playlist } | null>(null);

  // 表示モード (グローバル設定に準じる)
  const globalMode = useAppStore((s) => s.contentViewMode);
  const [displayMode, setDisplayMode] = useState<'grid' | 'list'>(globalMode);

  // 選択状態 (shift/ctrl クリック)
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [lastClickedId, setLastClickedId] = useState<string | null>(null);
  // 絞り込みで表示から外れた動画は選択からも外す (選択数の表示と、一括DLの対象を合わせる)
  useEffect(() => {
    setSelectedIds((prev) => {
      if (prev.size === 0) return prev;
      const visible = new Set(filteredItems.map((it) => it.videoId));
      const next = new Set([...prev].filter((id) => visible.has(id)));
      return next.size === prev.size ? prev : next;
    });
  }, [filteredItems]);

  // 左ペイン名前編集
  const [editingUrl, setEditingUrl] = useState<string | null>(null);
  const [editingName, setEditingName] = useState('');
  const [editingPlaylistId, setEditingPlaylistId] = useState<number | null>(null);
  const [editingPlaylistName, setEditingPlaylistName] = useState('');

  // アイコン選択ポップオーバー
  const [iconPickerUrl, setIconPickerUrl] = useState<string | null>(null);
  const [iconPickerPlaylistId, setIconPickerPlaylistId] = useState<number | null>(null);

  // マイリストのフォルダ (展開状態・ドラッグ中の項目・新規フォルダ名)
  const [expandedFolders, setExpandedFolders] = useState<Set<string>>(new Set());
  const [dragUrl, setDragUrl] = useState<string | null>(null);

  // 一括DL中
  const [bulkDling, setBulkDling] = useState(false);
  const { downloadedIds, checkDownloaded } = useLibraryCheck();
  // 既読バッジの照合。全ページ取得済み (並べ替え・検索中) はその全件が対象
  const videoIds = useMemo(() => (allItems ?? items).map((it) => it.videoId), [allItems, items]);
  const watchedIds = useWatchedIds(videoIds);

  const showToast = useAppStore((s) => s.showToast);
  const isLoggedIn = useAppStore((s) => s.isLoggedIn);
  const mylistUnplayed = useAppStore((s) => s.mylistUnplayed);
  // マイリスト・プレイリストはアカウントごと。切り替えたら読み込み直す
  const activeAccountId = useAppStore((s) => s.accounts.activeId);
  // mylists が更新された後に処理するために ref で保持
  const mylistsRef = useRef<MyList[]>([]);
  // あとで見る: 動画ID → サーバー側 itemId (削除用)
  const watchLaterItemIdsRef = useRef<Map<string, number>>(new Map());
  // 左ペイン「×」の確認ダイアログ
  const [deleteTarget, setDeleteTarget] = useState<MyList | null>(null);
  const [deletePlaylistTarget, setDeletePlaylistTarget] = useState<Playlist | null>(null);
  const [deleting, setDeleting] = useState(false);
  // 自分のマイリストID (書き込み=動画の削除・名前変更ができるリストの判定用)
  const [ownMylistIds, setOwnMylistIds] = useState<Set<string>>(new Set());

  // アカウントを続けて切り替えたとき、最後に投げた読み込みの結果だけを反映する
  const mylistsSeqRef = useRef(0);
  const playlistsSeqRef = useRef(0);
  /** 最後に投げたマイリスト一覧の読み込み (完了を待つため) */
  const mylistsLoadRef = useRef<Promise<void>>(Promise.resolve());

  const reloadMylists = (): void => {
    const seq = ++mylistsSeqRef.current;
    mylistsLoadRef.current = window.nndd
      .invoke<MyList[]>(IpcChannel.MYLIST_LIST)
      .then((list) => {
        if (seq !== mylistsSeqRef.current) return;
        mylistsRef.current = list;
        setMylists(list);
      })
      .catch((e: unknown) => {
        if (seq === mylistsSeqRef.current) showToast(`マイリストの一覧を読み込めませんでした: ${toUserFriendlyErrorMessage(e)}`);
      });
  };

  /** 自分のマイリストか (書き込み操作の可否) */
  const isOwnMylist = (ml: MyList): boolean => {
    if (ml.isDir || ml.type !== RssType.MY_LIST) return false;
    const id = ml.myListUrl.match(/(?:mylist\/|^)(\d+)/)?.[1];
    return !!id && ownMylistIds.has(id);
  };

  const reloadPlaylists = (): void => {
    const seq = ++playlistsSeqRef.current;
    window.nndd
      .invoke<Playlist[]>(IpcChannel.PLAYLIST_LIST)
      .then((list) => {
        if (seq === playlistsSeqRef.current) setPlaylists(list);
      })
      .catch((e: unknown) => {
        if (seq === playlistsSeqRef.current) showToast(`プレイリストの一覧を読み込めませんでした: ${toUserFriendlyErrorMessage(e)}`);
      });
  };

  // 全ページを取得した一覧は、DL済みの照合もその全件で取り直す
  useEffect(() => {
    if (allItems) void checkDownloaded(allItems.map((i) => i.videoId));
    // eslint-disable-next-line react-hooks/exhaustive-deps -- allItems が揃ったときだけ照合する
  }, [allItems]);

  // 並び順を取得順以外にしたら、残りのページも取得して全件を並べ替えられるようにする
  useEffect(() => {
    if (sortActive && selected?.kind === 'mylist' && !loading && allItems === null && loadAllError === null && totalItems > items.length) {
      void loadAllPages();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- 並び順・一覧が変わったときだけ判定する
  }, [sortActive, selected, loading, allItems, loadAllError, totalItems, items.length]);

  const handleSortChange = (next: MylistSort): void => {
    if (selected?.kind !== 'mylist' && selected?.kind !== 'folder') return;
    void setMylistSortMap({ ...mylistSortMap, [selected.mylist.myListUrl]: next });
  };

  // アカウントから取得
  const account = useMylistAccountImport({ mylists, reloadMylists });

  // グローバル設定変更を即時反映
  useEffect(() => { setDisplayMode(globalMode); }, [globalMode]);

  // アカウントを切り替えたら、前のアカウントの選択と「アカウントのマイリスト」の取得結果を捨てる
  const accountRef = useRef(activeAccountId);
  useEffect(() => {
    if (accountRef.current === activeAccountId) return;
    accountRef.current = activeAccountId;
    ++itemsSeqRef.current; // 読み込みの途中なら止める
    setLoading(false);
    setSelected(null);
    setSelectedIds(new Set());
    account.resetAccountFetch();
  }, [activeAccountId]);

  useEffect(() => {
    let cancelled = false;
    reloadMylists();
    reloadPlaylists();
    // 自分のマイリストの一覧 (ログアウト中は空)
    if (isLoggedIn) {
      window.nndd
        .invoke<string[]>(IpcChannel.MYLIST_OWN_IDS)
        .then((ids) => {
          if (!cancelled) setOwnMylistIds(new Set(ids));
        })
        .catch(() => {
          if (!cancelled) setOwnMylistIds(new Set());
        });
      // 別の PC で作った同期用マイリスト (登録キー付き) があれば、プレイリストとして取り込む
      window.nndd
        .invoke<Array<{ id: number; name: string }>>(IpcChannel.PLAYLIST_ADOPT_SERVER)
        .then((adopted) => {
          if (cancelled || adopted.length === 0) return;
          reloadPlaylists();
          showToast(`ニコニコのマイリストから ${adopted.length} 件をプレイリストとして取り込みました`);
        })
        .catch(() => undefined);
    } else {
      setOwnMylistIds(new Set());
    }
    return () => {
      cancelled = true;
    };
  }, [isLoggedIn, activeAccountId]);

  const importRevision = useAppStore((s) => s.importRevision);
  useEffect(() => {
    if (importRevision === 0) return;
    // インポートで ID が振り直されるため選択は解除する
    setSelected(null);
    setItems([]);
    setTotalItems(0);
    reloadMylists();
    reloadPlaylists();
  }, [importRevision]);

  // 右ペインの一覧取得 (fetchItems / fetchPlaylistItems / showSeries 共通) の連番。
  // リスト・ページを素早く切り替えたとき、最後に投げた取得の結果だけを反映する
  const itemsSeqRef = useRef(0);

  const fetchItems = async (ml: MyList, page = 1): Promise<void> => {
    const seq = ++itemsSeqRef.current;
    const cur = selectedRef.current;
    setLoading(true);
    setError(null);
    if (cur?.kind !== 'mylist' || cur.mylist.myListUrl !== ml.myListUrl) {
      // 読み込みが終わる前の操作 (検索・一括DLなど) が、前のリストの動画を対象にしないようにする
      setItems([]);
      setTotalItems(0);
    }
    setSelected({ kind: 'mylist', mylist: ml });
    if (page === 1) setDescription(undefined);
    setFolderLoad(null);
    setSelectedIds(new Set());
    setLastClickedId(null);
    setCurrentPage(page);
    resetSearch(page > 1);
    try {
      if (ml.type === RssType.SERIES) {
        const seriesId = ml.myListUrl.match(/series\/(\d+)/)?.[1] ?? ml.myListUrl;
        const result = await window.nndd.invoke<SeriesFetchResult>(IpcChannel.SERIES_FETCH_ALL, seriesId);
        if (seq !== itemsSeqRef.current) return;
        if (!result) { setItems([]); setTotalItems(0); return; }
        setDescription(result.description);
        const mapped = result.items.map((it) => ({ ...it, pubDate: new Date(it.pubDate) }));
        setItems(mapped.map(mylistItemToCard));
        setTotalItems(mapped.length);
        void checkDownloaded(mapped.map((i) => i.videoId));
      } else {
        const data = await window.nndd.invoke<{ items: MyListItem[]; total: number; description?: string }>(
          IpcChannel.MYLIST_FETCH_PAGE,
          { url: ml.myListUrl, type: ml.type, page, pageSize: pageSizeOf(ml.type) }
        );
        if (seq !== itemsSeqRef.current) return;
        // 動画が減って、開いていたページが無くなったら、最後のページを開く
        const lastPage = Math.max(1, Math.ceil(data.total / pageSizeOf(ml.type)));
        if (data.items.length === 0 && data.total > 0 && page > lastPage) {
          await fetchItems(ml, lastPage);
          return;
        }
        setDescription(data.description);
        const mapped = data.items.map((d) => ({ ...d, pubDate: new Date(d.pubDate) }));
        // 同期ONのマイリストは、削除に使う itemId (動画IDとは別) を控えておく。ページ送りでも引き継ぐ
        if (page === 1) mylistItemIdsRef.current = new Map();
        rememberItemIds(mapped);
        setItems(mapped.map(mylistItemToCard));
        setTotalItems(data.total);
        void checkDownloaded(mapped.map((i) => i.videoId));
      }
    } catch (e) {
      if (seq !== itemsSeqRef.current) return;
      setError(toUserFriendlyErrorMessage(e));
      setItems([]);
      setTotalItems(0);
    } finally {
      if (seq === itemsSeqRef.current) {
        setLoading(false);
        requestAnimationFrame(() => scrollRef.current?.scrollTo({ top: 0 }));
      }
    }
  };

  /** フォルダの中 (下の階層も含む) のマイリスト。左の一覧と同じ順 */
  const mylistsIn = (folderUrl: string): MyList[] =>
    mylistsRef.current
      .filter((m) => m.parentUrl === folderUrl)
      .flatMap((m) => (m.isDir ? mylistsIn(m.myListUrl) : [m]));

  const renewMylist = async (ml: MyList): Promise<MyListItem[]> => {
    const list = await window.nndd.invoke<MyListItem[]>(IpcChannel.MYLIST_RENEW, { url: ml.myListUrl, type: ml.type });
    return list.map((d) => ({ ...d, pubDate: new Date(d.pubDate) }));
  };

  /** フォルダを開く。中のマイリストを順に取得し、届いた分から並べる (同じ動画は1つにまとめる) */
  const fetchFolder = async (folder: MyList): Promise<void> => {
    const seq = ++itemsSeqRef.current;
    const lists = mylistsIn(folder.myListUrl);
    const failed: string[] = [];
    let lastError = '';
    const merged = new Map<string, VideoCardData>();
    setLoading(lists.length > 0);
    setError(null);
    setSelected({ kind: 'folder', mylist: folder });
    setDescription(undefined);
    setItems([]);
    setTotalItems(0);
    setSelectedIds(new Set());
    setLastClickedId(null);
    setCurrentPage(1);
    resetSearch();
    setFolderLoad({ done: 0, total: lists.length });
    for (const [i, ml] of lists.entries()) {
      try {
        const list = await renewMylist(ml);
        if (seq !== itemsSeqRef.current) return;
        for (const it of list) {
          if (!merged.has(it.videoId)) merged.set(it.videoId, mylistItemToCard(it));
        }
      } catch (e) {
        if (seq !== itemsSeqRef.current) return;
        failed.push(ml.myListName);
        lastError = toUserFriendlyErrorMessage(e);
      }
      setItems([...merged.values()]);
      setTotalItems(merged.size);
      setFolderLoad({ done: i + 1, total: lists.length });
      if (merged.size > 0 || i === lists.length - 1) setLoading(false);
      void checkDownloaded([...merged.keys()]);
    }
    if (failed.length > 0) setError(`${failed.length}件のマイリストを取得できませんでした (${failed.join('、')}): ${lastError}`);
  };

  /** 今開いているマイリスト・フォルダを取得し直す。マイリストは、見ているページのままにする */
  const refetchSelected = async (): Promise<void> => {
    const cur = selectedRef.current;
    if (cur?.kind === 'mylist') await fetchItems(cur.mylist, currentPageRef.current);
    else if (cur?.kind === 'folder') await fetchFolder(cur.mylist);
  };

  /** 右クリックメニューの「更新」。フォルダなら、中のすべてのマイリストを更新する */
  const handleRenewOne = async (ml: MyList): Promise<void> => {
    const cur = selectedRef.current;
    const isOpen = (cur?.kind === 'mylist' || cur?.kind === 'folder') && cur.mylist.myListUrl === ml.myListUrl;
    // 開いているフォルダは、取得し直すだけで中のマイリストも更新される
    if (isOpen && ml.isDir) {
      await fetchFolder(ml);
      return;
    }
    const lists = ml.isDir ? mylistsIn(ml.myListUrl) : [ml];
    if (lists.length === 0) {
      showToast('フォルダの中にマイリストがありません');
      return;
    }
    showToast(`「${ml.myListName}」を更新しています…`);
    let count = 0;
    let failed = 0;
    let lastError = '';
    for (const target of lists) {
      try {
        count += (await renewMylist(target)).length;
      } catch (e) {
        failed++;
        lastError = toUserFriendlyErrorMessage(e);
      }
    }
    if (failed === lists.length) showToast(`「${ml.myListName}」を更新できませんでした: ${lastError}`);
    else if (failed > 0) showToast(`「${ml.myListName}」を更新しました (${failed}件のマイリストは取得できませんでした: ${lastError})`);
    else showToast(`「${ml.myListName}」を更新しました (動画 ${count.toLocaleString()} 件)`);
    const now = selectedRef.current;
    if (now?.kind === 'mylist' && now.mylist.myListUrl === ml.myListUrl) await fetchItems(now.mylist, currentPageRef.current);
  };

  /**
   * プレイリストを開く。ニコニコと同期中なら、ローカルの中身を先に出してから裏で同期し、変わった分を反映する
   * (同期を待つと、通信が遅いときやオフラインのときに、いつまでも一覧が出ない)
   */
  const fetchPlaylistItems = async (pl: Playlist): Promise<void> => {
    const seq = ++itemsSeqRef.current;
    setLoading(true);
    setError(null);
    setSelected({ kind: 'playlist', playlist: pl });
    setDescription(undefined);
    setFolderLoad(null);
    setSelectedIds(new Set());
    setLastClickedId(null);
    resetSearch();
    try {
      await loadPlaylistItems(pl.id, seq);
    } catch (e) {
      if (seq !== itemsSeqRef.current) return;
      setError(toUserFriendlyErrorMessage(e));
      setItems([]);
      setTotalItems(0);
    } finally {
      if (seq === itemsSeqRef.current) setLoading(false);
    }
    if (pl.serverMylistId && isLoggedIn && seq === itemsSeqRef.current) await syncOpenPlaylist(pl);
  };

  /** プレイリストの中身を読み込んで表示する。seq の後に別のリストが選ばれていたら反映しない */
  const loadPlaylistItems = async (id: number, seq: number): Promise<void> => {
    const list = await window.nndd.invoke<PlaylistItem[]>(IpcChannel.PLAYLIST_GET_ITEMS, id);
    if (seq !== itemsSeqRef.current) return;
    setItems(list.map(playlistItemToCard));
    setTotalItems(list.length);
    void checkDownloaded(list.map((it) => it.videoId));
  };

  /** ニコニコと同期し、そのプレイリストを表示中なら、変わった中身を反映する */
  const syncOpenPlaylist = async (pl: Playlist): Promise<void> => {
    if (!(await syncPlaylist(pl))) return;
    const cur = selectedRef.current;
    if (cur?.kind === 'playlist' && cur.playlist.id === pl.id) {
      await loadPlaylistItems(pl.id, itemsSeqRef.current).catch(() => undefined);
    }
  };

  /** pendingSeriesId で指定されたシリーズを一時表示 (SERIES_FETCH_ALL → 直接setItems) */
  const showSeries = async (seriesId: string): Promise<void> => {
    const seq = ++itemsSeqRef.current;
    setLoading(true);
    setError(null);
    try {
      let failure = 'シリーズの情報を取得できませんでした';
      const result = await window.nndd
        .invoke<SeriesFetchResult>(IpcChannel.SERIES_FETCH_ALL, seriesId)
        .catch((e: unknown) => {
          failure = toUserFriendlyErrorMessage(e);
          return null;
        });
      // 取得中に別のリストを選んだ場合は、後から届いたシリーズで表示を奪わない
      if (seq !== itemsSeqRef.current) return;
      const url = seriesUrl(seriesId);
      const tempMl: MyList = {
        myListUrl: url,
        myListName: result?.name || `シリーズ (${seriesId})`,
        type: RssType.SERIES,
        isDir: false,
        unPlayVideoCount: 0,
        myListVideoIds: {},
      };
      setSelected({ kind: 'mylist', mylist: tempMl });
      setDescription(result?.description);
      setFolderLoad(null);
      setSelectedIds(new Set());
      setLastClickedId(null);
      // 前のリストの検索語・全件キャッシュが残ると、シリーズの一覧ではなく前のリストの絞り込み結果が表示されるため消す
      resetSearch();
      setTotalItems(result?.items.length ?? 0);
      setCurrentPage(1);
      if (!result) {
        setItems([]);
        setError(failure);
        return;
      }
      const seriesMapped = result.items.map((it) => ({
        ...it,
        pubDate: new Date(it.pubDate),
      }));
      setItems(seriesMapped.map(mylistItemToCard));
      void checkDownloaded(seriesMapped.map((i) => i.videoId));
    } finally {
      if (seq === itemsSeqRef.current) setLoading(false);
    }
  };

  // マイリスト追加フォーム (URLから種別を自動判定)
  const addForm = useMylistAddForm({
    fetchItems,
    reloadMylists,
    isLoggedIn,
    onCreated: (ml) => {
      // 作成したマイリストは自分のものなので、すぐ書き込み (動画の削除など) できるようにして開く
      const id = ml.myListUrl.match(/(?:mylist\/|^)(\d+)/)?.[1];
      if (id) setOwnMylistIds((prev) => new Set(prev).add(id));
      void fetchItems(ml);
      showToast(`「${ml.myListName}」をニコニコに作成しました`);
    }
  });

  // プレイヤーウィンドウからのナビゲーション
  usePendingMylistNavigation({
    // 開いた直後は、まだ一覧を読み込めていないことがある
    waitMylists: async () => {
      await mylistsLoadRef.current;
      return mylistsRef.current;
    },
    fetchItems,
    showSeries
  });

  const { bulkMenuOpen, setBulkMenuOpen, bulkMenuRef } = useMylistBulkMenu();

  // 左ペインの「×」: 確認ダイアログを開く (実行は下の2つ)
  const handleRemove = (ml: MyList): void => setDeleteTarget(ml);

  const afterMylistRemoved = (ml: MyList): void => {
    const cur = selectedRef.current;
    if ((cur?.kind === 'mylist' || cur?.kind === 'folder') && cur.mylist.myListUrl === ml.myListUrl) {
      ++itemsSeqRef.current; // 読み込みの途中なら止める
      setLoading(false);
      setSelected(null);
      setItems([]);
    }
    reloadMylists();
  };

  /** RE の登録だけ外す (ニコニコ上のマイリストは残る) */
  const handleRemoveLocal = async (ml: MyList): Promise<void> => {
    setDeleteTarget(null);
    try {
      await window.nndd.invoke(IpcChannel.MYLIST_REMOVE, ml.myListUrl);
    } catch (e) {
      showToast(`「${ml.myListName}」の登録を外せませんでした: ${toUserFriendlyErrorMessage(e)}`);
      return;
    }
    afterMylistRemoved(ml);
  };

  /** ニコニコ上のマイリストごと削除する (取り消せない) */
  const handleDeleteServer = async (ml: MyList): Promise<void> => {
    setDeleting(true);
    try {
      await window.nndd.invoke(IpcChannel.MYLIST_DELETE_SERVER, { url: ml.myListUrl });
      const id = ml.myListUrl.match(/(?:mylist\/|^)(\d+)/)?.[1];
      if (id) {
        setOwnMylistIds((prev) => {
          const next = new Set(prev);
          next.delete(id);
          return next;
        });
      }
      setDeleteTarget(null);
      afterMylistRemoved(ml);
      showToast(`「${ml.myListName}」をニコニコから削除しました`);
    } catch (e) {
      showToast(`ニコニコのマイリストを削除できませんでした: ${toUserFriendlyErrorMessage(e)}`);
    } finally {
      setDeleting(false);
    }
  };

  // 一括更新: 全マイリストを再取得して未再生数を更新する (DLキューには追加しない)
  const handleRenewAll = async (): Promise<void> => {
    setRenewingAll(true);
    setAutoDlResult(null);
    // 一括更新中に別のリスト・ページへ移動していたら、開始時に選択していたリストへ表示を戻さない
    const seqAtStart = itemsSeqRef.current;
    try {
      const results = await window.nndd.invoke<
        Record<string, { fetched: number; queued: number; error?: string }>
      >(IpcChannel.MYLIST_AUTO_DOWNLOAD_ALL);
      const total = Object.keys(results).length;
      const errors = Object.values(results).filter((r) => r.error).length;
      setAutoDlResult(
        errors > 0
          ? `${total - errors}件のマイリストを更新 (${errors}件で取得失敗)`
          : `${total}件のマイリストを更新しました`
      );
      if (seqAtStart === itemsSeqRef.current) await refetchSelected();
      reloadMylists();
    } catch (e) {
      setAutoDlResult(toUserFriendlyErrorMessage(e));
    } finally {
      setRenewingAll(false);
    }
  };

  const handleCreateFolder = async (): Promise<void> => {
    const name = createName.trim();
    if (!name) return;
    await window.nndd.invoke(IpcChannel.MYLIST_ADD, {
      myListUrl: `folder:${crypto.randomUUID()}`,
      myListName: name,
      type: RssType.MY_LIST,
      isDir: true,
      unPlayVideoCount: 0,
      myListVideoIds: {},
      parentUrl: null
    } satisfies MyList);
    setCreateName('');
    reloadMylists();
  };

  /** url を parentUrl (null でルート) のフォルダへ移動。自分自身や子孫フォルダへは移動しない */
  const handleMove = async (url: string, parentUrl: string | null): Promise<void> => {
    setDragUrl(null);
    if (url === parentUrl) return;
    const parentOf = new Map(mylists.map((m) => [m.myListUrl, m.parentUrl ?? null]));
    for (let cur = parentUrl; cur; cur = parentOf.get(cur) ?? null) {
      if (cur === url) return;
    }
    await window.nndd.invoke(IpcChannel.MYLIST_MOVE, { url, parentUrl });
    if (parentUrl) setExpandedFolders((prev) => new Set(prev).add(parentUrl));
    reloadMylists();
  };

  const toggleFolder = (url: string): void => {
    setExpandedFolders((prev) => {
      const next = new Set(prev);
      if (!next.delete(url)) next.add(url);
      return next;
    });
  };

  // プレイリストを開いているときは、リストの並び順で次の動画へ自動再生する
  // (検索結果の連続再生と同じ searchPlaylist で渡す。絞り込み中は絞り込んだ一覧が対象)
  const playlistQueue = (): { searchPlaylist: string[]; searchPlaylistTitles: Record<string, string> } | undefined =>
    selected?.kind === 'playlist'
      ? {
          searchPlaylist: filteredItems.map((it) => it.videoId),
          searchPlaylistTitles: Object.fromEntries(filteredItems.map((it) => [it.videoId, it.title]))
        }
      : undefined;
  const handlePlay = (videoId: string): void => {
    openVideo({ videoId, ...playlistQueue() });
  };
  const handlePlayAudioOnly = (videoId: string): void => {
    openVideo({
      videoId,
      audioOnly: true,
      ...playlistQueue()
    });
  };
  const handleDownload = (videoId: string, kind?: DownloadKind): void => {
    void enqueueDownload(videoId, downloadedIds.has(videoId), kind).then(showToast);
  };
  const handleNiconico = (videoId: string): void => {
    window.nndd.invoke(window.nndd.channels.SYS_OPEN_PATH, watchUrl(videoId));
  };

  /** 一時表示中のマイリストを DB に登録 */
  const handleAddCurrentMylist = async (): Promise<void> => {
    if (selected?.kind !== 'mylist') return;
    await window.nndd.invoke(IpcChannel.MYLIST_ADD, selected.mylist);
    reloadMylists();
  };

  // 変更を待つ間に別のリストを開いていたら、選択を元のリストに戻さない
  const patchSelectedMylist = (ml: MyList, patch: Partial<MyList>): void =>
    setSelected((cur) =>
      (cur?.kind === 'mylist' || cur?.kind === 'folder') && cur.mylist.myListUrl === ml.myListUrl
        ? { ...cur, mylist: { ...cur.mylist, ...patch } }
        : cur
    );
  const patchSelectedPlaylist = (pl: Playlist, patch: Partial<Playlist>): void =>
    setSelected((cur) =>
      cur?.kind === 'playlist' && cur.playlist.id === pl.id
        ? { kind: 'playlist', playlist: { ...cur.playlist, ...patch } }
        : cur
    );

  const handleRename = async (ml: MyList, newName: string): Promise<void> => {
    const trimmed = newName.trim();
    if (!trimmed || trimmed === ml.myListName) {
      setEditingUrl(null);
      return;
    }
    try {
      await window.nndd.invoke(IpcChannel.MYLIST_UPDATE_NAME, { url: ml.myListUrl, name: trimmed });
    } catch (e) {
      // 同期ONのマイリストはサーバー反映に失敗するとローカルも変わらない
      setEditingUrl(null);
      showToast(`名前を変更できませんでした: ${toUserFriendlyErrorMessage(e)}`);
      return;
    }
    setEditingUrl(null);
    reloadMylists();
    patchSelectedMylist(ml, { myListName: trimmed });
  };

  /** 登録内容の編集ダイアログの保存。失敗したら例外 (理由はダイアログに出す) */
  const handleSaveEdit = async (ml: MyList, next: { name: string; url: string }): Promise<void> => {
    if (next.url === ml.myListUrl) {
      if (next.name !== ml.myListName) {
        await window.nndd.invoke(IpcChannel.MYLIST_UPDATE_NAME, { url: ml.myListUrl, name: next.name });
        patchSelectedMylist(ml, { myListName: next.name });
      }
    } else {
      const source = await window.nndd.invoke<Pick<MyList, 'type'> & { url: string }>(IpcChannel.MYLIST_UPDATE_SOURCE, {
        url: ml.myListUrl,
        newUrl: next.url,
        name: next.name
      });
      const { [ml.myListUrl]: sort, ...rest } = mylistSortMap;
      if (sort) void setMylistSortMap({ ...rest, [source.url]: sort });
      const cur = selectedRef.current;
      if (cur?.kind === 'mylist' && cur.mylist.myListUrl === ml.myListUrl) {
        void fetchItems({ ...ml, myListUrl: source.url, myListName: next.name, type: source.type });
      }
    }
    setEditTarget(null);
    reloadMylists();
  };

  const handleIconChange = async (ml: MyList, icon: string | null): Promise<void> => {
    await window.nndd.invoke(IpcChannel.MYLIST_UPDATE_ICON, { url: ml.myListUrl, icon });
    setIconPickerUrl(null);
    reloadMylists();
    patchSelectedMylist(ml, { icon });
  };

  const handlePlaylistIconChange = async (pl: Playlist, icon: string | null): Promise<void> => {
    await window.nndd.invoke(IpcChannel.PLAYLIST_UPDATE_ICON, { id: pl.id, icon });
    setIconPickerPlaylistId(null);
    reloadPlaylists();
    patchSelectedPlaylist(pl, { icon });
  };

  // --- プレイリスト (完全ローカル) 操作 ---
  const handleCreatePlaylist = async (): Promise<void> => {
    const name = createName.trim();
    if (!name) return;
    const created = await window.nndd.invoke<Playlist>(IpcChannel.PLAYLIST_CREATE, name);
    setCreateName('');
    if (newPlaylistSync) {
      if (isLoggedIn) await enablePlaylistSync(created, false);
      else showToast('ログインしていないため、ニコニコには作成しませんでした');
    }
    reloadPlaylists();
  };

  const syncSummary = (r: PlaylistSyncResult): string => {
    const parts = [`取り込み ${r.pulled} 件 / 送信 ${r.pushed} 件`];
    if (r.deletedLocal + r.deletedServer > 0) parts.push(`削除 ${r.deletedLocal + r.deletedServer} 件`);
    if (r.limitReached) parts.push(`マイリストの登録上限のため ${r.failed} 件を反映できませんでした`);
    else if (r.failed > 0) parts.push(`反映失敗 ${r.failed} 件 (次回再試行)`);
    return parts.join(' / ');
  };

  /** 同期中のプレイリストをマージする。削除が大量なら確認してから削除を含めて再実行する。戻り値はプレイリストの中身が変わったか */
  const syncPlaylist = async (pl: Playlist, force = false): Promise<boolean> => {
    try {
      const r = await window.nndd.invoke<
        { ok: true; result: PlaylistSyncResult } | { ok: false; reason: string }
      >(IpcChannel.PLAYLIST_SERVER_SYNC, { id: pl.id, force });
      if (!r.ok) return false;
      if (r.result.aborted === 'massDelete') {
        const ok = window.confirm(
          `「${pl.name}」の同期で削除が多く見つかりました。\n` +
            `プレイリストから ${r.result.deletedLocal} 件、ニコニコのマイリストから ${r.result.deletedServer} 件を削除します。実行しますか?`
        );
        return ok ? await syncPlaylist(pl, true) : false;
      }
      const changed = r.result.pulled + r.result.pushed + r.result.deletedLocal + r.result.deletedServer + r.result.failed;
      if (changed > 0) showToast(`「${pl.name}」をニコニコと同期しました: ${syncSummary(r.result)}`);
      return r.result.pulled + r.result.deletedLocal > 0;
    } catch (e) {
      showToast(`ニコニコとの同期に失敗しました: ${toUserFriendlyErrorMessage(e)}`);
      return false;
    }
  };

  /** プレイリストのニコニコ同期を ON にする (同名の非公開マイリストを作成して初回マージ) */
  const enablePlaylistSync = async (pl: Playlist, confirmFirst: boolean): Promise<void> => {
    if (
      confirmFirst &&
      !window.confirm(
        `「${pl.name}」と同じ名前の非公開マイリストをニコニコに作成し、動画を同期します。よろしいですか?\n` +
          '(同期を解除しても、ニコニコ側のマイリストは消えません)'
      )
    ) {
      return;
    }
    try {
      const r = await window.nndd.invoke<
        { ok: true; result?: PlaylistSyncResult; error?: string } | { ok: false; reason: string }
      >(IpcChannel.PLAYLIST_SET_SYNC, { id: pl.id, enabled: true });
      if (!r.ok) {
        showToast(r.reason === 'notLoggedIn' ? 'ログインすると同期できます' : '同期を開始できませんでした');
        return;
      }
      if (r.error) showToast(`マイリストは作成しましたが、動画の同期に失敗しました: ${r.error}`);
      else if (r.result) showToast(`ニコニコと同期を開始しました: ${syncSummary(r.result)}`);
      reloadPlaylists();
    } catch (e) {
      showToast(`ニコニコ側のマイリストを作成できませんでした: ${toUserFriendlyErrorMessage(e)}`);
    }
  };

  const disablePlaylistSync = async (pl: Playlist): Promise<void> => {
    try {
      await window.nndd.invoke(IpcChannel.PLAYLIST_SET_SYNC, { id: pl.id, enabled: false });
    } catch (e) {
      showFailure('ニコニコとの同期を解除できませんでした', e);
      return;
    }
    reloadPlaylists();
    showToast('ニコニコとの同期を解除しました (ニコニコ側のマイリストはそのまま残ります)');
  };

  // 左ペインの「×」: 確認ダイアログを開く (実行は下の2つ)
  const handleRemovePlaylist = (pl: Playlist): void => setDeletePlaylistTarget(pl);

  const afterPlaylistRemoved = (pl: Playlist): void => {
    const cur = selectedRef.current;
    if (cur?.kind === 'playlist' && cur.playlist.id === pl.id) {
      setSelected(null);
      setItems([]);
    }
    reloadPlaylists();
  };

  /** プレイリストだけ削除する (同期先のニコニコのマイリストは残る) */
  const handleRemovePlaylistLocal = async (pl: Playlist): Promise<void> => {
    setDeletePlaylistTarget(null);
    try {
      await window.nndd.invoke(IpcChannel.PLAYLIST_REMOVE, pl.id);
    } catch (e) {
      showToast(`「${pl.name}」を削除できませんでした: ${toUserFriendlyErrorMessage(e)}`);
      return;
    }
    afterPlaylistRemoved(pl);
  };

  /** 同期先のニコニコのマイリストごと削除する (取り消せない) */
  const handleRemovePlaylistWithServer = async (pl: Playlist): Promise<void> => {
    setDeleting(true);
    try {
      await window.nndd.invoke(IpcChannel.PLAYLIST_REMOVE_WITH_SERVER, { id: pl.id });
      setDeletePlaylistTarget(null);
      afterPlaylistRemoved(pl);
      showToast(`「${pl.name}」をニコニコのマイリストごと削除しました`);
    } catch (e) {
      showToast(`ニコニコのマイリストを削除できませんでした: ${toUserFriendlyErrorMessage(e)}`);
    } finally {
      setDeleting(false);
    }
  };

  const handleRenamePlaylist = async (pl: Playlist, name: string): Promise<void> => {
    const trimmed = name.trim();
    if (!trimmed || trimmed === pl.name) {
      setEditingPlaylistId(null);
      return;
    }
    try {
      await window.nndd.invoke(IpcChannel.PLAYLIST_RENAME, { id: pl.id, name: trimmed });
    } catch (e) {
      // 同期中のプレイリストはサーバー反映に失敗するとローカルも変わらない
      setEditingPlaylistId(null);
      showToast(`名前を変更できませんでした: ${toUserFriendlyErrorMessage(e)}`);
      return;
    }
    setEditingPlaylistId(null);
    reloadPlaylists();
    patchSelectedPlaylist(pl, { name: trimmed });
  };

  const handleRemoveVideoFromPlaylist = async (videoId: string): Promise<void> => {
    if (selected?.kind !== 'playlist') return;
    const seq = itemsSeqRef.current;
    try {
      await window.nndd.invoke(IpcChannel.PLAYLIST_REMOVE_VIDEO, { playlistId: selected.playlist.id, videoId });
    } catch (e) {
      showToast(`プレイリストから外せませんでした: ${toUserFriendlyErrorMessage(e)}`);
      return;
    }
    if (seq !== itemsSeqRef.current) return;
    setItems((prev) => prev.filter((it) => it.videoId !== videoId));
  };

  // あとで見る (サーバー側。常にサーバーを正とし、ローカルには保存しない)
  const fetchWatchLaterItems = async (): Promise<void> => {
    const seq = ++itemsSeqRef.current;
    setLoading(true);
    setError(null);
    setSelected({ kind: 'watchLater' });
    setDescription(undefined);
    setFolderLoad(null);
    setSelectedIds(new Set());
    setLastClickedId(null);
    resetSearch();
    try {
      const data = await window.nndd.invoke<{ items: MyListItem[]; total: number }>(
        IpcChannel.WATCH_LATER_FETCH
      );
      if (seq !== itemsSeqRef.current) return;
      const mapped = data.items.map((d) => ({ ...d, pubDate: new Date(d.pubDate) }));
      // 削除には動画IDではなく itemId が要るので、取得結果から対応表を作っておく
      watchLaterItemIdsRef.current = new Map(
        mapped.flatMap((d) => (d.itemId !== undefined ? [[d.videoId, d.itemId] as const] : []))
      );
      setItems(mapped.map(mylistItemToCard));
      setTotalItems(data.total);
      void checkDownloaded(mapped.map((i) => i.videoId));
    } catch (e) {
      if (seq !== itemsSeqRef.current) return;
      setError(toUserFriendlyErrorMessage(e));
      setItems([]);
      setTotalItems(0);
    } finally {
      if (seq === itemsSeqRef.current) setLoading(false);
    }
  };

  // 自分のマイリストから動画を削除 (ニコニコ側のマイリストから消える)
  const handleRemoveFromOwnMylist = async (videoId: string): Promise<void> => {
    if (selected?.kind !== 'mylist' || !isOwnMylist(selected.mylist)) return;
    const ml = selected.mylist;
    const itemId = mylistItemIdsRef.current.get(videoId);
    if (itemId === undefined) {
      showToast('マイリストから削除できませんでした。一覧を開き直してからお試しください');
      return;
    }
    const seq = itemsSeqRef.current;
    try {
      await window.nndd.invoke(IpcChannel.MYLIST_SERVER_REMOVE_ITEM, {
        url: ml.myListUrl,
        itemIds: [itemId],
        videoIds: [videoId]
      });
      // 待っている間に別の一覧・ページへ移っていたら、移った先の表示を変えない
      if (seq !== itemsSeqRef.current) return;
      mylistItemIdsRef.current.delete(videoId);
      setItems((prev) => prev.filter((it) => it.videoId !== videoId));
      setAllItems((prev) => prev && prev.filter((it) => it.videoId !== videoId));
      setTotalItems((n) => Math.max(0, n - 1));
      // このページの動画をすべて消したら、残っているページを開く (一覧が空だと、ページを移るボタンも出ない)
      // 続けて消したときに、先に消した動画を数えないよう、今の一覧で判断する
      if (totalItemsRef.current > 1 && itemsRef.current.every((it) => it.videoId === videoId)) void fetchItems(ml, currentPage);
    } catch (e) {
      showToast(`マイリストから削除できませんでした: ${toUserFriendlyErrorMessage(e)}`);
    }
  };

  const handleRemoveFromWatchLater = async (videoId: string): Promise<void> => {
    if (selected?.kind !== 'watchLater') return;
    const itemId = watchLaterItemIdsRef.current.get(videoId);
    if (itemId === undefined) {
      showToast('あとで見るから削除できませんでした。一覧を開き直してからお試しください');
      return;
    }
    const seq = itemsSeqRef.current;
    try {
      await window.nndd.invoke(IpcChannel.WATCH_LATER_REMOVE, { itemIds: [itemId] });
      if (seq !== itemsSeqRef.current) return;
      watchLaterItemIdsRef.current.delete(videoId);
      setItems((prev) => prev.filter((it) => it.videoId !== videoId));
      setTotalItems((n) => Math.max(0, n - 1));
    } catch (e) {
      showToast(`あとで見るから削除できませんでした: ${toUserFriendlyErrorMessage(e)}`);
    }
  };

  /** 選択中のプレイリストの並び順を変えて保存する。next には (絞り込みで隠れている動画も含めた) 全件を渡すこと */
  const saveOrder = (next: VideoCardData[]): void => {
    if (selected?.kind !== 'playlist') return;
    setItems(next);
    const playlistId = selected.playlist.id;
    window.nndd
      .invoke(IpcChannel.PLAYLIST_REORDER, {
        playlistId,
        videoIds: next.map((it) => it.videoId)
      })
      .catch((e: unknown) => {
        showFailure('並び順を保存できませんでした', e);
        // 表示中のままなら、保存されている並びに戻す
        const cur = selectedRef.current;
        if (cur?.kind === 'playlist' && cur.playlist.id === playlistId) {
          loadPlaylistItems(playlistId, itemsSeqRef.current).catch(() => undefined);
        }
      });
  };

  /** 表示中の一覧 (絞り込み後) の from 番目を、to 番目の位置へ移す。隠れている動画どうしの順番は変えない */
  const moveItemTo = (from: number, to: number): void => {
    const moving = filteredItems[from];
    const target = filteredItems[to];
    if (!moving || !target || from === to) return;
    const fromIndex = items.findIndex((it) => it.videoId === moving.videoId);
    const toIndex = items.findIndex((it) => it.videoId === target.videoId);
    if (fromIndex < 0 || toIndex < 0) return;
    saveOrder(moveInList(items, fromIndex, toIndex));
  };
  const moveItem = (index: number, dir: -1 | 1): void => moveItemTo(index, index + dir);

  /** ドラッグ中の動画の位置 (表示中の一覧での番号) */
  const [draggingIndex, setDraggingIndex] = useState<number | null>(null);

  const handleShufflePlaylist = (): void => {
    if (!window.confirm('プレイリストの並び順をばらばらにして保存します。元の並び順には戻せません。よろしいですか?')) return;
    saveOrder(shuffleList(items));
  };

  const handleClearPlaylist = async (): Promise<void> => {
    if (selected?.kind !== 'playlist') return;
    const pl = selected.playlist;
    const message =
      `「${pl.name}」から ${items.length} 件の動画をすべて外します。元に戻せません。よろしいですか?` +
      (pl.serverMylistId ? '\n\nニコニコと同期しているため、ニコニコのマイリストからも外れます。' : '');
    if (!window.confirm(message)) return;
    try {
      await window.nndd.invoke(IpcChannel.PLAYLIST_CLEAR, pl.id);
    } catch (e) {
      showFailure('動画を外せませんでした', e);
    }
    const cur = selectedRef.current;
    if (cur?.kind !== 'playlist' || cur.playlist.id !== pl.id) return;
    setSelectedIds(new Set());
    await loadPlaylistItems(pl.id, itemsSeqRef.current).catch(() => undefined);
  };

  const handleExportM3u = async (pl: Playlist): Promise<void> => {
    try {
      const saved = await window.nndd.invoke<string | null>(IpcChannel.PLAYLIST_EXPORT_M3U, pl.id);
      if (saved) showToast(`「${pl.name}」を書き出しました: ${saved}`);
    } catch (e) {
      showFailure('m3u に書き出せませんでした', e);
    }
  };

  const handleImportM3u = async (): Promise<void> => {
    try {
      const r = await window.nndd.invoke<PlaylistM3uImportResult | null>(IpcChannel.PLAYLIST_IMPORT_M3U);
      if (!r) return;
      const notes = [
        r.duplicated > 0 ? `重複 ${r.duplicated} 件はまとめました` : '',
        r.noId > 0 ? `動画IDが分からない ${r.noId} 件は取り込めませんでした` : ''
      ].filter(Boolean);
      showToast(`「${r.name}」に ${r.added} 件を取り込みました${notes.length > 0 ? ` (${notes.join('、')})` : ''}`);
      reloadPlaylists();
    } catch (e) {
      showFailure('m3u を取り込めませんでした', e);
    }
  };

  // 選択クリック処理 (shift/ctrl)
  const handleItemClick = (videoId: string, e: React.MouseEvent): void => {
    const ids = filteredItems.map((it) => it.videoId);
    if (e.shiftKey && lastClickedId && ids.includes(lastClickedId)) {
      const from = ids.indexOf(lastClickedId);
      const to = ids.indexOf(videoId);
      const start = Math.min(from, to);
      const end = Math.max(from, to);
      setSelectedIds(new Set(ids.slice(start, end + 1)));
    } else if (e.ctrlKey || e.metaKey) {
      setSelectedIds((prev) => {
        const next = new Set(prev);
        if (next.has(videoId)) next.delete(videoId);
        else next.add(videoId);
        return next;
      });
    } else {
      setSelectedIds(new Set([videoId]));
    }
    setLastClickedId(videoId);
  };

  // 選択なしの一括DLが全ページ分を対象にするか (絞り込み中は、絞り込んだ一覧だけが対象)
  const bulkAll = selected?.kind === 'mylist' && !searchText.trim() && totalItems > items.length;

  /** 選択なしで一括DLした際、複数ページにまたがるマイリストなら全ページ分を対象にする */
  const handleBulkDownload = async (subDir?: string): Promise<void> => {
    if (bulkDling) return;
    setBulkDling(true);
    // 全件取得中に別のリスト・ページへ移動したら、古い実行は toast・読込中表示・allItems を触らない
    const seqAtStart = itemsSeqRef.current;
    try {
      let candidates: VideoCardData[];
      let dlSet = downloadedIds;
      if (selectedIds.size > 0) {
        candidates = filteredItems.filter((it) => selectedIds.has(it.videoId));
      } else if (bulkAll && allItems !== null) {
        candidates = sortMylistItems(allItems, currentSort);
      } else if (bulkAll && selected?.kind === 'mylist') {
        setLoadingAll(true);
        setLoadedCount(0);
        cancelLoadAllRef.current = false;
        let failure = '';
        const all = await fetchAllMylistPages(selected.mylist).catch((e: unknown) => {
          failure = toUserFriendlyErrorMessage(e);
          return null;
        });
        if (seqAtStart !== itemsSeqRef.current) return;
        setLoadingAll(false);
        if (!all) {
          showToast(`マイリストの動画をすべて取得できませんでした${failure ? `: ${failure}` : ''}`);
          return;
        }
        candidates = sortMylistItems(all, currentSort);
        const checked = await checkDownloaded(all.map((i) => i.videoId));
        if (seqAtStart !== itemsSeqRef.current) return;
        if (!checked) {
          showToast('DL済みかどうかを確認できなかったため、中止しました。もう一度お試しください');
          return;
        }
        // 照合できてから入れる (先に入れると、やり直したときに照合を飛ばしてしまう)
        setAllItems(all);
        dlSet = checked;
      } else {
        candidates = filteredItems;
      }
      if (candidates.length === 0) return;
      const r = await enqueueNotDownloaded(candidates.map((it) => it.videoId), dlSet, subDir);
      showToast(r.message, r.durationMs);
    } finally {
      setBulkDling(false);
    }
  };

  const registeredIds = new Set(mylists.map((m) => m.myListUrl));
  const mylistChildren = new Map<string | null, MyList[]>();
  for (const m of mylists) {
    const key = m.parentUrl && registeredIds.has(m.parentUrl) ? m.parentUrl : null;
    const arr = mylistChildren.get(key);
    if (arr) arr.push(m);
    else mylistChildren.set(key, [m]);
  }

  /** 未再生の件数。フォルダは中のマイリストの合計 */
  const unplayedOf = (ml: MyList): number =>
    ml.isDir
      ? (mylistChildren.get(ml.myListUrl) ?? []).reduce((sum, child) => sum + unplayedOf(child), 0)
      : (mylistUnplayed[ml.myListUrl] ?? 0);

  const renderMylistRows = (parentUrl: string | null, depth: number): JSX.Element[] =>
    (mylistChildren.get(parentUrl) ?? []).flatMap((ml) => {
      const expanded = expandedFolders.has(ml.myListUrl);
      const row = (
        <ListSidebarRow
          key={ml.myListUrl}
          icon={ml.icon ?? (ml.isDir ? '📁' : typeLabel(ml.type))}
          name={ml.myListName}
          title={ml.isDir ? ml.myListName : ml.myListUrl}
          iconResetLabel={ml.isDir ? '既定に戻す' : '種別デフォルトに戻す'}
          depth={depth}
          unplayed={unplayedOf(ml)}
          folder={ml.isDir ? { expanded, onToggle: () => toggleFolder(ml.myListUrl) } : undefined}
          drag={{
            onDragStart: () => setDragUrl(ml.myListUrl),
            onDragEnd: () => setDragUrl(null),
            onDrop: ml.isDir && dragUrl ? () => handleMove(dragUrl, ml.myListUrl) : undefined
          }}
          isSelected={(selected?.kind === 'mylist' || selected?.kind === 'folder') && selected.mylist.myListUrl === ml.myListUrl}
          isEditing={editingUrl === ml.myListUrl}
          editingName={editingName}
          iconPickerOpen={iconPickerUrl === ml.myListUrl}
          onSelect={() => {
            if (!ml.isDir) {
              void fetchItems(ml);
              return;
            }
            setExpandedFolders((prev) => new Set(prev).add(ml.myListUrl));
            void fetchFolder(ml);
          }}
          onStartEdit={() => {
            setEditingUrl(ml.myListUrl);
            setEditingName(ml.myListName);
          }}
          onEditingNameChange={setEditingName}
          onCommitRename={() => handleRename(ml, editingName)}
          onCancelEdit={() => setEditingUrl(null)}
          onToggleIconPicker={() => setIconPickerUrl(iconPickerUrl === ml.myListUrl ? null : ml.myListUrl)}
          onCloseIconPicker={() => setIconPickerUrl(null)}
          onIconChange={(icon) => handleIconChange(ml, icon)}
          onRemove={() => handleRemove(ml)}
          onContextMenu={(e) => setMylistCtx({ x: e.clientX, y: e.clientY, ml })}
        />
      );
      return ml.isDir && expanded ? [row, ...renderMylistRows(ml.myListUrl, depth + 1)] : [row];
    });
  const bulkLabel = selectedIds.size > 0
    ? `一括DL (${selectedIds.size}件選択)`
    : bulkAll
      ? `一括DL (全${totalItems}件)`
      : `一括DL (${filteredItems.length}件)`;
  const isPlaylistSelected = selected?.kind === 'playlist';
  const folderLoading = !!folderLoad && folderLoad.done < folderLoad.total;
  const folderStatus =
    folderLoad &&
    (folderLoading
      ? `マイリストを読み込み中… (${folderLoad.done}/${folderLoad.total})`
      : `${folderLoad.total}件のマイリストの動画をまとめて表示`);

  return (
    <div className="h-full flex">
      <aside className="w-72 border-r border-nndd-border bg-nndd-panel flex flex-col overflow-hidden">
        <MyListAddForm
          kind={addKind}
          onKindChange={setAddKind}
          createName={createName}
          onCreateNameChange={setCreateName}
          createSync={newPlaylistSync}
          onCreateSyncChange={setNewPlaylistSync}
          isLoggedIn={isLoggedIn}
          onImportM3u={() => void handleImportM3u()}
          createPending={addForm.createPending}
          createPublic={addForm.createPublic}
          onCreatePublicChange={addForm.setCreatePublic}
          creating={addForm.creating}
          onConfirmCreate={() => void addForm.handleConfirmCreate()}
          onCancelCreate={addForm.handleCancelCreate}
          onCreate={() => void (addKind === 'playlist' ? handleCreatePlaylist() : handleCreateFolder())}
          newUrl={addForm.newUrl}
          onNewUrlChange={addForm.setNewUrl}
          newName={addForm.newName}
          onNewNameChange={addForm.setNewName}
          newType={addForm.newType}
          urlError={addForm.urlError}
          previewLoading={addForm.previewLoading}
          urlHistory={addForm.urlHistory}
          onUrlPreview={addForm.handleUrlPreview}
          onAdd={addForm.handleAdd}
          renewingAll={renewingAll}
          onRenewAll={handleRenewAll}
          accountFetching={account.accountFetching}
          onFetchAccount={account.handleFetchAccount}
          autoDlResult={autoDlResult}
          accountError={account.accountError}
        />

        {/* アカウントマイリスト取得結果 */}
        {account.accountMylists !== null && (
          <AccountMylistPanel
            accountMylists={account.accountMylists}
            registeredIds={account.registeredAccountUrls}
            importingIds={account.importingIds}
            onImportAll={account.handleImportAll}
            onClose={() => account.setAccountMylists(null)}
            onImportOne={account.handleImportOne}
          />
        )}

        <div className="flex-1 overflow-auto">
          <div className="px-2 py-1 text-xs font-bold text-nndd-subtext bg-nndd-bg sticky top-0">
            マイリスト
          </div>
          {isLoggedIn && (
            <div
              onClick={() => void fetchWatchLaterItems()}
              className={[
                'flex items-center gap-1 px-2 py-1 text-xs border-b border-nndd-border cursor-pointer',
                selected?.kind === 'watchLater' ? 'bg-nndd-bg' : 'hover:bg-nndd-border'
              ].join(' ')}
              title="ニコニコのあとで見る (常にサーバーと同期)"
            >
              <span className="text-nndd-subtext shrink-0">🕒</span>
              <span className="flex-1 truncate">{WATCH_LATER_NAME}</span>
            </div>
          )}
          {mylists.length === 0 && (
            <div className="p-3 text-xs text-nndd-subtext">登録されているマイリストはありません。</div>
          )}
          <div
            onDragOver={dragUrl ? (e) => e.preventDefault() : undefined}
            onDrop={dragUrl ? (e) => { e.preventDefault(); handleMove(dragUrl, null); } : undefined}
          >
            {renderMylistRows(null, 0)}
          </div>

          <div className="px-2 py-1 text-xs font-bold text-nndd-subtext bg-nndd-bg sticky top-0 border-t border-nndd-border mt-1">
            プレイリスト
          </div>
          {playlists.length === 0 && (
            <div className="p-3 text-xs text-nndd-subtext">プレイリストがありません。</div>
          )}
          {playlists.map((pl) => (
            <ListSidebarRow
              key={pl.id}
              icon={pl.icon ?? '📑'}
              name={pl.name}
              title={pl.name}
              iconResetLabel="既定に戻す"
              isSelected={selected?.kind === 'playlist' && selected.playlist.id === pl.id}
              isEditing={editingPlaylistId === pl.id}
              editingName={editingPlaylistName}
              iconPickerOpen={iconPickerPlaylistId === pl.id}
              onSelect={() => fetchPlaylistItems(pl)}
              onStartEdit={() => {
                setEditingPlaylistId(pl.id);
                setEditingPlaylistName(pl.name);
              }}
              onEditingNameChange={setEditingPlaylistName}
              onCommitRename={() => handleRenamePlaylist(pl, editingPlaylistName)}
              onCancelEdit={() => setEditingPlaylistId(null)}
              onToggleIconPicker={() => setIconPickerPlaylistId(iconPickerPlaylistId === pl.id ? null : pl.id)}
              onCloseIconPicker={() => setIconPickerPlaylistId(null)}
              onIconChange={(icon) => handlePlaylistIconChange(pl, icon)}
              onRemove={() => handleRemovePlaylist(pl)}
              onContextMenu={(e) => setPlaylistCtx({ x: e.clientX, y: e.clientY, pl })}
              syncBadge={pl.serverMylistId ? 'ニコニコと同期中' : undefined}
            />
          ))}
        </div>
      </aside>

      <main className="flex-1 flex flex-col overflow-hidden">
        {!selected && (
          <div className="p-3 text-nndd-subtext text-sm">左からマイリストまたはプレイリストを選択してください。</div>
        )}
        {selected && (
          <>
            {/* ヘッダー */}
            <MyListHeader
              selected={selected}
              description={description}
              folderStatus={folderStatus ?? undefined}
              selectedCount={selectedIds.size}
              onClearSelection={() => setSelectedIds(new Set())}
              showAddCurrent={selected.kind === 'mylist' && !mylists.some((m) => m.myListUrl === selected.mylist.myListUrl)}
              onAddCurrent={handleAddCurrentMylist}
              bulkMenuRef={bulkMenuRef}
              bulkMenuOpen={bulkMenuOpen}
              setBulkMenuOpen={setBulkMenuOpen}
              bulkDling={bulkDling}
              bulkDisabled={items.length === 0 || loading || folderLoading}
              bulkLabel={bulkLabel}
              onBulkDownload={handleBulkDownload}
              displayMode={displayMode}
              onDisplayModeChange={setDisplayMode}
              showToast={showToast}
            />

            {error && <ErrorNotice kind="video" className="text-sm p-2">エラー: {error}</ErrorNotice>}

            {items.length > 0 && (
              <MyListFilterBar
                loading={loading}
                filteredItems={filteredItems}
                selectedIds={selectedIds}
                searchText={searchText}
                onSearchTextChange={handleSearchTextChange}
                onSearchConfirm={handleSearchConfirm}
                loadingAll={loadingAll}
                loadedCount={loadedCount}
                loadAllError={loadAllError}
                onRetryLoadAll={() => void loadAllPages()}
                totalItems={totalItems}
                sort={sortable ? currentSort : undefined}
                onSortChange={sortable ? handleSortChange : undefined}
              >
                {isPlaylistSelected && (
                  <PlaylistOrderButtons
                    canReorder={!loading && !searchText.trim() && items.length > 1}
                    canClear={!loading}
                    onShuffle={handleShufflePlaylist}
                    onReverse={() => saveOrder([...items].reverse())}
                    onClear={() => void handleClearPlaylist()}
                  />
                )}
              </MyListFilterBar>
            )}

            {/* ページネーションバー (固定、マイリストのみ)。並べ替え中は全件を1つの一覧に出すが、全件が揃うまではページ単位で見られるようにする。シリーズは最初から全件を出すので要らない */}
            {selected.kind === 'mylist' && selected.mylist.type !== RssType.SERIES && (items.length > 0 || loading) && totalItems > pageSizeOf(selected.mylist.type) && !(sortActive && allItems) && (
              <MyListPagination
                totalItems={totalItems}
                pageSize={pageSizeOf(selected.mylist.type)}
                currentPage={currentPage}
                loading={loading}
                onPageChange={(page) => selected.kind === 'mylist' && void fetchItems(selected.mylist, page)}
              />
            )}

            <div ref={scrollRef} className="flex-1 overflow-auto p-3">
              {loading ? (
                <div className="text-nndd-subtext text-sm">読み込み中…</div>
              ) : filteredItems.length === 0 ? (
                <div className="text-nndd-subtext text-sm">
                  {searchText.trim()
                    ? '該当する動画がありません。'
                    : isPlaylistSelected
                      ? '動画がありません。動画の右クリックメニューから「プレイリストに追加」してください。'
                      : selected.kind === 'watchLater'
                        ? 'あとで見るに動画がありません。動画の右クリックメニューから「あとで見るに追加」できます。'
                        : selected.kind === 'folder' && folderLoad?.total === 0
                          ? 'フォルダの中にマイリストがありません。左の一覧で、マイリストをこのフォルダへドラッグすると入れられます。'
                          : '動画なし'}
                </div>
              ) : (
                <VirtualizedItemList
                  items={filteredItems}
                  layout={displayMode}
                  scrollElementRef={scrollRef}
                  getKey={(it) => it.videoId}
                  renderItem={(it) => (
                    <MyListItemCell
                      item={it}
                      index={filteredItems.indexOf(it)}
                      itemCount={filteredItems.length}
                      displayMode={displayMode}
                      isSelected={selectedIds.has(it.videoId)}
                      isPlaylist={isPlaylistSelected}
                      isDownloaded={downloadedIds.has(it.videoId)}
                      isWatched={watchedIds.has(it.videoId)}
                      onItemClick={handleItemClick}
                      onMove={moveItem}
                      drag={isPlaylistSelected ? {
                        draggingIndex,
                        onStart: setDraggingIndex,
                        onDrop: (to) => {
                          if (draggingIndex !== null) moveItemTo(draggingIndex, to);
                          setDraggingIndex(null);
                        },
                        onEnd: () => setDraggingIndex(null)
                      } : undefined}
                      onPlay={handlePlay}
                      onDownload={handleDownload}
                      onNiconico={handleNiconico}
                      onPlayAudioOnly={handlePlayAudioOnly}
                      onRemove={
                        isPlaylistSelected
                          ? handleRemoveVideoFromPlaylist
                          : selected.kind === 'watchLater'
                            ? handleRemoveFromWatchLater
                            : selected.kind === 'mylist' && isOwnMylist(selected.mylist)
                              ? handleRemoveFromOwnMylist
                              : undefined
                      }
                    />
                  )}
                />
              )}
            </div>
            <ListFooter />
          </>
        )}
      </main>
      {deleteTarget && (
        <MylistDeleteDialog
          mylist={deleteTarget}
          isOwn={isOwnMylist(deleteTarget)}
          busy={deleting}
          onCancel={() => setDeleteTarget(null)}
          onRemoveLocal={() => void handleRemoveLocal(deleteTarget)}
          onDeleteServer={() => void handleDeleteServer(deleteTarget)}
        />
      )}
      {deletePlaylistTarget && (
        <PlaylistDeleteDialog
          playlist={deletePlaylistTarget}
          busy={deleting}
          onCancel={() => setDeletePlaylistTarget(null)}
          onRemoveLocal={() => void handleRemovePlaylistLocal(deletePlaylistTarget)}
          onDeleteServer={() => void handleRemovePlaylistWithServer(deletePlaylistTarget)}
        />
      )}
      {editTarget && (
        <MylistEditDialog
          mylist={editTarget}
          isOwn={isOwnMylist(editTarget)}
          onCancel={() => setEditTarget(null)}
          onSave={(next) => handleSaveEdit(editTarget, next)}
        />
      )}
      {mylistCtx && (
        <ContextMenuPopup x={mylistCtx.x} y={mylistCtx.y} onClose={() => setMylistCtx(null)}>
          <MenuItem
            onClick={() => {
              setMylistCtx(null);
              void handleRenewOne(mylistCtx.ml);
            }}
          >
            🔄 更新
          </MenuItem>
          <MenuItem
            onClick={() => {
              setEditingUrl(mylistCtx.ml.myListUrl);
              setEditingName(mylistCtx.ml.myListName);
              setMylistCtx(null);
            }}
          >
            ✏ 名前を変更
          </MenuItem>
          {!mylistCtx.ml.isDir && (
            <MenuItem
              onClick={() => {
                setEditTarget(mylistCtx.ml);
                setMylistCtx(null);
              }}
            >
              🔧 登録内容を編集…
            </MenuItem>
          )}
        </ContextMenuPopup>
      )}
      {playlistCtx && (
        <ContextMenuPopup x={playlistCtx.x} y={playlistCtx.y} onClose={() => setPlaylistCtx(null)}>
          <MenuItem
            onClick={() => {
              setEditingPlaylistId(playlistCtx.pl.id);
              setEditingPlaylistName(playlistCtx.pl.name);
              setPlaylistCtx(null);
            }}
          >
            ✏ 名前を変更
          </MenuItem>
          <MenuItem
            onClick={() => {
              const pl = playlistCtx.pl;
              setPlaylistCtx(null);
              void handleExportM3u(pl);
            }}
          >
            💾 m3u に書き出す…
          </MenuItem>
          {playlistCtx.pl.serverMylistId ? (
            <>
              <MenuItem
                onClick={() => {
                  const pl = playlistCtx.pl;
                  setPlaylistCtx(null);
                  void syncOpenPlaylist(pl);
                }}
              >
                🔄 今すぐ同期
              </MenuItem>
              <MenuItem
                onClick={() => {
                  const pl = playlistCtx.pl;
                  setPlaylistCtx(null);
                  void disablePlaylistSync(pl);
                }}
              >
                ⛔ ニコニコとの同期を解除
              </MenuItem>
            </>
          ) : (
            isLoggedIn && (
              <MenuItem
                onClick={() => {
                  const pl = playlistCtx.pl;
                  setPlaylistCtx(null);
                  void enablePlaylistSync(pl, true);
                }}
              >
                🔄 ニコニコと同期する
              </MenuItem>
            )
          )}
        </ContextMenuPopup>
      )}
    </div>
  );
}
