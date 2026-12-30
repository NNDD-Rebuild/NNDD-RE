import { create } from 'zustand';
import { THUMB_SCALE } from '@shared/config/nnddConfig';
import type { AccountsState, MaintenanceState } from '@shared/types';
import type { SubTab } from '../components/settings/SettingsView';

/**
 * メインウィンドウの主要状態。
 * 元: NNDD.mxml の TabNavigator のアクティブタブ管理など。
 */
export type MainTab =
  | 'ranking'
  | 'search'
  | 'follow'
  | 'live'
  | 'mylist'
  | 'download'
  | 'library'
  | 'history'
  | 'stats'
  | 'settings';

export const MAIN_TABS: { id: MainTab; label: string }[] = [
  { id: 'ranking', label: 'ランキング' },
  { id: 'search', label: '検索' },
  { id: 'follow', label: 'フォロー中' },
  { id: 'live', label: '生放送' },
  { id: 'mylist', label: 'マイリスト' },
  { id: 'download', label: 'DLリスト' },
  { id: 'library', label: 'ライブラリ' },
  { id: 'history', label: '履歴' },
  { id: 'stats', label: '統計' },
  { id: 'settings', label: '設定' }
];

interface AppState {
  activeTab: MainTab;
  setActiveTab: (tab: MainTab) => void;

  isLoggedIn: boolean;
  setLoggedIn: (v: boolean) => void;

  /** 登録済みアカウントとアクティブID (main の AccountManager が正) */
  accounts: AccountsState;
  setAccounts: (s: AccountsState) => void;

  /** プレイヤーからマイリストタブを開く際のID。MyListViewが処理後 null にクリア */
  pendingMylistId: string | null;
  setPendingMylistId: (id: string | null) => void;

  /** 本家インポート完了ごとに加算。マイリスト/プレイリスト一覧の再読み込み契機 */
  importRevision: number;
  bumpImportRevision: () => void;

  /** マイリストの未再生の件数 (myListUrl → 件数)。0 件・未取得のものは含まない */
  mylistUnplayed: Record<string, number>;
  setMylistUnplayed: (counts: Record<string, number>) => void;

  /** 検索からシリーズを開く際のID。MyListViewが処理後 null にクリア */
  pendingSeriesId: string | null;
  setPendingSeriesId: (id: string | null) => void;

  /** プレイヤーからタグ検索を開く際のタグ文字列。SearchViewが処理後 null にクリア */
  pendingSearchTag: string | null;
  setPendingSearchTag: (tag: string | null) => void;

  /** 生放送プレイヤーのタグから生放送タブで検索するキーワード */
  pendingLiveSearch: string | null;
  setPendingLiveSearch: (keyword: string | null) => void;

  /** プレイヤーから投稿者の動画一覧を開く際のユーザー情報。FollowViewが処理後 null にクリア */
  pendingFollowUser: { id: string; nickname: string; iconUrl: string } | null;
  setPendingFollowUser: (user: { id: string; nickname: string; iconUrl: string } | null) => void;

  /** ランキング・検索からチャンネル動画一覧を開く際のチャンネルID (ch数字)。MyListViewが処理後 null にクリア */
  pendingChannelId: string | null;
  setPendingChannelId: (id: string | null) => void;

  /** 他画面から設定の特定サブタブを開く際に使用。SettingsViewが処理後 null にクリア */
  pendingSettingsTab: SubTab | null;
  setPendingSettingsTab: (tab: SubTab | null) => void;

  /**
   * ランキング・検索・マイリスト・フォロー共通の表示モード。
   * 設定変更で即時反映するためにZustandで管理。
   */
  contentViewMode: 'grid' | 'list';
  setContentViewMode: (mode: 'grid' | 'list') => void;

  /** 動画一覧とライブラリの表示サイズの倍率 (設定 ui.thumbScale) */
  thumbScale: number;
  setThumbScale: (scale: number) => void;
  /** 動画カードと履歴をダブルクリックしたときの動作 (設定 ui.doubleClickAction) */
  doubleClickAction: 'play' | 'download';
  setDoubleClickAction: (action: 'play' | 'download') => void;

  /**
   * ライブラリの表示モード。
   * 設定変更で即時反映するためにZustandで管理。
   */
  libraryViewMode: 'table' | 'grid';
  setLibraryViewMode: (mode: 'table' | 'grid') => void;

  toastMessage: string | null;
  showToast: (msg: string, durationMs?: number) => void;

  /** ニコニコのメンテナンス状態 (動画系 / 生放送系は別判定) */
  maintenance: MaintenanceState;
  setMaintenance: (state: MaintenanceState) => void;
}

let toastTimer: ReturnType<typeof setTimeout> | undefined;

export const useAppStore = create<AppState>((set) => ({
  activeTab: 'ranking',
  setActiveTab: (tab) => set({ activeTab: tab }),
  isLoggedIn: false,
  setLoggedIn: (v) => set({ isLoggedIn: v }),

  accounts: { accounts: [], activeId: null },
  setAccounts: (s) => set({ accounts: s }),
  pendingMylistId: null,
  setPendingMylistId: (id) => set({ pendingMylistId: id }),
  importRevision: 0,
  bumpImportRevision: () => set((s) => ({ importRevision: s.importRevision + 1 })),
  mylistUnplayed: {},
  setMylistUnplayed: (counts) => set({ mylistUnplayed: counts }),
  pendingSeriesId: null,
  setPendingSeriesId: (id) => set({ pendingSeriesId: id }),
  pendingSearchTag: null,
  setPendingSearchTag: (tag) => set({ pendingSearchTag: tag }),
  pendingLiveSearch: null,
  setPendingLiveSearch: (keyword) => set({ pendingLiveSearch: keyword }),
  pendingFollowUser: null,
  setPendingFollowUser: (user) => set({ pendingFollowUser: user }),
  pendingChannelId: null,
  setPendingChannelId: (id) => set({ pendingChannelId: id }),
  pendingSettingsTab: null,
  setPendingSettingsTab: (tab) => set({ pendingSettingsTab: tab }),
  contentViewMode: 'grid',
  setContentViewMode: (mode) => set({ contentViewMode: mode }),
  thumbScale: 1,
  setThumbScale: (scale) => set({ thumbScale: Math.min(THUMB_SCALE.max, Math.max(THUMB_SCALE.min, scale)) }),
  doubleClickAction: 'play',
  setDoubleClickAction: (action) => set({ doubleClickAction: action }),
  libraryViewMode: 'table',
  setLibraryViewMode: (mode) => set({ libraryViewMode: mode }),
  toastMessage: null,
  // 長い文ほど、読み終えられるように長く出す
  showToast: (msg, durationMs = Math.min(10_000, Math.max(2500, msg.length * 100))) => {
    // 前のメッセージのタイマーで、新しいメッセージを早く消さない
    clearTimeout(toastTimer);
    set({ toastMessage: msg });
    toastTimer = setTimeout(() => set({ toastMessage: null }), durationMs);
  },
  maintenance: { video: false, live: false },
  setMaintenance: (state) => set({ maintenance: state }),
}));
