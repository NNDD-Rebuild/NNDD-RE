import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal, flushSync } from 'react-dom';
import type { NNDDREComment, WatchPageInfo, DomandStreamCandidate, NicowariContent } from '@shared/types';
import { IpcChannel, type AccountsState, type WatchAccessRestriction } from '@shared/types';
import { buildLocalUrl, isLocalMediaUrl } from '@shared/constants';
import { VideoPlayer, type PlaybackState, type VideoPlayerHandle } from './components/player/VideoPlayer';
import { ContextMenuPopup as CommentNgMenu } from './components/player/CommentList';
import { OpenVideoDialog } from './components/common/OpenVideoDialog';
import type { VideoCardData } from './components/common/VideoCard';
import { PlayerContextMenu } from './components/player/PlayerContextMenu';
import { describeQuality, VideoController } from './components/player/VideoController';
import { VideoInfoView } from './components/player/VideoInfoView';
import { HistoryBlockedDialog } from './components/player/HistoryBlockedDialog';
import { NicowariBanner } from './components/player/NicowariBanner';
import { JumpConfirmDialog } from './components/player/JumpConfirmDialog';
import { JumpCountdown } from './components/player/JumpCountdown';
import { ensureCommandResolved } from './util/commentCommands';
import { CommentPostBar } from './components/player/CommentPostBar';
import { holdCommentResize } from './components/player/CommentOverlay';
import { useWheelControl } from './hooks/player/useWheelControl';
import type { PlaybackSource } from './components/player/videoInfo/ConnectionInfoContent';
import type { PlayQueueControls } from './components/player/videoInfo/PlaylistTabContent';
import { overlayRoot } from './util/overlayRoot';
import { commentKey, type CommentSelectRequest } from './util/commentKey';
import { useKeyboardShortcuts } from './hooks/useKeyboardShortcuts';
import { useConfig } from './hooks/useConfig';
import { toUserFriendlyErrorMessage } from '@shared/utils/errorMessage';
import { extractVideoIdFromPath, isVideoId, VIDEO_ID_SUFFIX_PATTERN } from '@shared/utils/videoId';
import { describeAccessRestriction } from '@shared/utils/watchAccess';
import { isSavedLiveId } from '@shared/utils/liveId';
import {
  isPreloadUsable,
  pickDefaultQualityId,
  readLocalComments,
  type InitParams,
  type PlayInfo,
  type PreloadEntry,
  type StreamUrlResult
} from './hooks/player/playerUtils';
import { usePlaylist } from './hooks/player/usePlaylist';
import { useSidebarResize } from './hooks/player/useSidebarResize';
import { useApplyTheme } from './hooks/useApplyTheme';
import { useNgList } from './hooks/player/useNgList';
import { useCommentRenderSettings } from './hooks/player/useCommentRenderSettings';
import { useNiconicoEmbed } from './hooks/player/useNiconicoEmbed';
import { useHistoryBlockedPrompt } from './hooks/player/useHistoryBlockedPrompt';
import { useWatchHistory } from './hooks/player/useWatchHistory';
import { useDiscordPresence } from './hooks/player/useDiscordPresence';
import { useJumpCommand, useNicowari } from './hooks/player/useOwnerCommentCommands';
import { usePlaybackTicker } from './hooks/player/usePlaybackTicker';
import { useCommentWindow } from './hooks/player/useCommentWindow';
import { useFullscreenControls } from './hooks/player/useFullscreenControls';
import { trackRenderer } from './util/telemetry';
import { openVideo, showFailure } from '@renderer/util/openPlayer';
import { useAppStore } from './store/useAppStore';

interface StreamProgress {
  videoId: string;
  progress: number;
  phase: 'preparing' | 'downloading' | 'ready' | 'failed';
  localPath?: string;
  speed?: string;
  eta?: string;
  message?: string;
}

/** 連続再生中に再生できない動画を自動スキップする上限 */
const MAX_CONSECUTIVE_SKIPS = 10;

/** ストリームの復旧: URL の取り直しに失敗したときに、次を試すまでの待ち時間 */
const STREAM_RECOVERY_DELAYS_MS = [0, 3_000, 10_000, 30_000];
/** ストリームの復旧: 前回の復旧からこれだけ再生できていれば、回数を数え直す */
const STREAM_RECOVERY_RESET_MS = 60_000;

const HISTORY_BLOCKED_MESSAGE =
  '視聴履歴非表示中はこの動画を再生できません（年齢制限・会員限定・限定公開などの可能性があります）。';

const streamErrorMessage = (detail: string): string =>
  `動画の読み込みを続けられませんでした。通信の状態を確認して、開き直してください。\n原因: ${detail}`;

/** 配信の容量の目安 (バイト)。ストリーミングでは全体の容量が分からないため、ビットレートと長さから計算する */
const estimateStreamBytes = (w: WatchPageInfo | null, q: DomandStreamCandidate | undefined): number | undefined => {
  // 音声は、使えるもののうち最も良いものが選ばれる (WatchSession と同じ)
  const audio = w?.domandAudios.filter((a) => a.isAvailable).sort((a, b) => b.qualityLevel - a.qualityLevel)[0];
  return w && q?.bitRate && audio?.bitRate ? ((q.bitRate + audio.bitRate) * w.duration) / 8 : undefined;
};

/** 履歴非表示のためゲスト扱いで取得し、視聴権限が足りなかったときのエラー。履歴を残して取り直せば再生できる可能性がある */
class GuestRestrictedError extends Error {}

/** 視聴制限の原因が履歴非表示 (ゲスト扱いでの取得) にあり、ログイン扱いで取り直せば再生できる可能性があるか */
async function mayPlayWithHistory(restriction: WatchAccessRestriction | null): Promise<boolean> {
  try {
    if (!(await window.nndd.invoke<boolean>(IpcChannel.CONFIG_GET, 'hideWatchHistory'))) return false;
    const { accounts, activeId } = await window.nndd.invoke<AccountsState>(IpcChannel.ACCOUNT_LIST);
    const active = accounts.find((a) => a.id === activeId);
    if (!active) return false;
    // チャンネル会員・購入済みかは取り直すまで分からないため、プレミアム限定だけ会員種別で絞る
    return restriction !== 'premium_only' || active.isPremium;
  } catch {
    return false;
  }
}

/**
 * 動画プレイヤーウィンドウのルートコンポーネント。
 *
 * メインプロセスから IPC `nndd:player:init` で起動情報 (videoId or localPath) を受け取り、
 * ストリーミング or ローカル再生を行う。
 * 責務ごとの処理は hooks/player/ 配下のフックに分けている。
 *
 * 元: VideoPlayer.mxml の全体レイアウト相当。
 */
