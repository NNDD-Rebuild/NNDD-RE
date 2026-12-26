import { useEffect, useState } from 'react';
import { MAIN_TABS, useAppStore, type MainTab } from './store/useAppStore';
import { IpcChannel, type TelemetryState } from '@shared/types';
import { RankingView } from './components/ranking/RankingView';
import { SearchView } from './components/search/SearchView';
import { FollowView } from './components/follow/FollowView';
import { LiveView } from './components/live/LiveView';
import { MyListView } from './components/mylist/MyListView';
import { DownloadView } from './components/download/DownloadView';
import { LibraryView } from './components/library/LibraryView';
import { HistoryView } from './components/history/HistoryView';
import { StatsView } from './components/stats/StatsView';
import { SettingsView } from './components/settings/SettingsView';
import { LoginArea } from './components/common/LoginArea';
import { StatusBar } from './components/common/StatusBar';
import { MaintenanceBanner } from './components/common/MaintenanceBanner';
import { OpenVideoDialog } from './components/common/OpenVideoDialog';
import { HonkeMigrationPromptDialog } from './components/import/HonkeMigrationPromptDialog';
import { TelemetryConsentDialog } from './components/telemetry/TelemetryConsentDialog';
import { trackRenderer } from './util/telemetry';

/** 設定 > 起動時のタブ (ui.initialTab) の値 → タブID */
const INITIAL_TAB_IDS: MainTab[] = ['ranking', 'search', 'mylist', 'download', 'library', 'history', 'settings'];