export default function PlayerApp(): JSX.Element {
  const [src, setSrc] = useState('');
  const [isHls, setIsHls] = useState(false);
  /** 公式プレイヤーの埋め込みで再生中の動画ID (埋め込みでなければ null) */
  const [niconicoVideoId, setNiconicoVideoId] = useState<string | null>(null);
  const niconicoMode = niconicoVideoId !== null;
  const [watch, setWatch] = useState<WatchPageInfo | null>(null);
  const watchRef = useRef<WatchPageInfo | null>(null);
  const [comments, setComments] = useState<NNDDREComment[]>([]);
  /** 動画を読み込み直すたびに増える番号。動画ごとの表示 (過去コメント等) を空に戻す合図に使う */
  const [videoSeq, setVideoSeq] = useState(0);
  /** ローカル再生中の動画に付いているユーザーニコ割SWF */
  const [nicowariFiles, setNicowariFiles] = useState<string[] | null>(null);
  /** 表示中のユーザーニコ割 */
  const [activeNicowari, setActiveNicowari] = useState<NicowariContent | null>(null);
  /** ファイルが無くて表示できなかったニコ割のID */
  const [missingNicowari, setMissingNicowari] = useState<string | null>(null);
  /** ニコ割の「停止」指定で本編を一時停止したか (終了時に再開するため) */
  const pausedByNicowariRef = useRef(false);
  const [pastComments, setPastComments] = useState<NNDDREComment[]>([]);
  const [showPastComments, setShowPastComments] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [showCommentsConfig] = useConfig('player.showComments', { initialOnly: true });
  const [showComments, setShowComments] = useState(true);
  // 設定は開いたときの初期値。操作バーでの切り替えは保存しない
  useEffect(() => { setShowComments(showCommentsConfig); }, [showCommentsConfig]);
  const [video, setVideo] = useState<HTMLVideoElement | null>(null);
  /** イベントリスナー内でstaleにならないようvideo stateをrefでも持つ */
  const videoElementRef = useRef<HTMLVideoElement | null>(null);
  // 描画のたびに新しい関数を渡すと、そのたびに ref が外れて付け直される
  const setVideoWithRef = useCallback((el: HTMLVideoElement | null): void => {
    videoElementRef.current = el;
    setVideo(el);
  }, []);
  const videoPlayerRef = useRef<VideoPlayerHandle>(null);
  const [pipActive, setPipActive] = useState(false);
  const [isLocal, setIsLocal] = useState(false);
  const isLocalRef = useRef(false);
  const [localCommentXmlPath, setLocalCommentXmlPath] = useState<string | undefined>(undefined);
  const [localIchibaHtmlPath, setLocalIchibaHtmlPath] = useState<string | undefined>(undefined);
  // 進捗イベントの受信は未接続 (現状は常に null)
  const [streamProgress] = useState<StreamProgress | null>(null);
  const [audioOnly, setAudioOnly] = useState(false);
  const audioOnlyRef = useRef(false);
  // スキップ・連続再生で次の動画に引き継ぐ音声のみ指定。.m4a の自動判定分は含めない
  const inheritAudioOnlyRef = useRef(false);
  const [availableQualities, setAvailableQualities] = useState<DomandStreamCandidate[]>([]);
  const [selectedQualityId, setSelectedQualityId] = useState<string | null>(null);
  const selectedQualityIdRef = useRef<string | null>(null);
  selectedQualityIdRef.current = selectedQualityId;
  /** 実際に再生している画質 (選択した画質に切り替えられなかったとき、選択欄を戻すため) */
  const playingQualityIdRef = useRef<string | null>(null);
  /** 再生を続けたまま知らせる短いメッセージ */
  const [playerNotice, setNotice] = useState<string | null>(null);
  const toastMessage = useAppStore((s) => s.toastMessage);
  const notice = toastMessage ?? playerNotice;
  useEffect(() => {
    if (!notice) return;
    const id = window.setTimeout(() => setNotice(null), 6000);
    return () => window.clearTimeout(id);
  }, [notice]);
  const consecutiveSkipRef = useRef(0);
  const preloadRef = useRef<PreloadEntry | null>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  const webviewWrapperRef = useRef<HTMLDivElement>(null);
  /** レジューム位置クリア (終了間際判定) を1回だけ発行するためのフラグ */
  const resumeFinishedRef = useRef(false);
  /** src切替後に再生位置を復元するためのRef (nndd-stream→nndd-re-local自動切替時、および画質変更時に使用) */
  const pendingSeekRef = useRef(0);
  /** 同じ動画のまま src を差し替えるときに引き継ぐ、再生速度と一時停止 */
  const keepPlaybackRef = useRef<PlaybackState | null>(null);
  /**
   * 動画を開くたびに増える番号。読み込みの途中で別の動画が開かれたら、
   * 遅れて届いた前の動画の結果で上書きしないよう、待ったあとに番号が変わっていないか確かめる
   */
  const initSeqRef = useRef(0);
  const srcRef = useRef('');
  /** src を作り直すたびに増える番号。同じ URL でも読み込み直させる */
  const [srcSeq, setSrcSeq] = useState(0);
  /**
   * src に設定した動画の ID。playInfoRef は次の動画を開いた時点で変わるが、URL が取れるまでは
   * 前の動画が再生され続けるため、再生位置の保存ではこちらを使う
   */
  const srcOwnerRef = useRef<{ src: string; videoId: string } | null>(null);
  /** 視聴履歴を残す形 (forceAllowHistory) で取得した動画か。URL の取り直しでも同じ形で取得する */
  const forceAllowHistoryRef = useRef(false);
  /** ストリームの復旧を試した回数 */
  const streamRecoveryRef = useRef({ seq: 0, count: 0, atMs: 0, running: false });
  const playInfoRef = useRef<PlayInfo | null>(null);
  /** 最後に開いたときの起動パラメータ (再読み込みに使う) */
  const lastInitRef = useRef<InitParams | null>(null);

  const currentVideoId = watch?.videoId ?? playInfoRef.current?.videoId;

  useEffect(() => { srcRef.current = src; }, [src]);
  useEffect(() => { isLocalRef.current = isLocal; }, [isLocal]);
  watchRef.current = watch;

  /** ブラウザ版は別ウィンドウを開けないため、window設定でも常にタブ表示にフォールバックする */
  const isWebPlayer = (globalThis as { __NNDD_WEB__?: boolean }).__NNDD_WEB__ === true;

  const [repeat, setRepeat] = useConfig('player.repeat', { initialOnly: true });
  const repeatRef = useRef(repeat);
  repeatRef.current = repeat;
  const [repeatAllConfig, setRepeatAll] = useConfig('player.repeatAll');
  // ブラウザ版には「プレイリスト」タブが無く、OFF にできない
  const repeatAll = repeatAllConfig && !isWebPlayer;
  const [relatedSort, setRelatedSort] = useConfig('player.relatedSort');
  // 1 本だけのリピートと全体リピートは、後から ON にした方だけを有効にする
  const toggleRepeat = (): void => {
    void setRepeat(!repeat);
    if (!repeat && repeatAll) void setRepeatAll(false);
  };
  // メインウィンドウのプレイリスト画面で ON にされたときも、1 本だけのリピートを外す
  useEffect(() => {
    if (repeatAll && repeatRef.current) void setRepeat(false);
  }, [repeatAll, setRepeat]);

  const {
    autoNextSeries,
    autoNextRelated,
    autoNextFolder,
    folderVideos,
    searchPlaylist,
    searchTitles,
    setSearchTitles,
    currentLocalPathRef,
    canSkipNext,
    canSkipPrev,
    updateSearchPlaylist,
    getSearchPlaylist,
    getFolderVideos,
    indexOfCurrent,
    updateFolderVideos,
    isRepeatingSingle,
    isAutoPlayActive,
    isPlaylistPlaying,
    resetPlayedRelated,
    getNextVideoId,
    advanceToNextVideo,
    skipToNext,
    skipToPrev,
    onAutoNextFolderChange,
    enableAutoNextFolder,
    disableAutoNextFolder,
    restoreAutoNextFolder,
    onAutoNextSeriesChange,
    onSeriesPageLoaded,
    onAutoNextRelatedChange,
    onRelatedLoaded
  } = usePlaylist({
    watchVideoId: watch?.videoId,
    isLocalRef,
    watchRef,
    playInfoRef,
    audioOnlyRef: inheritAudioOnlyRef,
    initSeqRef,
    repeatAll,
    relatedSort
  });

  useApplyTheme();

  const { sidebarWidth, isSidebarDragging, onSidebarDividerMouseDown } = useSidebarResize();

  const [defaultQuality] = useConfig('player.defaultQuality');
  const [controlsAlwaysVisible] = useConfig('player.controlsAlwaysVisible');
  const [showPostBar, setShowPostBar] = useConfig('player.showCommentPostBar', { initialOnly: true });
  /** ライブラリ以外 (ランキング等) から開いた DL 済み動画で、投稿に使うオンライン側の動画情報 */
  const [localPostWatch, setLocalPostWatch] = useState<WatchPageInfo | null>(null);
  /** DL 済み動画を開いているときの、ニコニコ側の今の動画情報 (保存時の情報と見比べるため) */
  const [onlineWatch, setOnlineWatch] = useState<WatchPageInfo | null>(null);
  /** DL 済み動画を開いているときの、ログイン中の自分のユーザーID */
  const [localViewerId, setLocalViewerId] = useState<string | undefined>(undefined);
  /** 取り直した URL でもすぐ止まるとき、続けて取り直す上限 */
  const [streamRetryCount] = useConfig('player.streamRetryCount');
  const streamRetryCountRef = useRef(streamRetryCount);
  streamRetryCountRef.current = streamRetryCount;
  const defaultQualityRef = useRef(defaultQuality);
  defaultQualityRef.current = defaultQuality;
  const { ngList, addNg, removeNg } = useNgList();
  // 動画上に流れているコメントの右クリックメニュー (NG 追加/解除)
  const [commentMenu, setCommentMenu] = useState<{ comment: NNDDREComment; x: number; y: number } | null>(null);
  // 映像の上でクリックしたコメント (一覧で選ぶ)
  const [commentSelect, setCommentSelect] = useState<CommentSelectRequest | null>(null);
  // 映像の、コメントの無い場所の右クリックメニュー
  const [playerMenu, setPlayerMenu] = useState<{ x: number; y: number } | null>(null);
  const [showOpenDialog, setShowOpenDialog] = useState(false);
  const [sidebarHidden, setSidebarHidden] = useState(false);
  const [alwaysOnTop, setAlwaysOnTop] = useConfig('player.alwaysOnTop');
  const { renderedComments, commentConfig } = useCommentRenderSettings({
    ngList,
    comments,
    pastComments,
    showComments,
    showPastComments
  });
  const [commentListDisplay] = useConfig('player.commentListDisplay', { initialOnly: true });
  /** スマホ (タッチデバイス) のブラウザ版: 操作バーは常時表示せず一定時間で消す */
  const isMobileTouch = isWebPlayer && typeof window !== 'undefined' && window.matchMedia?.('(pointer: coarse)').matches;
  const [controlUiSize] = useConfig('player.controlUiSize');
  const controlZoom = controlUiSize === 'large' ? 1.5 : controlUiSize === 'normal' ? 1.3 : 1;

  useNiconicoEmbed(niconicoVideoId, webviewWrapperRef);

  const { showHistoryBlockedDialog, askHistoryBlocked, cancelHistoryBlocked, handleHistoryBlockedChoice } =
    useHistoryBlockedPrompt();

  /** 「再読み込み」で引き継ぐ速度と一時停止。seq の読み込みでだけ使う */
  const reloadPlaybackRef = useRef<{ seq: number; state: PlaybackState } | null>(null);
  /** 今 video 要素に載せている映像を読み込んだときの initSeqRef。違えば、別の動画への切り替え中 */
  const srcInitSeqRef = useRef(0);

  /** 映像の URL を差し替える。videoId はその URL の動画。keep を指定すると、再生中の動画の位置・速度・一時停止を引き継ぐ */
  const showSource = (url: string, hls: boolean, videoId: string, keep = false): void => {
    const el = videoElementRef.current;
    if (!keep) {
      const reload = reloadPlaybackRef.current;
      keepPlaybackRef.current = reload?.seq === initSeqRef.current ? reload.state : null;
    }
    // まだ読み込めていないときは、開始位置の指定 (続きから再生など) と、前回引き継いだ速度・一時停止をそのまま使う
    if (keep && el && el.readyState > 0) {
      pendingSeekRef.current = el.currentTime;
      keepPlaybackRef.current = { rate: el.playbackRate, paused: el.paused && !el.ended };
    }
    srcOwnerRef.current = { src: url, videoId };
    srcInitSeqRef.current = initSeqRef.current;
    setSrc(url);
    setIsHls(hls);
    setSrcSeq((n) => n + 1);
  };

  // 続けて飛ばした回数は、実際に再生が始まってから数え直す。開けた時点で戻すと、
  // 壊れたファイルばかりの一覧を全体リピートしたときに、いつまでも飛ばし続ける
  useEffect(() => {
    if (!video) return;
    const onPlaying = (): void => {
      if (srcInitSeqRef.current === initSeqRef.current) consecutiveSkipRef.current = 0;
    };
    video.addEventListener('playing', onPlaying);
    return () => video.removeEventListener('playing', onPlaying);
  }, [video]);

  /** 今 video 要素に載っている動画の ID (切り替えの途中なら前の動画。載っていなければ null) */
  const getLoadedVideoId = (): string | null => {
    const owner = srcOwnerRef.current;
    return owner && owner.src !== '' && owner.src === srcRef.current ? owner.videoId : null;
  };

  /** 前の動画の情報とコメントを消す。どの再生方法でも、新しい動画を読み込む前に呼ぶ */
  const resetVideoState = (local: boolean): void => {
    setVideoSeq((n) => n + 1);
    setIsLocal(local);
    isLocalRef.current = local;
    setWatch(null);
    watchRef.current = null;
    setLocalPostWatch(null);
    setOnlineWatch(null);
    setLocalViewerId(undefined);
    setComments((prev) => (prev.length === 0 ? prev : []));
    setPastComments((prev) => (prev.length === 0 ? prev : []));
    setShowPastComments(false);
    setLocalCommentXmlPath(undefined);
    setLocalIchibaHtmlPath(undefined);
    updateFolderVideos([]);
    setAvailableQualities([]);
    setSelectedQualityId(null);
    // 「履歴を残して再生」の許可は、その動画だけのもの。次の動画へ持ち越さない
    forceAllowHistoryRef.current = false;
  };

  /** 再生できないとき: 連続再生中なら次へスキップ、そうでなければエラー表示 */
  const giveUpPlayback = (vid: string, msg: string): void => {
    if (isAutoPlayActive() && consecutiveSkipRef.current < MAX_CONSECUTIVE_SKIPS) {
      consecutiveSkipRef.current++;
      console.warn(`[AutoPlay] スキップ (${consecutiveSkipRef.current}/${MAX_CONSECUTIVE_SKIPS}):`, vid, msg);
      if (!advanceToNextVideo()) failPlayback(msg);
    } else {
      failPlayback(msg);
    }
  };

  /** 動画を開けなかったとき、前の動画を止めてエラーを表示する (映像が残っているとエラーが見えない) */
  const failPlayback = (msg: string): void => {
    setSrc('');
    setIsHls(false);
    setNiconicoVideoId(null);
    setComments([]);
    setError(msg);
  };

  /**
   * 初期化イベント (PlayerManager から送られる) を受信
   */
  useEffect(() => {
    const off = window.nndd.on(window.nndd.channels.PLAYER_INIT, (params: InitParams) => void openInit(params));
    // 受け取れるようになったことを知らせる (これより前に送られた指定は届かないため、メイン側はこの通知を待って送る)
    window.nndd.send(IpcChannel.PLAYER_READY);
    return off;
  }, []);

  /**
   * 起動パラメータの動画を開く。初回の描画で作った関数がイベントから呼ばれ続けるため、ref だけを読むこと
   * @param isReload 再読み込みか。視聴履歴を残す確認が済んでいれば、もう一度は聞かない
   */
  const openInit = async (params: InitParams, isReload = false): Promise<void> => {
    const seq = ++initSeqRef.current;
    lastInitRef.current = params;
    const allowHistory = isReload && forceAllowHistoryRef.current;
    try {
      setLoading(true);
      setError(null);
      setNotice(null);
      // 前の動画について開いていた確認やメニューを閉じる
      setPendingJump(null);
      setCommentMenu(null);
      setPlayerMenu(null);
      cancelHistoryBlocked();
      if (!params.autoNext) {
        resetPlayedRelated();
        consecutiveSkipRef.current = 0;
      }
      setNicowariFiles(null);
      setActiveNicowari(null);
      setMissingNicowari(null);
      pausedByNicowariRef.current = false;
      const isAudioOnly = !!params.audioOnly;
      // 音声のみと通常では画面の構成が違い、video 要素が作り直される。前の動画が再び鳴り出さないよう先に外す
      if (isAudioOnly !== audioOnlyRef.current) setSrc('');
      audioOnlyRef.current = isAudioOnly;
      inheritAudioOnlyRef.current = isAudioOnly && !params.audioOnlyDetected;
      setAudioOnly(isAudioOnly);
      // 連続再生の自動遷移 (autoNext) は直前の状態を引き継ぎ、手動で開いたときだけ設定に合わせ直す
      if (params.enableFolderAutoNext) enableAutoNextFolder();
      else if (params.disableFolderAutoNext) disableAutoNextFolder();
      else if (!params.autoNext && !params.keepFolderAutoNext) restoreAutoNextFolder();
      if (params.searchPlaylist && params.searchPlaylist.length > 0) {
        updateSearchPlaylist(params.searchPlaylist);
      } else {
        updateSearchPlaylist([]);
      }
      if (params.searchPlaylistTitles) setSearchTitles(params.searchPlaylistTitles);
      if (params.localPath) {
        await initLocal(
          params.localPath,
          params.originalPath ?? params.localPath,
          params.localFiles,
          params.folderPlaylist,
          params.resumeSec,
          !!params.disableFolderAutoNext
        );
      } else if (params.videoId) {
        await initStreaming(params.videoId, isAudioOnly, params.resumeSec, allowHistory);
      } else if (params.streamUrl) {
        initStreamUrl(params.streamUrl, params.resumeSec);
      } else {
        failPlayback('再生対象が指定されていません');
      }
    } catch (e) {
      if (seq !== initSeqRef.current) return;
      const rawMsg = e instanceof Error ? e.message : String(e);
      // 履歴を残す形で取り直せば再生できる可能性がある。
      // 連続再生中は確認ダイアログで止まらないよう、「常に許可」のときだけ取り直す (それ以外はスキップ)
      const historyBlocked = rawMsg.includes('HISTORY_BLOCKED:');
      const retryWithHistory = (historyBlocked || e instanceof GuestRestrictedError)
        && (!(params.autoNext && isAutoPlayActive())
          || (await window.nndd.invoke<string>(IpcChannel.CONFIG_GET, 'sensitiveVideoHistoryPolicy').catch(() => 'ask')) === 'allow');
      if (seq !== initSeqRef.current) return;
      if (retryWithHistory) {
        const reopening = await handleHistoryBlocked(params);
        if (seq !== initSeqRef.current) return;
        if (!reopening) {
          failPlayback(HISTORY_BLOCKED_MESSAGE);
        }
        return;
      }
      const msg = historyBlocked ? HISTORY_BLOCKED_MESSAGE : toUserFriendlyErrorMessage(e);
      const isAutoPlay = params.autoNext && isAutoPlayActive();
      if (isAutoPlay && consecutiveSkipRef.current < MAX_CONSECUTIVE_SKIPS) {
        consecutiveSkipRef.current++;
        console.warn(
          `[AutoPlay] スキップ (${consecutiveSkipRef.current}/${MAX_CONSECUTIVE_SKIPS}):`,
          params.videoId, msg
        );
        if (!advanceToNextVideo()) {
          failPlayback(msg);
        }
      } else if (isAutoPlay && consecutiveSkipRef.current >= MAX_CONSECUTIVE_SKIPS) {
        consecutiveSkipRef.current = 0;
        failPlayback(`連続スキップ上限に達しました (${MAX_CONSECUTIVE_SKIPS}件)。${msg}`);
      } else {
        failPlayback(msg);
      }
    } finally {
      if (seq === initSeqRef.current) setLoading(false);
    }
  };

  /** 今の動画を開き直す。再生位置・速度・一時停止と、連続再生の一覧は引き継ぐ */
  const reloadVideo = (): void => {
    const last = lastInitRef.current;
    if (!last) return;
    const v = videoElementRef.current;
    const isLoaded = v !== null && v.readyState > 0 && getLoadedVideoId() === playInfoRef.current?.videoId;
    // openInit が initSeqRef を 1 つ進める
    reloadPlaybackRef.current =
      isLoaded && !v.ended ? { seq: initSeqRef.current + 1, state: { rate: v.playbackRate, paused: v.paused } } : null;
    void openInit(
      {
        ...last,
        searchPlaylist: getSearchPlaylist(),
        folderPlaylist: getFolderVideos().length > 0 ? getFolderVideos() : last.folderPlaylist,
        // 読み込めていなければ、始めるはずだった位置から。見終わっていれば最初から
        resumeSec: isLoaded ? (v.ended ? undefined : v.currentTime) : pendingSeekRef.current || last.resumeSec,
        autoNext: undefined,
        enableFolderAutoNext: undefined,
        keepFolderAutoNext: true
      },
      true
    );
  };

  /** 再生が終わったとき: リピートONなら同じ動画を最初から、OFFなら連続再生の次へ */
  const handleEnded = (): void => {
    // 別の動画を読み込んでいる間に前の動画が終わった。ここで進むと、選んだ動画が飛ばされる
    if (srcInitSeqRef.current !== initSeqRef.current) return;
    consecutiveSkipRef.current = 0;
    const v = videoElementRef.current;
    if (v && (repeatRef.current || isRepeatingSingle())) {
      v.currentTime = 0;
      v.play().catch(() => {});
      return;
    }
    advanceToNextVideo();
  };

  const handleVideoError = async (code: number): Promise<void> => {
    // code 4 = MEDIA_ERR_SRC_NOT_SUPPORTED: キャッシュファイルが破損 or 非対応コーデック
    if (code !== 4 || !isLocalMediaUrl(srcRef.current)) return;
    const vid = playInfoRef.current?.videoId;
    if (!vid) return;

    // ファイル名に動画ID ([sm12345]) が無いローカルファイルは、ストリーミングで代替できない
    // (playInfo の videoId にファイルパスが入っており、動画APIに問い合わせても必ず失敗する)
    if (!isVideoId(vid)) {
      giveUpPlayback(vid, 'このファイルを再生できません。ファイルが壊れているか、非対応の形式です。');
      return;
    }

    const seq = initSeqRef.current;
    // 読み込めずに終わったときは再生位置が 0 なので、続きから再生するはずだった位置を引き継ぐ
    const resumeSec = videoElementRef.current?.currentTime || pendingSeekRef.current;
    setSrc('');
    setIsHls(false);
    await window.nndd.invoke(window.nndd.channels.VIDEO_DELETE_CACHE, vid);
    if (seq !== initSeqRef.current) return;
    try {
      await initStreaming(vid, audioOnlyRef.current, resumeSec, forceAllowHistoryRef.current, getFolderVideos());
    } catch (e) {
      if (seq !== initSeqRef.current) return;
      giveUpPlayback(vid, toUserFriendlyErrorMessage(e));
    }
  };

  /**
   * hideWatchHistory設定下でゲスト扱いのため再生に失敗した場合 (HISTORY_BLOCKED マーカー) に、
   * 設定 sensitiveVideoHistoryPolicy に従って対応する。
   * ウィンドウは開き直さず、同一ウィンドウ内で forceAllowHistory:true として
   * WatchInfo/ストリームURLを再取得する (main側 HlsSessionInterceptor が
   * watchInfo.guestFetched を見てCookie扱いを動的に切り替えるため、再生成不要)。
   * 戻り値 true: 再試行済み (成功/失敗いずれもこの中でハンドリング済み)。false: 拒否/対象外。
   */
  const handleHistoryBlocked = async (params: InitParams): Promise<boolean> => {
    const seq = initSeqRef.current;
    const policy = await window.nndd.invoke<'ask' | 'allow' | 'deny'>(
      window.nndd.channels.CONFIG_GET,
      'sensitiveVideoHistoryPolicy'
    ).catch(() => 'ask' as const);

    if (policy === 'deny') return false;
    const allow = policy === 'allow' ? true : await askHistoryBlocked();
    if (!allow) return false;
    if (seq !== initSeqRef.current) return true;

    if (params.videoId) {
      try {
        await initStreaming(params.videoId, !!params.audioOnly, params.resumeSec, true);
      } catch (e) {
        if (seq !== initSeqRef.current) return true;
        const msg = toUserFriendlyErrorMessage(e);
        if (params.autoNext) giveUpPlayback(params.videoId, msg);
        else failPlayback(msg);
      }
    }
    return true;
  };

  /** @param folderPlaylist 壊れたローカルファイルの代わりに再生するとき、続けて再生するフォルダの一覧 */
  const initStreaming = async (
    videoId: string,
    isAudioOnly?: boolean,
    resumeSec?: number,
    forceAllowHistory?: boolean,
    folderPlaylist: string[] = []
  ): Promise<void> => {
    const seq = initSeqRef.current;
    const preloaded = preloadRef.current;
    const cached =
      preloaded?.videoId === videoId && isPreloadUsable(preloaded, !!isAudioOnly) ? preloaded : null;
    preloadRef.current = null;

    resetVideoState(false);
    updateFolderVideos(folderPlaylist);
    forceAllowHistoryRef.current = !!forceAllowHistory;
    playInfoRef.current = { videoId, title: videoId, thumbnailUrl: '', isLocal: false, isNiconicoVideo: true };
    // 1. WatchPageInfo を取得（プリロードキャッシュ優先）
    const w = cached?.watchInfo
      ?? await window.nndd.invoke<WatchPageInfo>(window.nndd.channels.VIDEO_GET_WATCH_INFO, videoId, forceAllowHistory);
    if (seq !== initSeqRef.current) return;
    setWatch(w);
    if (!w.isDownloadable && (w.accessRestriction || w.channel !== null)) {
      const msg = w.accessRestriction
        ? describeAccessRestriction(w.accessRestriction, w.channel?.name)
        : `チャンネル限定動画です。「${w.channel?.name}」への加入が必要です。`;
      if (w.guestFetched && !forceAllowHistory && (await mayPlayWithHistory(w.accessRestriction))) {
        throw new GuestRestrictedError(msg);
      }
      throw new Error(msg);
    }
    playInfoRef.current = {
      videoId,
      title: w?.title ?? videoId,
      thumbnailUrl: w?.thumbnail?.url ?? '',
      discordThumbnailUrl: w?.thumbnail?.remoteUrl ?? '',
      isLocal: false,
      isNiconicoVideo: true
    };

    // 画質リストをセット (DMS のみ)
    const available = w.domandVideos
      .filter(v => v.isAvailable)
      .sort((a, b) => b.qualityLevel - a.qualityLevel);
    setAvailableQualities(available);
    const defaultQualityId = pickDefaultQualityId(available, defaultQualityRef.current);
    setSelectedQualityId(defaultQualityId);
    playingQualityIdRef.current = defaultQualityId;

    // 2. コメント取得をバックグラウンドで開始（ストリームURL取得と並列実行）
    const commentsPromise = isAudioOnly
      ? Promise.resolve<NNDDREComment[]>([])
      : window.nndd.invoke<NNDDREComment[]>(
          window.nndd.channels.VIDEO_GET_COMMENTS, videoId, w
        ).catch((e: unknown) => {
          console.warn('comment fetch failed:', e);
          return [] as NNDDREComment[];
        });

    // 3. ストリーミング URL を取得（プリロードキャッシュ優先、コメントと並列）
    const stream = cached?.stream
      ?? await window.nndd.invoke<StreamUrlResult>(
        window.nndd.channels.VIDEO_GET_STREAM_URL, videoId, w, isAudioOnly, defaultQualityId
      );

    if (seq !== initSeqRef.current) return;
    if (stream.error) {
      throw new Error(stream.error);
    }

    resumeFinishedRef.current = false;
    pendingSeekRef.current = resumeSec && resumeSec > 0 ? resumeSec : 0;
    if (stream.niconico) {
      consecutiveSkipRef.current = 0; // 埋め込みでは再生の開始を受け取れない
      setNiconicoVideoId(videoId);
      setSrc('');
      setIsHls(false);
    } else {
      setNiconicoVideoId(null);
      showSource(stream.contentUrl ?? '', stream.isHls ?? false, videoId);
    }

    // コメントが届き次第セット（動画再生開始後に非同期でポップイン）
    void commentsPromise.then((cs) => {
      if (seq === initSeqRef.current) setComments(cs.map(ensureCommandResolved));
    });
  };

  const handleQualityChange = async (qualityId: string): Promise<void> => {
    trackRenderer({ name: 'quality_change', props: { kind: 'video' } });
    const seq = initSeqRef.current;
    setNotice(null);
    setSelectedQualityId(qualityId);
    const vid = watchRef.current?.videoId ?? playInfoRef.current?.videoId;
    const w = watchRef.current;
    if (!vid || !w) return;
    const fetchStream = (info: WatchPageInfo): Promise<Partial<StreamUrlResult>> =>
      window.nndd
        .invoke<StreamUrlResult>(window.nndd.channels.VIDEO_GET_STREAM_URL, vid, info, audioOnlyRef.current, qualityId, false, true)
        .catch((e: unknown) => ({ error: toUserFriendlyErrorMessage(e) }));
    // 待っている間に、別の動画や別の画質が選ばれた
    const isStale = (): boolean => seq !== initSeqRef.current || selectedQualityIdRef.current !== qualityId;
    let stream = await fetchStream(w);
    if (isStale()) return;
    if (stream.error || !stream.contentUrl) {
      // 視聴情報に入っている配信用の鍵は約 10 分で切れるので、取り直してもう一度だけ試す
      const fresh = await window.nndd
        .invoke<WatchPageInfo>(window.nndd.channels.VIDEO_GET_WATCH_INFO, vid, forceAllowHistoryRef.current)
        .catch(() => null);
      if (isStale()) return;
      if (fresh) {
        stream = await fetchStream(fresh);
        if (isStale()) return;
        if (stream.contentUrl) setWatch(fresh);
      }
    }
    if (stream.error || !stream.contentUrl) {
      setSelectedQualityId(playingQualityIdRef.current);
      setNotice(`画質を変更できませんでした。${stream.error ? toUserFriendlyErrorMessage(stream.error) : ''}`);
      return;
    }
    playingQualityIdRef.current = qualityId;
    showSource(stream.contentUrl, stream.isHls ?? false, vid, true);
  };

  /**
   * ストリーミングが続けられなくなったとき (URL の期限切れ・通信の切断など)、URL を取り直して同じ位置から再開する。
   * 一時停止中は、再生を始めるまで取り直さない。何度も続くときは諦める
   */
  const handleStreamError = async (msg: string): Promise<void> => {
    const seq = initSeqRef.current;
    const vid = getLoadedVideoId();
    if (!vid || vid !== playInfoRef.current?.videoId) return; // 次の動画を読み込み中
    const rec = streamRecoveryRef.current;
    if (rec.seq !== seq || Date.now() - rec.atMs > STREAM_RECOVERY_RESET_MS) {
      streamRecoveryRef.current = { seq, count: 0, atMs: 0, running: false };
    }
    const state = streamRecoveryRef.current;
    if (state.running) return;
    if (state.count >= streamRetryCountRef.current) {
      giveUpPlayback(vid, streamErrorMessage(msg));
      return;
    }
    state.running = true;
    const isCurrent = (): boolean => seq === initSeqRef.current && getLoadedVideoId() === vid;
    try {
      const v = videoElementRef.current;
      // 読み込む前に失敗したとき (readyState 0) も paused だが、こちらは待たずに取り直す
      if (v?.paused && v.readyState > 0) await new Promise((resolve) => v.addEventListener('play', resolve, { once: true }));
      let lastError = msg;
      for (const delayMs of STREAM_RECOVERY_DELAYS_MS) {
        if (delayMs > 0) await new Promise((resolve) => window.setTimeout(resolve, delayMs));
        if (!isCurrent()) return;
        try {
          const w = await window.nndd.invoke<WatchPageInfo>(
            window.nndd.channels.VIDEO_GET_WATCH_INFO, vid, forceAllowHistoryRef.current
          );
          if (!isCurrent()) return;
          const qualityId = selectedQualityIdRef.current;
          const stream = await window.nndd.invoke<StreamUrlResult>(
            window.nndd.channels.VIDEO_GET_STREAM_URL, vid, w, audioOnlyRef.current, qualityId, false, true
          );
          if (!isCurrent()) return;
          if (stream.error || !stream.contentUrl) throw new Error(stream.error ?? msg);
          setWatch(w);
          playingQualityIdRef.current = qualityId;
          showSource(stream.contentUrl, stream.isHls ?? false, vid, true);
          state.count++;
          state.atMs = Date.now();
          return;
        } catch (e) {
          lastError = toUserFriendlyErrorMessage(e);
          console.warn('[Player] ストリームの復旧に失敗:', lastError);
        }
      }
      if (isCurrent()) giveUpPlayback(vid, streamErrorMessage(lastError));
    } finally {
      state.running = false;
    }
  };

  const initStreamUrl = (url: string, resumeSec?: number): void => {
    setNiconicoVideoId(null);
    resetVideoState(false);
    resumeFinishedRef.current = false;
    pendingSeekRef.current = resumeSec ?? 0;
    const last = url.match(/\/([^/]+)\/?$/)?.[1] ?? '';
    const videoId = isVideoId(last) ? last : '';
    playInfoRef.current = {
      videoId,
      title: videoId || 'LANライブラリ',
      thumbnailUrl: '',
      isLocal: false
    };
    showSource(url, false, playInfoRef.current.videoId);
  };

  /**
   * @param mediaPath 実際に再生するファイル (拡張子と中身が違う旧ファイルでは、変換後のキャッシュ)
   * @param localPath 元のファイル。動画ID・タイトル・フォルダ内の位置はこちらで判断する
   */
  const initLocal = async (
    mediaPath: string,
    localPath: string,
    files?: InitParams['localFiles'],
    folderPlaylist?: string[],
    resumeSec?: number,
    noFolderPlaylist = false
  ): Promise<void> => {
    const seq = initSeqRef.current;
    setNiconicoVideoId(null);
    resetVideoState(true);
    setLocalCommentXmlPath(files?.commentXml);
    setLocalIchibaHtmlPath(files?.ichibaHtml);
    setNicowariFiles(files?.nicowari ?? []);
    currentLocalPathRef.current = localPath;
    // ライブラリからソート済みリストが渡された場合はそれを優先、なければファイルシステムから取得
    if (noFolderPlaylist) {
      // ライブラリ以外から開いた場合はフォルダ内の前後移動も出さない (一覧は空のまま)
    } else if (folderPlaylist && folderPlaylist.length > 0) {
      updateFolderVideos(folderPlaylist);
    } else {
      const dir = localPath.replace(/[/\\][^/\\]+$/, '');
      window.nndd.invoke<string[]>(window.nndd.channels.LIBRARY_FOLDER_VIDEOS, dir)
        .then((vids) => { if (seq === initSeqRef.current) updateFolderVideos(vids); })
        .catch(() => { if (seq === initSeqRef.current) updateFolderVideos([]); });
    }
    pendingSeekRef.current = resumeSec && resumeSec > 0 ? resumeSec : 0;
    // 動画はループバック HTTP 経由で配信する (custom protocol はシークで壊れる)。
    // ポートとトークンは main プロセスにしかないため IPC で URL を組み立てる。
    const mediaUrl = await window.nndd
      .invoke<string>(window.nndd.channels.VIDEO_BUILD_LOCAL_URL, mediaPath)
      .catch(() => buildLocalUrl(mediaPath));
    if (seq !== initSeqRef.current) return;
    resumeFinishedRef.current = false;
    // ローカルの場合 videoId はファイル名から推測 (例: [sm12345]タイトル.mp4)
    const extractedId = extractVideoIdFromPath(localPath);
    const guessId = extractedId ?? localPath;
    const titleGuess =
      localPath
        .split(/[\\/]/)
        .pop()
        ?.replace(/\.[^.]+$/, '') ?? localPath;
    playInfoRef.current = {
      videoId: guessId,
      title: titleGuess,
      thumbnailUrl: files?.thumbImage ?? '',
      isLocal: true,
      isNiconicoVideo: extractedId !== null
    };
    showSource(mediaUrl, false, guessId);

    // コメントXML と ThumbInfo XML を並列ロード (showSource 後なので再生を塞がない)
    const loadComments = async (): Promise<void> => {
      const cs = await readLocalComments(files, extractedId !== null && isSavedLiveId(extractedId));
      if (cs && seq === initSeqRef.current) setComments(cs);
    };

    const loadThumbInfo = async (): Promise<void> => {
      if (!files?.thumbInfoXml) return;
      const w = await window.nndd.invoke<WatchPageInfo | null>(
        window.nndd.channels.THUMB_INFO_XML_READ,
        files.thumbInfoXml
      );
      if (!w || seq !== initSeqRef.current) return;
      setWatch(w);
      if (playInfoRef.current && w.thumbnail?.remoteUrl) {
        playInfoRef.current.discordThumbnailUrl = w.thumbnail.remoteUrl;
      }
      if (w.owner?.id) {
        window.nndd
          .invoke<string | null>(IpcChannel.USER_ICON_FETCH, w.owner.id)
          .then((iconUrl) => {
            if (iconUrl && seq === initSeqRef.current) {
              setWatch((prev) =>
                prev && prev.owner
                  ? { ...prev, owner: { ...prev.owner!, iconUrl } }
                  : prev
              );
            }
          })
          .catch(() => {});
      }
    };

    await Promise.all([
      loadComments().catch((e) => console.warn('local comment read failed:', e)),
      loadThumbInfo().catch((e) => console.warn('local info.txt read failed:', e)),
    ]);

    if (seq !== initSeqRef.current) return;
    // オンラインの動画情報は、履歴を残さない設定ではゲスト扱いで取得され、自分のIDが入らない
    window.nndd
      .invoke<AccountsState>(IpcChannel.ACCOUNT_LIST)
      .then(({ activeId }) => {
        if (activeId && seq === initSeqRef.current) setLocalViewerId(activeId);
      })
      .catch(() => {}); // ブラウザ版では使えない。オンラインの動画情報から取る
    // ローカルXMLにはシリーズ情報がないため、ニコニコIDが特定できる場合はAPIから非同期補完
    // (保存した生放送 lv12345 は動画APIに存在せず 400 になるので除く)
    if (extractedId && !isSavedLiveId(extractedId)) {
      window.nndd
        .invoke<WatchPageInfo | null>(window.nndd.channels.VIDEO_GET_WATCH_INFO, guessId)
        .then((online) => {
          if (seq !== initSeqRef.current) return;
          setLocalViewerId((prev) => prev ?? online?.viewerId);
          setOnlineWatch(online);
          // ライブラリ以外から開いたときは、オンラインの動画情報でコメントを投稿できるようにする
          if (noFolderPlaylist && online) setLocalPostWatch(online);
          if (online?.series) {
            setWatch((prev) => {
              if (prev) return { ...prev, series: online.series };
              return online;
            });
          }
        })
        .catch(() => {});
    }
  };

  /** コメントを取り直したあと、開いたときと同じ形 (投稿者コメント・投稿者フィルター・今コメ) で読み直す */
  const reloadLocalComments = async (files: InitParams['localFiles']): Promise<void> => {
    const seq = initSeqRef.current;
    const vid = playInfoRef.current?.videoId;
    const cs = await readLocalComments(files, !!vid && isSavedLiveId(vid));
    if (!cs || seq !== initSeqRef.current) return;
    setComments(cs);
  };

  /** コメント投稿に使う動画情報。ストリーミングは watch、ライブラリ以外から開いた DL 済み動画はオンライン側の情報 */
  const postWatch = isLocal ? localPostWatch : watch;
  const postVideoIdRef = useRef<string | null>(null);
  postVideoIdRef.current = postWatch?.videoId ?? null;
  const canPostComment = !!postWatch && postWatch.commentThreads.length > 0;
  const viewerId = isLocal ? localViewerId : watch?.viewerId;

  // 投稿欄を切り替えたとき、映像の大きさが変わらないよう投稿欄の高さ分だけウィンドウの縦幅も増減する
  // (全画面・最大化中は main 側で何もしない)。動画の読み込み時は VideoPlayer が映像の比に合わせるので対象外
  const postBarRef = useRef<HTMLDivElement>(null);
  /** 映像エリア。切り替え中は高さを固定して、映像が上下に動かないようにする */
  const videoAreaRef = useRef<HTMLDivElement>(null);
  /** 操作バー全体 (投稿欄を含む)。切り替え中はウィンドウ下端に固定して、UI が再配置されて見えないようにする */
  const controlsRef = useRef<HTMLDivElement>(null);
  const videoAreaHeightRef = useRef(0);
  const videoAreaFrozenRef = useRef(false);
  useEffect(() => {
    const el = videoAreaRef.current;
    if (!el) return;
    videoAreaHeightRef.current = el.getBoundingClientRect().height;
    const ro = new ResizeObserver(() => {
      if (!videoAreaFrozenRef.current) videoAreaHeightRef.current = el.getBoundingClientRect().height;
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, [audioOnly]);
  const postBarHeightRef = useRef(0);
  /**
   * 実際に画面へ出している投稿欄の状態。設定 (showPostBar) の切り替えに合わせて、
   * ウィンドウの縦幅変更と同じタイミングで出し入れする
   */
  const [barShown, setBarShown] = useState(showPostBar);
  const barBusyRef = useRef(false);
  /** 切り替えが終わったことを知らせ、その間に重ねて切り替えられていた分の続きを動かす */
  const [barSettled, setBarSettled] = useState(0);
  useLayoutEffect(() => {
    const measured = postBarRef.current?.offsetHeight ?? 0;
    if (measured > 0) postBarHeightRef.current = measured;
  });
  useEffect(() => {
    if (showPostBar === barShown || barBusyRef.current) return;
    const h = postBarHeightRef.current;
    const area = videoAreaRef.current;
    const frozenH = videoAreaHeightRef.current;
    // 投稿できない・高さが未測定・映像エリアが無いときは、ウィンドウを動かさず切り替えるだけ
    if (!canPostComment || h <= 0 || !area || frozenH <= 0) {
      setBarShown(showPostBar);
      return;
    }
    const target = showPostBar;
    barBusyRef.current = true;
    // 切り替え中は映像エリアの高さを固定して映像を動かさず、操作バーはウィンドウ下端に固定する
    // (ウィンドウの縦幅が変わっても、各 UI が下端に付いたまま動き、再配置されて見えない)。コメントも再構築させない
    const controls = controlsRef.current;
    videoAreaFrozenRef.current = true;
    area.style.flex = 'none';
    area.style.height = `${frozenH}px`;
    if (controls) {
      controls.style.position = 'absolute';
      controls.style.left = '0';
      controls.style.right = '0';
      controls.style.bottom = '0';
    }
    holdCommentResize(800);
    const controlsH0 = controls?.getBoundingClientRect().height ?? 0;
    const adjustHeight = (delta: number): Promise<number> =>
      window.nndd.invoke<number>(window.nndd.channels.PLAYER_WINDOW_ADJUST_HEIGHT, delta);
    // 投稿欄が実際に増減させた操作バーの高さ (offsetHeight の丸めや UI 拡大 (zoom) のぶん h とずれることがある)
    const measuredDelta = (): number => {
      if (!controls) return target ? h : -h;
      const d = Math.round(controls.getBoundingClientRect().height - controlsH0);
      return d !== 0 && d > 0 === target ? d : target ? h : -h;
    };
    const afterTwoFrames = (): Promise<void> =>
      new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
    let job: Promise<void>;
    if (target) {
      // 出すときは先にウィンドウを伸ばし、伸びた分 (映像エリアと下端に固定した操作バーの間の隙間) に投稿欄を入れる。
      // 投稿欄を先に出すと、ウィンドウが伸びるまでの間、投稿欄が映像の下端に重なって見えてちらつく
      const inner0 = window.innerHeight;
      job = adjustHeight(h)
        .then(
          () =>
            new Promise<void>((resolve) => {
              const done = (): void => {
                window.removeEventListener('resize', done);
                window.clearTimeout(timer);
                resolve();
              };
              const timer = window.setTimeout(done, 150);
              if (window.innerHeight !== inner0) done();
              else window.addEventListener('resize', done);
            })
        )
        .then(() => {
          // 縦幅の変更が届いたのと同じフレームで投稿欄を出し、隙間が見えないようにする
          flushSync(() => setBarShown(true));
          return afterTwoFrames();
        })
        .then(async () => {
          // 実際の高さが h とずれていれば、その差だけ追加で合わせる
          const diff = measuredDelta() - h;
          if (diff !== 0) await adjustHeight(diff);
        });
    } else {
      // 隠すときは先に投稿欄を消す。映像エリアとの間にできる隙間は、ウィンドウの縦幅が追いついて解消する
      setBarShown(false);
      job = afterTwoFrames().then(async () => {
        await adjustHeight(measuredDelta());
      });
    }
    job
      .catch(() => {})
      .finally(() => {
        // 縦幅変更と投稿欄の出し入れがレンダラーの表示に届くのを少し待ってから固定を外す
        window.setTimeout(() => {
          area.style.flex = '';
          area.style.height = '';
          if (controls) {
            controls.style.position = '';
            controls.style.left = '';
            controls.style.right = '';
            controls.style.bottom = '';
          }
          videoAreaFrozenRef.current = false;
          videoAreaHeightRef.current = area.getBoundingClientRect().height;
          barBusyRef.current = false;
          setBarSettled((n) => n + 1);
        }, 200);
      });
  }, [showPostBar, barShown, canPostComment, barSettled]);

  useWatchHistory({ currentVideoId, watch, video, playInfoRef });
  useDiscordPresence({ video, src, embedVideoId: niconicoVideoId, playInfoRef });
  const [jumpCommand] = useConfig('player.jumpCommand');
  const [pendingJump, setPendingJump] = useState<{ videoId: string; msg?: string } | null>(null);
  const [ignoreJumpOnPlaylist] = useConfig('player.ignoreJumpOnPlaylist');
  const [nicowariEnabled] = useConfig('player.nicowariEnabled');
  const [nicowariAreaAlways] = useConfig('player.nicowariAreaAlways');
  const resumeAfterJumpRef = useRef(false);
  useJumpCommand({
    video,
    videoSeq,
    comments,
    isPlaylistPlaying,
    ignoreOnPlaylist: ignoreJumpOnPlaylist,
    mode: jumpCommand,
    onJump: (videoId, msg) => {
      // 確認や待ち時間の間は本編を止める。移らないなら再生に戻す
      const v = videoElementRef.current;
      resumeAfterJumpRef.current = !!v && !v.paused;
      v?.pause();
      setPendingJump({ videoId, msg });
    }
  });
  const cancelJump = (): void => {
    setPendingJump(null);
    if (resumeAfterJumpRef.current) videoElementRef.current?.play().catch(() => {});
  };
  const endNicowari = useNicowari({
    video,
    videoSeq,
    comments,
    nicowariFiles,
    enabled: nicowariEnabled,
    isLocal: isLocal && !isWebPlayer,
    setActiveNicowari,
    setMissingNicowari,
    pausedByNicowariRef,
    videoElementRef
  });

  usePlaybackTicker({
    videoElementRef,
    audioOnlyRef,
    isLocalRef,
    playInfoRef,
    resumeFinishedRef,
    preloadRef,
    repeatRef,
    defaultQualityRef,
    getNextVideoId,
    getLoadedVideoId
  });
  const openCommentWindow = useCommentWindow({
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
    onLocalCommentsRefetched: (files) => void reloadLocalComments(files)
  });

  /** 映像の上でクリックしたコメントを、一覧 (サイドパネルか別ウィンドウ) で選ぶ */
  const selectCommentInList = (c: NNDDREComment): void => {
    const request = { key: commentKey(c) };
    setCommentSelect(request);
    window.nndd.send(IpcChannel.COMMENT_WINDOW_SELECT, request);
  };

  const { isFullscreen, showControls, toggleFullscreen, handleVideoTap } =
    useFullscreenControls({ containerRef, video });

  useKeyboardShortcuts({
    togglePlay: () => {
      if (!video) return;
      if (video.paused) video.play();
      else video.pause();
    },
    toggleMute: () => {
      if (!video) return;
      video.muted = !video.muted;
    },
    toggleFullscreen,
    toggleSidebar: () => { if (!isFullscreen) setSidebarHidden((v) => !v); },
    toggleComments: () => setShowComments((v) => !v),
    seek: (delta) => {
      if (!video) return;
      video.currentTime = Math.max(
        0,
        Math.min(video.duration || 0, video.currentTime + delta)
      );
    },
    volumeUp: () => {
      if (!video) return;
      video.muted = false;
      video.volume = Math.min(1, video.volume + 0.05);
    },
    volumeDown: () => {
      if (!video) return;
      video.volume = Math.max(0, video.volume - 0.05);
    },
    skipNext: skipToNext,
    skipPrev: skipToPrev,
  }, !pendingJump && !showHistoryBlockedDialog && !showOpenDialog);

  const { onWheel, wheelLabel } = useWheelControl({ video, isLocal });

  /** 右クリックメニューで操作する、再生中の動画。ニコニコの動画でなければ null */
  const getPlayingCard = (): VideoCardData | null => {
    const info = playInfoRef.current;
    const videoId = watch?.videoId ?? info?.videoId ?? '';
    if (!isVideoId(videoId) && !(info?.isNiconicoVideo && !info.isLocal)) return null;
    const thumb = watch?.thumbnail?.remoteUrl || watch?.thumbnail?.url || info?.discordThumbnailUrl || '';
    return {
      videoId,
      // 動画情報が無い DL 済みファイルは、ファイル名 (「タイトル - [sm12345]」) から題名を取る
      title: watch?.title ?? (info?.title ?? videoId).replace(new RegExp(`(?:${VIDEO_ID_SUFFIX_PATTERN})$`), ''),
      thumbnailUrl: thumb,
      length: watch?.duration || (video && isFinite(video.duration) ? Math.round(video.duration) : 0),
      viewCount: 0,
      commentCount: 0,
      mylistCount: 0
    };
  };

  /** 「プレイリスト」タブに出す、連続再生中の一覧。一覧から再生していないときは undefined (タブを出さない) */
  const isFolderQueue = searchPlaylist.length === 0 && folderVideos.length > 0;
  const queueEntries = isFolderQueue ? folderVideos : searchPlaylist;
  const playQueue: PlayQueueControls | undefined = isWebPlayer || (searchPlaylist.length === 0 && !((isLocal || isFolderQueue) && autoNextFolder)) ? undefined : {
    queue: {
      kind: isFolderQueue ? 'folder' : 'list',
      entries: queueEntries,
      currentIndex: isFolderQueue ? queueEntries.indexOf(currentLocalPathRef.current) : indexOfCurrent(queueEntries),
      labelOf: isFolderQueue
        ? (p) => (p.split(/[\\/]/).pop() ?? p).replace(/\.[^.]+$/, '')
        : (id) => searchTitles[id] ?? (indexOfCurrent([id]) === 0 ? watch?.title : undefined) ?? id
    },
    onPlay: (index) => openVideo(isFolderQueue
      ? {
          localPath: folderVideos[index], folderPlaylist: folderVideos, keepFolderAutoNext: true,
          audioOnly: inheritAudioOnlyRef.current || undefined
        }
      : { videoId: searchPlaylist[index], searchPlaylist, audioOnly: inheritAudioOnlyRef.current || undefined }),
    onChange: isFolderQueue ? updateFolderVideos : updateSearchPlaylist,
    repeatAll,
    onRepeatAllChange: (v) => { void setRepeatAll(v); },
    autoNextFolder,
    onAutoNextFolderChange
  };

  const currentQuality = isLocal ? undefined : availableQualities.find((q) => q.id === selectedQualityId);
  /** 「接続情報」タブに出す、動画の読み込み元 */
  const playbackSource: PlaybackSource | undefined = isWebPlayer ? undefined : {
    kind: niconicoMode ? 'embed' : !src ? null : isLocal ? 'local' : lastInitRef.current?.streamUrl ? 'lan' : 'streaming',
    src,
    isHls,
    localPath: isLocal ? currentLocalPathRef.current : undefined,
    commentXmlPath: localCommentXmlPath,
    qualityLabel: currentQuality && describeQuality(currentQuality),
    estimatedBytes: estimateStreamBytes(watch, currentQuality)
  };

  /** ウィンドウの表示に関するボタン。操作バーに並べるとシークバーが短くなるため、映像の画面ではその上に出す */
  const windowButtonClass = 'text-xs px-2 py-0.5 rounded border hover:text-nndd-text';
  const windowButtons = (
    <>
      {!audioOnly && !isFullscreen && (
        <button
          onClick={() => setSidebarHidden((v) => !v)}
          className={`${windowButtonClass} ${sidebarHidden ? 'border-nndd-border text-nndd-subtext' : 'border-nndd-accent text-nndd-text'}`}
          title={sidebarHidden ? 'サイドパネルを開く (I)' : 'サイドパネルを閉じる (I)'}
        >
          ◨
        </button>
      )}
      {!isWebPlayer && (
        <button
          onClick={() => { void setAlwaysOnTop(!alwaysOnTop); }}
          className={`${windowButtonClass} ${alwaysOnTop ? 'border-nndd-accent bg-nndd-accent/40' : 'border-nndd-border opacity-60'}`}
          title={alwaysOnTop ? '常に手前に表示 ON (クリックで OFF)' : '常に手前に表示 OFF (クリックで ON)'}
        >
          📌
        </button>
      )}
    </>
  );

  const progressPct = streamProgress
    ? Math.floor(streamProgress.progress * 100)
    : null;
  const loadingLabel = (() => {
    if (!loading && !streamProgress) return error;
    if (streamProgress?.phase === 'downloading') {
      return `ダウンロード中 ${progressPct}% ${streamProgress.speed ?? ''} ${streamProgress.eta ? `ETA ${streamProgress.eta}` : ''}`;
    }
    if (streamProgress?.phase === 'preparing') return '準備中…';
    if (streamProgress?.phase === 'failed')
      return `失敗: ${streamProgress.message ?? ''}`;
    return loading ? '読み込み中…' : null;
  })();

  if (audioOnly) {
    // 全画面のまま通常→音声のみに切り替わったとき全画面を保つため、
    // 通常レイアウトと同じ要素構成 (外枠 div > [ドラッグ用overlay枠, containerRef の div]) にして
    // containerRef の要素を再利用する (別要素になると DOM フルスクリーンが解除される)。
    return (
      <div className="flex h-full bg-nndd-bg text-nndd-text select-none">
        {false}
        <div
          ref={containerRef}
          className={[
            'flex-1 flex flex-col min-w-0 min-h-0 relative bg-nndd-bg',
            isFullscreen && !showControls ? 'cursor-none' : ''
          ].join(' ')}
        >
          {src && (
            <VideoPlayer
              src={src}
              isHls={isHls}
              comments={[]}
              videoRefCallback={setVideoWithRef}
              pendingSeekRef={pendingSeekRef}
              keepPlaybackRef={keepPlaybackRef}
              videoId={watch?.videoId ?? playInfoRef.current?.videoId}
              className="w-0 h-0"
              audioOnly
              onVideoError={(code) => { handleVideoError(code).catch(console.error); }}
              onStreamError={(msg) => { handleStreamError(msg).catch(console.error); }}
              srcSeq={srcSeq}
              onEnded={handleEnded}
            />
          )}
          <div className="flex-1 flex items-center px-3 gap-3 min-w-0">
            <div className="truncate text-sm font-semibold flex-1">
              ♪ {watch?.title ?? playInfoRef.current?.title ?? ''}
            </div>
          </div>
          <div
            className={[
              'transition-opacity duration-200',
              isFullscreen ? 'absolute left-0 right-0 bottom-0 z-10' : 'static',
              !isFullscreen || showControls
                ? 'opacity-100 pointer-events-auto'
                : 'opacity-0 pointer-events-none'
            ].join(' ')}
          >
            <VideoController
              video={video}
              isLocal={isLocal}
              showComments={false}
              onToggleComments={() => {}}
              hideCommentToggle
              // 音声のみでは全画面にする意味がないので、全画面中 (動画から引き継いだ場合) だけ解除用に出す
              onToggleFullscreen={isFullscreen ? toggleFullscreen : undefined}
              canSkipPrev={canSkipPrev}
              canSkipNext={canSkipNext}
              onSkipPrev={skipToPrev}
              onSkipNext={skipToNext}
              availableQualities={availableQualities}
              currentQualityId={selectedQualityId ?? undefined}
              onQualityChange={(id) => { handleQualityChange(id).catch(console.error); }}
              audioOnly={audioOnly}
              extraButtons={windowButtons}
              repeat={repeat}
              onToggleRepeat={toggleRepeat}
            />
          </div>
          {notice && !loading && !error && (
            <div className="absolute inset-x-0 top-0 truncate bg-black/80 px-3 py-0.5 text-center text-xs text-white pointer-events-none">
              {notice}
            </div>
          )}
          {(loading || error) && (
            <div className="absolute inset-0 flex items-center justify-center bg-black/70 text-white text-xs">
              {error ?? '読み込み中...'}
            </div>
          )}
        </div>
      </div>
    );
  }

  return (
    <div className="flex h-full bg-black text-nndd-text">
      {/* ドラッグ中のカーソルちらつき防止オーバーレイ */}
      {isSidebarDragging && (
        <div className="fixed inset-0 z-50 cursor-col-resize" />
      )}
      <div
        ref={containerRef}
        className={[
          'flex-1 flex flex-col min-w-0 min-h-0 relative group',
          isFullscreen && !showControls ? 'cursor-none' : ''
        ].join(' ')}
      >
        {niconicoMode ? (
          <div ref={webviewWrapperRef} className="flex-1 min-h-0" />
        ) : (
          <>
            {/* ユーザーニコ割: 動画に重ねず上部に帯を確保し、その分動画エリアの高さを縮める */}
            {nicowariEnabled &&
              ((nicowariAreaAlways && !isFullscreen) || (src && (activeNicowari || missingNicowari))) && (
              <NicowariBanner
                content={src ? activeNicowari : null}
                missingId={src ? missingNicowari : null}
                video={video}
                onEnd={endNicowari}
                growWindow={!nicowariAreaAlways}
              />
            )}
            <div
              ref={videoAreaRef}
              className="flex-1 relative min-h-0"
              onDoubleClick={toggleFullscreen}
              onWheel={(e) => { if (!commentMenu) onWheel(e); }}
              onContextMenu={(e) => {
                // コメントの上では VideoPlayer 側で NG のメニューを出している
                if (e.defaultPrevented || commentMenu) return;
                e.preventDefault();
                setPlayerMenu({ x: e.clientX, y: e.clientY });
              }}
            >
              {wheelLabel && (
                <div className="absolute left-3 top-3 z-30 rounded bg-black/70 px-3 py-1.5 text-sm text-white pointer-events-none">
                  {wheelLabel}
                </div>
              )}
              {commentMenu && (
                <>
                  <div
                    className="fixed inset-0 z-[9998]"
                    onClick={() => setCommentMenu(null)}
                    onContextMenu={(e) => { e.preventDefault(); setCommentMenu(null); }}
                  />
                  <CommentNgMenu
                    x={commentMenu.x}
                    y={commentMenu.y}
                    comment={commentMenu.comment}
                    ngList={ngList}
                    onAddNg={(item) => { addNg(item); setCommentMenu(null); }}
                    onRemoveNg={(item) => { removeNg(item); setCommentMenu(null); }}
                    onClose={() => setCommentMenu(null)}
                  />
                </>
              )}
              {notice && (
                <div className="absolute left-1/2 top-3 z-30 max-w-[90%] -translate-x-1/2 rounded bg-black/80 px-3 py-1.5 text-xs text-white pointer-events-none">
                  {notice}
                </div>
              )}
              {src ? (
                <VideoPlayer
                  src={src}
                  isHls={isHls}
                  comments={renderedComments}
                  commentConfig={commentConfig}
                  myUserId={viewerId}
                  ref={videoPlayerRef}
                  videoRefCallback={setVideoWithRef}
                  onPipChange={setPipActive}
                  pendingSeekRef={pendingSeekRef}
                  keepPlaybackRef={keepPlaybackRef}
                  loading={loading && !src}
                  videoId={watch?.videoId ?? playInfoRef.current?.videoId}
                  className="w-full h-full"
                  onVideoError={(code) => { handleVideoError(code).catch(console.error); }}
                  onStreamError={(msg) => { handleStreamError(msg).catch(console.error); }}
                  srcSeq={srcSeq}
                  audioOnly={audioOnly}
                  onEnded={handleEnded}
                  onVideoClick={isMobileTouch ? handleVideoTap : undefined}
                  onCommentContextMenu={(comment, x, y) => setCommentMenu({ comment, x, y })}
                  onCommentClick={selectCommentInList}
                />
              ) : (
                <div className="w-full h-full flex items-center justify-center text-nndd-subtext">
                  {loadingLabel ?? (error ?? '再生待機中')}
                </div>
              )}
            </div>
            <div
              ref={controlsRef}
              className={[
                'transition-opacity duration-200',
                isFullscreen
                  ? 'absolute left-0 right-0 bottom-0 z-10'
                  : 'relative',
                showControls || (!isFullscreen && controlsAlwaysVisible && !isMobileTouch)
                  ? 'opacity-100 pointer-events-auto'
                  : 'opacity-0 pointer-events-none'
              ].join(' ')}
            >
              {(!isWebPlayer || !isFullscreen || folderVideos.length > 1 || canPostComment) && (
                <div
                  className={[
                    'absolute right-0 bottom-full transition-opacity duration-200',
                    showControls ? 'opacity-100 pointer-events-auto' : 'opacity-0 pointer-events-none'
                  ].join(' ')}
                >
                  <div className="flex items-center justify-end gap-2 px-2 py-0.5 rounded-tl bg-black/70" style={{ zoom: controlZoom }}>
                    {folderVideos.length > 1 && (
                      <label className="flex items-center gap-1 text-xs text-nndd-subtext cursor-pointer select-none hover:text-nndd-text">
                        <input
                          type="checkbox"
                          checked={autoNextFolder}
                          onChange={(e) => onAutoNextFolderChange(e.target.checked)}
                          className="cursor-pointer"
                        />
                        フォルダ連続再生
                      </label>
                    )}
                    {canPostComment && (
                      <button
                        onClick={() => setShowPostBar(!showPostBar)}
                        title="コメント投稿欄の表示を切り替える"
                        className={`text-xs px-2 py-0.5 rounded border ${showPostBar ? 'border-nndd-accent text-nndd-text' : 'border-nndd-border text-nndd-subtext hover:text-nndd-text'}`}
                      >
                        ✏ コメント投稿
                      </button>
                    )}
                    {commentListDisplay === 'window' && !isWebPlayer && (
                      <button
                        onClick={openCommentWindow}
                        className="text-xs px-2 py-0.5 rounded border border-nndd-border text-nndd-subtext hover:text-nndd-text"
                      >
                        💬 コメント一覧
                      </button>
                    )}
                    {windowButtons}
                  </div>
                </div>
              )}
              {canPostComment && barShown && postWatch && (
                <div ref={postBarRef}>
                  <CommentPostBar
                    watch={postWatch}
                    video={video}
                    onPosted={(c) => {
                      // 応答を待つ間に別の動画へ切り替わっていたら、その動画のコメントには足さない
                      if (postVideoIdRef.current !== postWatch.videoId) return;
                      setComments((prev) => [...prev, ensureCommandResolved(c)]);
                    }}
                  />
                </div>
              )}
              <VideoController
                video={video}
                isLocal={isLocal}
                pipActive={pipActive}
                onTogglePip={isWebPlayer ? undefined : () => { videoPlayerRef.current?.togglePip().catch((e: unknown) => showFailure('ピクチャーインピクチャーを切り替えられませんでした', e)); }}
                showComments={showComments}
                onToggleComments={() => setShowComments((v) => !v)}
                onToggleFullscreen={toggleFullscreen}
                canSkipPrev={canSkipPrev}
                canSkipNext={canSkipNext}
                onSkipPrev={skipToPrev}
                onSkipNext={skipToNext}
                availableQualities={availableQualities}
                currentQualityId={selectedQualityId ?? undefined}
                onQualityChange={(id) => { handleQualityChange(id).catch(console.error); }}
                audioOnly={audioOnly}
                repeat={repeat}
                onToggleRepeat={toggleRepeat}
              />
            </div>
          </>
        )}
      </div>
      {/* フルスクリーン時と閉じているときは display:none で隠すだけにし、VideoInfoView を
          unmount しない (過去コメント取得結果などの内部 state を保持するため) */}
      <div className={isFullscreen || sidebarHidden ? 'hidden' : 'contents'}>
        {/* ドラッグハンドル (境界線) */}
        <div
          className="w-1 shrink-0 bg-nndd-border hover:bg-nndd-accent/70 active:bg-nndd-accent cursor-col-resize transition-colors"
          onMouseDown={onSidebarDividerMouseDown}
          style={{ userSelect: 'none' }}
          title="ドラッグでサイズ変更"
        />
        <aside
          className="shrink-0 bg-nndd-bg overflow-hidden flex flex-col"
          style={{ width: sidebarWidth }}
        >
          <VideoInfoView
            watch={watch}
            viewerId={viewerId}
            comments={comments}
            video={video}
            videoId={playInfoRef.current?.videoId}
            videoSeq={videoSeq}
            isLocal={isLocal}
            localCommentXmlPath={localCommentXmlPath}
            ichibaHtmlPath={localIchibaHtmlPath}
            showCommentTab={commentListDisplay === 'tab' || isWebPlayer}
            ngList={ngList}
            onAddNg={addNg}
            onRemoveNg={removeNg}
            commentSelect={commentSelect}
            onCommentsUpdated={(cs) => setComments(cs.map(ensureCommandResolved))}
            onReloadLocalComments={reloadLocalComments}
            onPastCommentsLoaded={(cs) => setPastComments(cs)}
            onPastCommentTabActive={(active) => setShowPastComments(active)}
            autoNextSeries={autoNextSeries}
            onAutoNextChange={onAutoNextSeriesChange}
            onSeriesPageLoaded={onSeriesPageLoaded}
            autoNextRelated={autoNextRelated}
            onAutoNextRelatedChange={onAutoNextRelatedChange}
            onRelatedLoaded={onRelatedLoaded}
            playQueue={playQueue}
            playbackSource={playbackSource}
            onlineWatch={onlineWatch}
            relatedSort={relatedSort}
            onRelatedSortChange={(v) => { void setRelatedSort(v); }}
          />
        </aside>
      </div>
      {playerMenu && (
        <PlayerContextMenu
          x={playerMenu.x}
          y={playerMenu.y}
          data={getPlayingCard()}
          canReload={lastInitRef.current !== null}
          isWebPlayer={isWebPlayer}
          onOpenVideo={() => setShowOpenDialog(true)}
          onReload={reloadVideo}
          onClose={() => setPlayerMenu(null)}
        />
      )}
      {showOpenDialog && createPortal(<OpenVideoDialog onClose={() => setShowOpenDialog(false)} />, overlayRoot())}
      {pendingJump && jumpCommand === 'auto' && createPortal(
        <JumpCountdown
          key={pendingJump.videoId}
          videoId={pendingJump.videoId}
          msg={pendingJump.msg}
          onJump={() => {
            openVideo({ videoId: pendingJump.videoId, autoNext: true });
            setPendingJump(null);
          }}
          onCancel={cancelJump}
        />,
        overlayRoot()
      )}
      {pendingJump && jumpCommand !== 'auto' && createPortal(
        <JumpConfirmDialog
          videoId={pendingJump.videoId}
          msg={pendingJump.msg}
          onJump={() => {
            trackRenderer({ name: 'jump_command', props: { result: 'accept' } });
            openVideo({ videoId: pendingJump.videoId, autoNext: true });
            setPendingJump(null);
          }}
          onCancel={() => {
            trackRenderer({ name: 'jump_command', props: { result: 'reject' } });
            cancelJump();
          }}
        />,
        overlayRoot()
      )}
      {showHistoryBlockedDialog && createPortal(
        <HistoryBlockedDialog onChoice={(allow, remember) => { handleHistoryBlockedChoice(allow, remember).catch(console.error); }} />,
        overlayRoot()
      )}
    </div>
  );
}