export default function App(): JSX.Element {
  const activeTab = useAppStore((s) => s.activeTab);
  const setActiveTab = useAppStore((s) => s.setActiveTab);
  const toastMessage = useAppStore((s) => s.toastMessage);
  const setPendingMylistId = useAppStore((s) => s.setPendingMylistId);
  const setPendingSeriesId = useAppStore((s) => s.setPendingSeriesId);
  const setPendingSearchTag = useAppStore((s) => s.setPendingSearchTag);
  const setPendingFollowUser = useAppStore((s) => s.setPendingFollowUser);
  const setContentViewMode = useAppStore((s) => s.setContentViewMode);
  const setLibraryViewMode = useAppStore((s) => s.setLibraryViewMode);

  // 起動時に設定値をZustandストアに読み込む (設定変更の即時反映用)
  useEffect(() => {
    window.nndd.invoke<'grid' | 'list'>(window.nndd.channels.CONFIG_GET, 'ui.contentViewMode')
      .then((v) => { if (v === 'grid' || v === 'list') setContentViewMode(v); })
      .catch(() => {});
    window.nndd.invoke<'table' | 'grid'>(window.nndd.channels.CONFIG_GET, 'ui.libraryViewMode')
      .then((v) => { if (v === 'table' || v === 'grid') setLibraryViewMode(v); })
      .catch(() => {});
    window.nndd.invoke<'dark' | 'light'>(window.nndd.channels.CONFIG_GET, 'ui.theme')
      .then((v) => { if (v === 'light') document.documentElement.classList.add('light'); })
      .catch(() => {});
  }, [setContentViewMode, setLibraryViewMode]);

  // 匿名の利用統計: 未回答 (または送信項目が増えた) ときだけ同意ダイアログを出す
  const [consentDialog, setConsentDialog] = useState(false);
  useEffect(() => {
    window.nndd
      .invoke<TelemetryState>(window.nndd.channels.TELEMETRY_GET_STATE)
      .then((s) => setConsentDialog(s.needsConsent))
      .catch(() => {});
  }, []);

  // 初回起動で本家NNDDのデータが見つかったら、移行するかを尋ねる (統計同意ダイアログの後に出す)
  const [honkePromptNeeded, setHonkePromptNeeded] = useState(false);
  useEffect(() => {
    window.nndd
      .invoke<string | undefined>(window.nndd.channels.CONFIG_GET, 'honkeImportPrompt')
      .then(async (v) => {
        if (v !== 'unasked') return;
        const found = await window.nndd.invoke<unknown[]>(window.nndd.channels.HONKE_DETECT);
        if (found && found.length > 0) setHonkePromptNeeded(true);
      })
      .catch(() => {});
  }, []);

  // 「動画を開く」ダイアログ (Ctrl/Cmd+O)
  const [openVideoDialog, setOpenVideoDialog] = useState(false);
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent): void => {
      if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'o') {
        e.preventDefault();
        setOpenVideoDialog(true);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  // 一度アクティブになったタブはアンマウントせず display:none で保持
  const [mountedTabs, setMountedTabs] = useState<Set<MainTab>>(new Set());
  // 起動時のタブ設定 (ui.initialTab) を読み込むまでタブを描画しない
  const [initialTabReady, setInitialTabReady] = useState(false);
  useEffect(() => {
    const before = useAppStore.getState().activeTab;
    window.nndd.invoke<number>(window.nndd.channels.CONFIG_GET, 'ui.initialTab')
      .then((v) => {
        const tab = typeof v === 'number' ? INITIAL_TAB_IDS[v] : undefined;
        // 読み込む間に、プレイヤーからのタグ検索などで画面が切り替わっていたら戻さない
        if (tab && useAppStore.getState().activeTab === before) setActiveTab(tab);
      })
      .catch(() => {})
      .finally(() => setInitialTabReady(true));
  }, [setActiveTab]);
  useEffect(() => {
    if (!initialTabReady) return;
    setMountedTabs((prev) => (prev.has(activeTab) ? prev : new Set([...prev, activeTab])));
  }, [activeTab, initialTabReady]);

  // トレイメニューからのタブ切替
  useEffect(() => {
    const off = window.electron.ipcRenderer.on(
      'nndd:tray:openTab',
      (_e, tab: MainTab) => setActiveTab(tab)
    );
    return off;
  }, [setActiveTab]);

  // プレイヤーからのマイリストナビゲーション
  useEffect(() => {
    const off = window.electron.ipcRenderer.on(
      IpcChannel.NAV_MYLIST,
      (_e, mylistId: string) => {
        setActiveTab('mylist');
        setPendingMylistId(mylistId);
      }
    );
    return off;
  }, [setActiveTab, setPendingMylistId]);

  // プレイヤーからのシリーズナビゲーション
  useEffect(() => {
    const off = window.electron.ipcRenderer.on(
      IpcChannel.NAV_SERIES,
      (_e, seriesId: string) => {
        setActiveTab('mylist');
        setPendingSeriesId(seriesId);
      }
    );
    return off;
  }, [setActiveTab, setPendingSeriesId]);

  // プレイヤーからのタグ検索ナビゲーション
  useEffect(() => {
    const off = window.electron.ipcRenderer.on(
      IpcChannel.NAV_SEARCH_TAG,
      (_e, tag: string) => {
        setActiveTab('search');
        setPendingSearchTag(tag);
      }
    );
    return off;
  }, [setActiveTab, setPendingSearchTag]);

  // 生放送プレイヤーからのタグ検索 (生放送タブで番組検索)
  useEffect(() => {
    const off = window.electron.ipcRenderer.on(
      IpcChannel.NAV_LIVE_SEARCH,
      (_e, keyword: string) => {
        setActiveTab('live');
        useAppStore.getState().setPendingLiveSearch(keyword);
      }
    );
    return off;
  }, [setActiveTab]);

  // プレイヤーからのフォローユーザーナビゲーション
  useEffect(() => {
    const off = window.electron.ipcRenderer.on(
      IpcChannel.NAV_FOLLOW_USER,
      (_e, payload: { userId: string; nickname: string; iconUrl: string }) => {
        setActiveTab('follow');
        setPendingFollowUser({
          id: payload.userId,
          nickname: payload.nickname,
          iconUrl: payload.iconUrl
        });
      }
    );
    return off;
  }, [setActiveTab, setPendingFollowUser]);

  function tabContent(id: MainTab): JSX.Element {
    switch (id) {
      case 'ranking': return <RankingView />;
      case 'search': return <SearchView />;
      case 'follow': return <FollowView />;
      case 'live': return <LiveView />;
      case 'mylist': return <MyListView />;
      case 'download': return <DownloadView />;
      case 'library': return <LibraryView />;
      case 'history': return <HistoryView />;
      case 'stats': return <StatsView />;
      case 'settings': return <SettingsView />;
    }
  }

  return (
    <div className="flex flex-col h-screen bg-nndd-bg text-nndd-text">
      <div className="flex items-center border-b border-nndd-border bg-nndd-panel">
        {MAIN_TABS.map((tab) => (
          <button
            key={tab.id}
            onClick={() => {
              trackRenderer({ name: 'tab_view', props: { tab: tab.id, changed: tab.id !== activeTab } });
              setActiveTab(tab.id);
            }}
            className={[
              'px-4 py-2 text-sm border-r border-nndd-border transition-colors',
              activeTab === tab.id
                ? 'bg-nndd-bg text-nndd-text border-b-2 border-b-nndd-accent -mb-px'
                : 'text-nndd-subtext hover:bg-nndd-border hover:text-nndd-text'
            ].join(' ')}
          >
            {tab.label}
          </button>
        ))}
        <LoginArea />
      </div>
      <MaintenanceBanner />
      <div className="flex-1 overflow-hidden relative">
        {MAIN_TABS.map((tab) => (
          <div
            key={tab.id}
            className={[
              'absolute inset-0',
              activeTab === tab.id ? 'block' : 'hidden'
            ].join(' ')}
          >
            {mountedTabs.has(tab.id) && tabContent(tab.id)}
          </div>
        ))}
      </div>
      <StatusBar />
      {openVideoDialog && <OpenVideoDialog onClose={() => setOpenVideoDialog(false)} />}
      {consentDialog && <TelemetryConsentDialog onDone={() => setConsentDialog(false)} />}
      {!consentDialog && honkePromptNeeded && (
        <HonkeMigrationPromptDialog onDone={() => setHonkePromptNeeded(false)} />
      )}
      {toastMessage && (
        <div className="fixed bottom-10 right-4 z-50 px-4 py-2 bg-nndd-accent text-white text-sm rounded shadow-lg pointer-events-none">
          {toastMessage}
        </div>
      )}
    </div>
  );
}
