import type { GitHubSyncConfig, DiscordRpcConfig, WebhookNotifyConfig, LiveRecordReservation } from '@shared/types';
import { COMMENT_FONT_FAMILY } from '@shared/constants';

/** マイリストの一覧の並び順 */
export interface MylistSort {
  key: 'default' | 'pubDate' | 'viewCount' | 'commentCount' | 'mylistCount' | 'likeCount' | 'length' | 'title';
  desc: boolean;
}

/** 内蔵HTTPサーバーの待受範囲 */
export type HttpBindMode = 'loopback' | 'lan' | 'tailscale-node';

/** 設定から待受範囲を決める。bindMode が無ければ従来の allowExternal から導出する */
export function resolveBindMode(cfg: { bindMode?: HttpBindMode; allowExternal?: boolean }): HttpBindMode {
  if (cfg.bindMode === 'loopback' || cfg.bindMode === 'lan' || cfg.bindMode === 'tailscale-node') {
    return cfg.bindMode;
  }
  return cfg.allowExternal ? 'lan' : 'loopback';
}

/** 動画一覧の表示サイズ (倍率) の範囲 */
export const THUMB_SCALE = { min: 0.5, max: 2, step: 0.1 } as const;

/** 画面の文字サイズ (倍率) の範囲 */
export const UI_FONT_SCALE = { min: 0.8, max: 1.5 } as const;

/** 関連動画の並び順 (recommend = ニコニコのオススメ度) */
export interface RelatedSort {
  key: 'recommend' | 'commentCount' | 'viewCount' | 'pubDate';
  desc: boolean;
}

/**
 * アプリ全体の設定。
 * 元: src/org/mineap/util/config/ConfigManager.as
 */
export interface NnddConfig {
  /** ライブラリのルートディレクトリ (空ならデフォルト) */
  libraryRoot: string;
  /** ライブラリの DB を、動画の保存先の system フォルダに置く設定 (DbLocation.ts。画面からは SYSTEM_FOLDER_SET で変える) */
  systemFolder: {
    enabled: boolean;
    /** 今使っている DB のフォルダ (空なら既定の場所)。起動時に、設定に合わせて移す */
    dir: string;
    /** 移す先にある DB を、置き換えずにそのまま使うと選んだフォルダ (空なら今の DB をコピーする) */
    adopt: string;
  };

  /** 同時ダウンロード数 */
  maxConcurrentDownloads: number;
  /** リトライ回数 */
  downloadRetryCount: number;
  /**
   * DL完了後の次アイテム開始までのクールダウン (ms)。
   * 0 = 無効。コメント取得・動画DL完了後に適用。
   */
  downloadCooldownMs: number;

  /**
   * 動画DLの帯域制限 (Mbps)。0 = 無制限。
   * yt-dlp経路 (--limit-rate) / ネイティブHLS経路 (SegmentDownloader) 両方に適用。
   */
  downloadRateLimitMbps: number;

  /** yt-dlp 実行ファイルのパス (空なら自動探索) */
  ytDlpPath: string;

  /**
   * 動画DLにネイティブHLS実装 (yt-dlp非依存) を優先的に使うか。
   * true (デフォルト): まずネイティブ実装 (WatchSession+M3U8Parser+SegmentDownloader+FFmpegManager) を試し、
   *                    失敗時のみ yt-dlp にフォールバックする。
   * false: 常に yt-dlp を使用する (ネイティブ実装を無効化。トラブル時の緊急回避用)。
   */
  useNativeVideoDownloader: boolean;

  /**
   * ネイティブHLS実装での映像/音声mux方式。
   * 'mediabunny' (デフォルト): JS実装 (mediabunnyライブラリ) でstream copy mux。ffmpeg非依存。
   * 'ffmpeg': ffmpeg外部プロセスでstream copy mux。
   */
  downloadMuxImplementation: 'ffmpeg' | 'mediabunny';

  /** ffmpeg 実行ファイルのパス (空なら自動探索) */
  ffmpegPath: string;

  /** 生放送 (タイムシフト) のダウンロードを保存先の live フォルダにまとめるか */
  downloadLiveToSubfolder: boolean;

  /**
   * fetchAllComments で easy スレッド (増量コメント) を取得するか。
   * デフォルト false (スキップ)。true にすると DL時間が大幅増加する場合あり。
   */
  downloadEasyComments: boolean;

  /**
   * 新規DL時に過去コメントを全件取得 (fetchAllComments) するか。
   * デフォルト false (今コメ (fetchComments) のみ取得)。true にすると過去ログまで遡って取得する。
   */
  downloadAllComments: boolean;

  /**
   * 音声のみダウンロード時はコメント (過去ログ・今コメ双方) を取得しないか。
   * デフォルト true (音声のみDL時はコメントを取得しない)。
   */
  skipCommentsOnAudioOnly: boolean;

  /**
   * コメント取得で HTTP 429 (Too Many Requests) が来た時の待機秒数。
   * 0 = リトライなし (即 break)。デフォルト 185。
   */
  comment429RetryWaitSec: number;

  /**
   * 動画視聴・ダウンロード時に、ニコニコ動画本体へ視聴履歴を残さない (ゲスト扱いでアクセス)。
   * 対象は WatchInfoHandler の watch API / HTML フォールバック取得のみ。
   * デフォルト false (従来通り履歴を残す)。ON時は年齢制限/チャンネル会員限定動画が
   * 視聴・ダウンロードできない場合がある。
   */
  hideWatchHistory: boolean;

  /**
   * リンク (概要欄・コメント内URL等) をアプリ内ブラウザで開く。
   * ログイン中は Cookie を共有する。デフォルト false (既定ブラウザで開く)。
   */
  openLinksInApp: boolean;

  /**
   * hideWatchHistory ON時、年齢制限/センシティブ動画等でゲスト扱いのため
   * watch情報取得が失敗した場合の挙動。
   * 'ask' (デフォルト): 視聴履歴を残して再取得するか、都度ダイアログで確認する。
   * 'allow': 常に履歴を残して自動的に再取得する。
   * 'deny': 常に再生をあきらめる (エラー表示のまま)。
   */
  sensitiveVideoHistoryPolicy: 'ask' | 'allow' | 'deny';

  /**
   * キャッシュルートディレクトリ (空なら userData/nndd-cache 配下)。
   * 映像キャッシュ: <cacheRoot>/cache/movie (カスタム) or userData/nndd-cache/movie (デフォルト)。
   * 画像キャッシュ: userData/nndd-cache/image (常に userData)。
   * 変更後は再起動が必要。
   */
  cacheRoot: string;

  /**
   * ランキング取得時にセンシティブ (閲覧注意) な動画を隠すか。
   * true (デフォルト): レスポンスの requireSensitiveMasking=true の動画を除外する。
   * false: 除外せずすべて表示する。
   */
  hideSensitiveContents: boolean;

  /**
   * 検索タブで使う検索APIの種類。
   *   - 'snapshot' (デフォルト): スナップショット検索API v2。日次更新のため新着動画が反映されるまで最大1日程度のラグがある。
   *   - 'nvapi': nvapi.nicovideo.jp/v2/search/video。ほぼリアルタイムだが検索結果にタグ情報を含まない。
   */
  searchApi: 'snapshot' | 'nvapi';

  /** 外部のプレイヤーで再生する (元: 本家の「外部のPlayerを使う」) */
  externalPlayer: {
    enabled: boolean;
    /** プレイヤーの実行ファイル (macOS は .app も可) */
    path: string;
  };

  /** 検索ワードを履歴 (DB) に保存する */
  saveSearchHistory: boolean;
  /** マイリストのURLを履歴 (DB) に保存する */
  saveMyListHistory: boolean;
  /** コメントNGの追加・削除をニコニコのサーバー側NGへ即時反映する (要ログイン)。全件マージは手動の同期ボタン */
  ngServerSync: boolean;

  /** プレイヤー設定 */
  player: {
    volume: number;
    /**
     * ストリーミング再生モード。
     *   - 'native':    hls.js でニコニコCDNに直接アクセス (即時再生, Cookie/CORS は session.webRequest で処理)
     *   - 'hls':       HLS プロキシで即時再生 (StreamServer+HlsProxy 経由、URL書き換えのみ)
     *   - 'niconico':  ニコニコ公式プレイヤーを webview で埋め込み表示
     *                  (公式機能フル利用可、コメント制御・シークバー制御不可)
     */
    streamingMode: 'hls' | 'native' | 'niconico';
    /**
     * デフォルト画質。
     *   - 'highest': 常に最高画質 (デフォルト)
     *   - number: 指定高さ(px)以下で最大の画質。該当なしなら最高画質にフォールバック
     */
    defaultQuality: 'highest' | number;
    /**
     * NGフィルタ強度。
     *   - 'weak':   NGワードは完全一致のみ適用
     *   - 'medium': 部分一致も適用 (デフォルト)
     *   - 'strong': 上記に加え短時間の連投コメントも自動非表示
     */
    ngStrength: 'weak' | 'medium' | 'strong';
    /** コメント表示 */
    showComments: boolean;
    /** コメント不透明度 0.01..1 */
    commentOpacity: number;
    /** 表示秒数 */
    commentShowSeconds: number;
    /** 全コメントのサイズ倍率 (本家相当のbig/small指定とは別の、視聴者側全体スケール) */
    commentSizeScale: number;
    /** フォント */
    commentFontFamily: string;
    /** アンチエイリアス */
    commentAntiAlias: boolean;
    /** ボールド */
    commentBold: boolean;
    /** ドロップシャドウ (文字縁取り表示) */
    commentDropShadow: boolean;
    /**
     * 文字の縁の濃さ。
     *   - 'light': 薄い (0.2)
     *   - 'normal': 標準 (0.4)
     */
    commentOutlineIntensity: 'light' | 'normal';
    /** デフォルト再生速度 */
    playbackRate: number;
    /** 動画を切り替えても直前に選んだ再生速度を引き継ぐ (OFF時は毎回デフォルト再生速度) */
    keepPlaybackRate: boolean;
    /**
     * 音量ノーマライズ。ON にすると Web Audio API の DynamicsCompressorNode で
     * 動画間の音量差を平滑化する (静かな動画は持ち上げ、大音量はピークを抑える)。
     */
    volumeNormalize: boolean;
    /** リピート再生 */
    repeat: boolean;
    /** 連続再生の一覧 (検索結果・プレイリスト・フォルダ) の最後まで進んだら、先頭に戻って続ける。repeat とは同時に使わない */
    repeatAll: boolean;
    /**
     * niconicoモード: NNDD-REのニコニコログイン情報を WebContentsView に引き継ぐ
     * ON にすると `persist:niconico` パーティションに NNDD-RE 側 Cookie を注入する
     */
    niconicoInheritLogin: boolean;
    /**
     * コメント一覧の表示方式
     *   - 'tab':    サイドパネル内のタブとして表示 (デフォルト)
     *   - 'window': 浮動パネルとしてビデオ上に表示
     */
    commentListDisplay: 'tab' | 'window';
    /** サイドパネル幅 (px) */
    sidebarWidth: number;
    /**
     * 直前の動画でコメントウィンドウを開いていたか。
     * 次の動画再生時に自動オープンするために使用。
     */
    commentWindowAutoOpen: boolean;
    /** コメントウィンドウの最後のサイズ・位置 */
    commentWindowBounds?: {
      width: number;
      height: number;
      x: number;
      y: number;
    };
    /** プレイヤーウィンドウの最後のサイズ・位置 (音声のみの小さいウィンドウは含まない) */
    windowBounds?: {
      width: number;
      height: number;
      x: number;
      y: number;
      maximized?: boolean;
    };
    /**
     * コメントアート (CA) 保護モード。
     * ONにすると同時刻の CA コメントを専用レイヤーに分離し、
     * 通常コメントと衝突しないようにする。
     */
    commentKeepCA: boolean;
    /** コメント一覧の各列の幅 (px) */
    commentColumnWidths: {
      vposMs: number;
      text: number;
      userId: number;
      date: number;
      no: number;
      mail: number;
    };
    /**
     * コントロールバーのUIサイズ。
     *   - 'small':  現在のサイズ (デフォルト)
     *   - 'normal': 現在の 1.3 倍
     *   - 'large':  現在の 1.5 倍
     */
    controlUiSize: 'small' | 'normal' | 'large';
    /** 動画リンク (sm/nm/so/ss) をNNDD-REプレイヤーで開く */
    openVideoLinkInPlayer: boolean;
    /** 前回の再生位置から続きを再生する (OFF時は常に最初から再生) */
    resumePlayback: boolean;
    /**
     * 投稿者コメントのニコスクリプト (＠ジャンプ) の扱い。
     *   - 'ask' (デフォルト): 別動画へ移る前に確認する (同一動画内の移動は確認なし)
     *   - 'auto': 確認せず移る
     *   - 'off': 実行しない
     */
    jumpCommand: 'ask' | 'auto' | 'off';
    /** 連続再生中は、別の動画への移動も動画内の移動も行わない (元: 本家の「プレイリスト再生中のジャンプ命令を無視する」) */
    ignoreJumpOnPlaylist: boolean;
    /** 投稿者コメントの ＠CM で指定されたニコ割を再生するか (元: 本家の「ユーザーニコ割を再生しない」の逆) */
    nicowariEnabled: boolean;
    /** ニコ割が無いときも、映像の上の表示領域を空けておくか (元: 本家の「Playerのニコ割領域を常に表示」) */
    nicowariAreaAlways: boolean;
    /** コメント一覧で「投稿者のみ」にしたときの文字サイズ (px) */
    ownerCommentFontSize: number;
    /**
     * ウィンドウ表示 (非フルスクリーン) 時、下部コントロールバーを常時表示する。
     * ON (デフォルト) 時は常に表示する。OFF 時はマウス操作なしで一定時間後に自動的にフェードアウトする。
     * フルスクリーン時の自動非表示挙動には影響しない。
     */
    controlsAlwaysVisible: boolean;
    /** 再生画面の下部にコメント投稿欄を表示する (プレイヤーの「コメント投稿」ボタンでも切り替え) */
    showCommentPostBar: boolean;
    /** ローカル再生時、同じフォルダの次の動画を自動で連続再生する (プレイヤーのチェックボックスで切り替え) */
    autoNextFolder: boolean;
    /** 過去ログ (過去コメント) の同時描画件数の上限。0 = 無制限 */
    pastCommentMaxCount: number;
    /** 投稿者フィルター: 投稿者コメントXMLの <ngups> (ワード→置換語) でコメント本文を置き換える (元: 本家の「投稿者フィルターを有効にする」) */
    ngUpEnabled: boolean;
    /**
     * 映像の上でマウスホイールを回したときの動作。
     *   - 'volume' (デフォルト): 音量を変える
     *   - 'seek': 再生位置を移す
     *   - 'off': 何もしない
     */
    wheelAction: 'volume' | 'seek' | 'off';
    /** プレイヤーを、ほかのウィンドウより常に手前に表示する (プレイヤーの 📌 ボタンでも切り替え) */
    alwaysOnTop: boolean;
    /** ストリーミングが途切れたとき、続けて自動でつなぎ直す回数の上限。0 = つなぎ直さない */
    streamRetryCount: number;
    /** 関連動画タブの並び順 (関連動画の連続再生もこの順に進む) */
    relatedSort: RelatedSort;
    /** 動画情報タブの説明文を、HTML のタグを反映せずそのままの文字で表示する */
    plainDescription: boolean;
    /** 許可IDのみ表示: 許可IDのユーザーと投稿者のコメントだけを表示する (元: 本家の「許可IDのみ表示」) */
    permitOnly: boolean;
  };

  /** UI 設定 */
  ui: {
    /** ダーク/ライト */
    theme: 'dark' | 'light';
    /** 画面のフォント (カンマ区切りで複数可)。空なら既定。コメントの描画には使わない (player.commentFontFamily) */
    fontFamily: string;
    /** 画面の文字サイズの倍率 (1 = 標準。範囲は UI_FONT_SCALE) */
    fontScale: number;
    /** 起動時のタブ index */
    initialTab: number;
    /** ウィンドウ位置・サイズ */
    window: {
      width: number;
      height: number;
      x?: number;
      y?: number;
      maximized: boolean;
    };
    /**
     * ライブラリの表示形式
     *   - 'table': 一覧テーブル表示 (デフォルト)
     *   - 'grid':  グリッド表示 (YouTube風サムネイル大)
     */
    libraryViewMode: 'table' | 'grid';
    /**
     * ランキング・検索・マイリスト共通の表示形式 (ライブラリとは独立)
     *   - 'grid': グリッド表示 (デフォルト)
     *   - 'list': リスト表示
     */
    contentViewMode: 'grid' | 'list';
    /** 動画一覧とライブラリの、サムネイルと行の大きさ (1 = 標準。範囲は THUMB_SCALE)。全画面で共有する */
    thumbScale: number;
    /**
     * ランキング・検索・マイリスト・フォロー・履歴の動画をダブルクリックしたときの動作
     *   - 'play' (デフォルト): 再生する
     *   - 'download': DLリストに追加する
     */
    doubleClickAction: 'play' | 'download';
    /** ライブラリタブで動画の一覧を表示するか。false でも、DL済みの判定や再生回数の記録は続ける (元: 本家の「ライブラリを有効にする」) */
    libraryEnabled: boolean;
    /** ライブラリでフォルダを選んだとき、その中のフォルダの動画も表示するか (元: 本家の「動画を全て表示」) */
    libraryIncludeSubfolders: boolean;
    /** ライブラリ一覧の初期ソート列 (renderer の SortCol と同じ値) */
    librarySortCol: 'videoName' | 'time' | 'playCount' | 'pubDate' | 'creationDate';
    /** ライブラリ一覧の初期ソート方向 */
    librarySortDir: 'asc' | 'desc';
    /** マイリストごとの並び順 (キー: マイリストのURL)。未設定のリストは取得順 (元: 本家の「マイリストのソート順を保持」) */
    mylistSort: Record<string, MylistSort>;
  };

  /** 視聴履歴 */
  history: {
    /** ランキング・フォロー中・マイリストの動画カードに再生済みバッジを表示する */
    showWatchedBadge: boolean;
  };

  /** 内蔵HTTPサーバー */
  httpServer: {
    enabled: boolean;
    port: number;
    /** LAN内の他端末からのアクセスを許可 (0.0.0.0バインド)。bindMode が無い設定 (旧バージョン・バックアップ) の互換用 */
    allowExternal: boolean;
    /**
     * 待受範囲。未設定なら allowExternal から導出する (resolveBindMode)。
     * - loopback: このPCのみ (127.0.0.1)
     * - lan: LAN内の他端末にも公開 (0.0.0.0)。同じPCの Tailscale 経由 (100.x.x.x) でも届く
     * - tailscale-node: lan に加えて、RE 専用の独立した Tailscale 端末 (tsnet サイドカー) としても公開する
     */
    bindMode?: HttpBindMode;
    /** 動画ファイルのストリーミング配信を許可 */
    allowVideo: boolean;
    /** マイリスト情報の共有を許可 */
    allowMyList: boolean;
    /** tailscale-node モードの tailnet 上の端末名 (MagicDNS 名になる) */
    nodeHostname: string;
    /** Host ヘッダーとして追加で許可する名前 (`example.lan` / `*.example.lan`)。DNS リバインディング対策の例外 */
    allowedHosts: string[];
    /**
     * 関連アプリ (NNDD・TV版) に認証情報を渡す。
     * ON: TV版へアカウント Cookie を渡す API (/api/tv/accounts*) を許可し、NNDD (nndd-re-cmd://sendLogin) へは確認せずに渡す。
     * OFF: TV版へは渡さず、NNDD へは毎回確認してから渡す。
     * 端末固有の設定。Gist バックアップには含めず、復元でも上書きしない
     */
    shareAccountCookies: boolean;
  };

  /** リモートNNDDサーバー (LANライブラリ参照、本家NNDD互換) */
  remoteNndd: {
    /** リモートNNDD接続を有効にするか */
    enabled: boolean;
    /** リモートNNDDのIPアドレスまたはホスト名 */
    address: string;
    /** リモートNNDDのポート番号 (本家デフォルト: 12300) */
    port: number;
  };

  /** システムトレイ */
  tray: {
    enabled: boolean;
    minimizeToTray: boolean;
  };

  /** 画像キャッシュ (サムネイル・ユーザーアイコン) */
  imageCache: {
    /** キャッシュを有効にするか */
    enabled: boolean;
    /** キャッシュの最大サイズ (MB)。0 = 無制限。上限超過時は古いものから削除。 */
    maxSizeMb: number;
  };

  /** ログレベル: 'standard' = 重要ログのみ, 'verbose' = 全ログ */
  logLevel: 'standard' | 'verbose';

  /** ログファイルの自動ローテーション設定 */
  logRotation: {
    /** 1ファイルあたりの最大サイズ (MB)。超過したら nndd.log.1 にローテート */
    maxSizeMb: number;
    /** 保持する世代数 (nndd.log.1 ～ nndd.log.<N>)。超過分は古いものから削除 */
    maxFiles: number;
  };

  /** 開発者オプション */
  developer: {
    /** 開発者モードを有効にするか */
    enabled: boolean;
    /** API ダンプ保存先 (相対または絶対パス) */
    apiDumpPath?: string;
    /** API ダンプ対象 */
    apiDumpTargets?: Array<'watch' | 'session' | 'comment'>;
  };

  /** ニコニコのマルチアカウント。Cookie は userData/accounts/<id>.json に別保存 */
  accounts: {
    list: Array<{
      id: string;
      nickname: string;
      iconUrl?: string;
      isPremium: boolean;
      email?: string;
      /** base64 encoded encrypted password (safeStorage) */
      passwordEnc?: string;
    }>;
    /** 最後に使ったアカウント (起動時に復元) */
    activeId?: string;
  };

  /**
   * アカウント導入前に作ったローカルデータ (マイリスト・プレイリスト・スケジュール・録画予約) を、
   * 最初にログインしたアカウントへ引き継ぎ済みか
   */
  accountScopeAdopted: boolean;
  /** 後からアカウント別になったコメントNG・ニコ動視聴履歴を、最初にログインしたアカウントへ引き継ぎ済みか */
  accountScopeAdoptedNgHistory: boolean;
  /**
   * 初回起動時の「本家NNDDのデータを移行しますか？」ダイアログの状態。
   * 'pending' は起動時に決める (新規は 'unasked'、既存ユーザーは 'dismissed')
   */
  honkeImportPrompt: 'pending' | 'unasked' | 'dismissed' | 'done';

  /** 旧単一アカウント時代の保存済み認証情報 (safeStorage で暗号化)。accounts へ移行済みなら空 */
  auth: {
    savedEmail?: string;
    /** base64 encoded encrypted password */
    savedPasswordEnc?: string;
  };

  /** GitHub Gist 設定バックアップ・同期 */
  githubSync: GitHubSyncConfig;

  /** Discord Rich Presence */
  discordRpc: DiscordRpcConfig;

  /** Webhook通知 (Discord/Slack自動判定) */
  webhookNotify: WebhookNotifyConfig;

  /** ニコニコ生放送 */
  live: {
    /** 別の番組を開くとき、新しいウィンドウで開くか (false なら既存の生放送ウィンドウで切り替える) */
    allowMultipleWindows: boolean;
    /** コメントリストの表示方式 (side: タブ表示 / window: 浮動ウィンドウ) */
    commentListDisplay: 'side' | 'window';
    /** コメントウィンドウを最前面に表示するか */
    commentWindowOnTop: boolean;
    /** 放送者の移動指示 (別番組へジャンプ) に自動で従うか。false なら案内バナーを出すだけ */
    autoFollowMoveOrder: boolean;
    /** フォロー中の放送者の番組が始まったら OS 通知を出すか */
    followNotify: boolean;
    /** 通知のための確認間隔 (分、最短 1) */
    followNotifyIntervalMin: number;
    /** 生放送を開くとき NCV (ニコ生コメントビューア) も起動するか */
    ncvEnabled: boolean;
    /** NCV 実行ファイルのパス */
    ncvPath: string;
    /** タイムシフト視聴のときも NCV を起動するか */
    ncvTimeshift: boolean;
    /** 生放送を開いてから NCV を起動するまでの待ち時間 (秒、0 で待たない) */
    ncvLaunchDelaySec: number;
    /** コメントウィンドウの位置・サイズ (前回閉じたとき) */
    commentWindowBounds?: { x: number; y: number; width: number; height: number };
  };

  /** 生放送の録画予約 (開始時刻になったら自動で録画を始める。始めたものは削除される) */
  liveRecordReservations: LiveRecordReservation[];

  /** マイリストの自動更新 (未再生の件数の更新だけ。ダウンロードはしない) */
  mylistRenew: {
    /** 'off': しない / 'startup': 起動時だけ / 'interval': 起動時と、一定の間隔ごと */
    mode: 'off' | 'startup' | 'interval';
    /** 更新の間隔 (分、15〜1440)。前回の更新が終わってから数える */
    intervalMin: number;
    /** 1つのマイリストを更新するごとに空ける時間 (秒、1〜600) */
    listDelaySec: number;
  };

  /** 登録チャンネルの新着動画監視 (定期ポーリングしOS通知) */
  channelWatch: {
    enabled: boolean;
    /** ポーリング間隔 (分) */
    intervalMin: number;
  };

  /** アプリ自動更新 */
  update: {
    /**
     * 起動時のアップデート確認方式
     *   - 'ask':    確認してダウンロード・インストールもダイアログで都度尋ねる (デフォルト)
     *   - 'silent': 自動でダウンロードし、次回終了時に自動インストール (通知のみ)
     *   - 'off':    起動時は確認しない
     */
    mode: 'ask' | 'silent' | 'off';
    /**
     * アップデートチャンネル
     *   - 'stable': 正式版のみ (GitHub Releaseのpre-releaseを除外)
     *   - 'beta':   ベータ版 (pre-release) も対象に含める
     */
    channel: 'stable' | 'beta';
  };

  /** 匿名の利用統計 (Aptabase)。同意するまで何も送らない (オプトイン) */
  telemetry: {
    /** 'unknown': 未回答 (起動時に同意ダイアログを出す) / 'granted': 送信する / 'denied': 送信しない */
    consent: 'unknown' | 'granted' | 'denied';
    /** 同意した時点の送信項目の版。送信項目を増やしたら TELEMETRY_CONSENT_VERSION を上げて再確認する */
    consentVersion: number;
    /** 匿名のランダムID (同意した端末ごとに生成。同意を外すと削除。端末同期の対象外) */
    installId: string;
    /** 終了時に送れていなかった操作イベント。次回起動時に送ってから空にする */
    pending: { name: string; props?: Record<string, string | number | boolean> }[];
    /** 設定グループ (settings_xxx) ごとに、最後に送った内容のハッシュ。変わったグループだけ送り直す */
    settingsHash: Record<string, string>;
  };
}

/** 設定の既定値。保存していない項目 (main 側) と、読み込みが終わるまでの表示 (renderer の useConfig) の両方に使う */
export const DEFAULT_CONFIG: NnddConfig = {
  libraryRoot: '',
  systemFolder: { enabled: false, dir: '', adopt: '' },
  maxConcurrentDownloads: 2,
  downloadRetryCount: 3,
  downloadCooldownMs: 0,
  downloadRateLimitMbps: 0,
  ytDlpPath: '',
  useNativeVideoDownloader: true,
  downloadMuxImplementation: 'mediabunny',
  ffmpegPath: '',
  downloadLiveToSubfolder: false,
  downloadEasyComments: false,
  downloadAllComments: false,
  skipCommentsOnAudioOnly: true,
  comment429RetryWaitSec: 185,
  hideWatchHistory: false,
  openLinksInApp: false,
  sensitiveVideoHistoryPolicy: 'ask',
  cacheRoot: '',
  hideSensitiveContents: true,
  searchApi: 'snapshot',
  externalPlayer: { enabled: false, path: '' },
  saveSearchHistory: true,
  saveMyListHistory: true,
  ngServerSync: false,
  player: {
    volume: 1.0,
    streamingMode: 'native',
    defaultQuality: 'highest',
    ngStrength: 'medium',
    showComments: true,
    commentOpacity: 1.0,
    commentShowSeconds: 3,
    commentSizeScale: 1.0,
    commentFontFamily: COMMENT_FONT_FAMILY,
    commentAntiAlias: true,
    commentBold: false,
    commentDropShadow: true,
    commentOutlineIntensity: 'light',
    playbackRate: 1.0,
    keepPlaybackRate: false,
    volumeNormalize: false,
    repeat: false,
    repeatAll: false,
    niconicoInheritLogin: true,
    commentListDisplay: 'tab',
    sidebarWidth: 320,
    commentWindowAutoOpen: false,
    commentKeepCA: true,
    commentColumnWidths: {
      vposMs: 40,
      text: 160,
      userId: 72,
      date: 90,
      no: 28,
      mail: 48
    },
    controlUiSize: 'normal',
    openVideoLinkInPlayer: true,
    resumePlayback: false,
    jumpCommand: 'ask',
    ignoreJumpOnPlaylist: true,
    nicowariEnabled: true,
    nicowariAreaAlways: false,
    ownerCommentFontSize: 12,
    controlsAlwaysVisible: true,
    showCommentPostBar: true,
    autoNextFolder: false,
    pastCommentMaxCount: 0,
    ngUpEnabled: true,
    permitOnly: false,
    wheelAction: 'volume',
    alwaysOnTop: false,
    streamRetryCount: 3,
    relatedSort: { key: 'recommend', desc: true },
    plainDescription: false
  },
  ui: {
    theme: 'dark',
    fontFamily: '',
    fontScale: 1,
    initialTab: 0,
    window: {
      width: 1280,
      height: 800,
      maximized: false
    },
    libraryViewMode: 'table',
    contentViewMode: 'grid',
    thumbScale: 1,
    doubleClickAction: 'play',
    libraryEnabled: true,
    libraryIncludeSubfolders: false,
    librarySortCol: 'pubDate',
    librarySortDir: 'asc',
    mylistSort: {}
  },
  history: {
    showWatchedBadge: true
  },
  httpServer: {
    enabled: false,
    port: 12345,
    allowExternal: false,
    // 既定値を持たせると旧設定 (allowExternal=true) の導出が効かなくなるため undefined にする。
    // キー自体は CONFIG_SET の許可判定 (DEFAULT_CONFIG に存在するキーのみ) のために必要
    bindMode: undefined,
    allowVideo: true,
    allowMyList: true,
    nodeHostname: 'nndd-re',
    allowedHosts: [],
    shareAccountCookies: false
  },
  remoteNndd: {
    enabled: false,
    address: '',
    port: 12300
  },
  tray: {
    enabled: true,
    minimizeToTray: true
  },
  imageCache: {
    enabled: true,
    maxSizeMb: 1000
  },
  logLevel: 'standard',
  logRotation: {
    maxSizeMb: 1,
    maxFiles: 3
  },
  developer: {
    enabled: false,
    apiDumpPath: undefined,
    apiDumpTargets: ['watch']
  },
  accounts: { list: [] },
  accountScopeAdopted: false,
  accountScopeAdoptedNgHistory: false,
  honkeImportPrompt: 'pending',
  auth: {},
  githubSync: {
    profiles: [],
    activeProfileId: null
  },
  discordRpc: {
    enabled: false,
    clientId: '',
    showTitle: true,
    showThumbnail: true,
    showGithubButton: true
  },
  webhookNotify: {
    enabled: false,
    webhookUrl: '',
    notifyOnDownloadComplete: true,
    notifyOnDownloadFail: true
  },
  live: {
    allowMultipleWindows: false,
    commentListDisplay: 'side',
    commentWindowOnTop: true,
    autoFollowMoveOrder: false,
    followNotify: false,
    followNotifyIntervalMin: 5,
    ncvEnabled: false,
    ncvPath: '',
    ncvTimeshift: true,
    ncvLaunchDelaySec: 3
  },
  liveRecordReservations: [],
  mylistRenew: {
    mode: 'off',
    intervalMin: 30,
    listDelaySec: 1
  },
  channelWatch: {
    enabled: false,
    intervalMin: 30
  },
  update: {
    mode: 'ask',
    channel: 'stable'
  },
  telemetry: {
    consent: 'unknown',
    consentVersion: 0,
    installId: '',
    pending: [],
    settingsHash: {}
  }
};

type NestedObject<V> = NonNullable<V> extends readonly unknown[] ? never
  : NonNullable<V> extends object ? NonNullable<V> : never;

/** NnddConfig のドット記法キー ('developer.apiDumpTargets' など) の一覧 */
export type ConfigDotPath<T = NnddConfig> = {
  [K in keyof T & string]: [NestedObject<T[K]>] extends [never]
    ? never
    : `${K}.${(keyof NestedObject<T[K]> & string) | ConfigDotPath<NestedObject<T[K]>>}`;
}[keyof T & string];

/** NnddConfig のトップレベルキー ('libraryRoot' など) */
export type ConfigTopLevelKey = keyof NnddConfig & string;

/** CONFIG_GET / CONFIG_SET で受け付けるキー (トップレベルキーとドット記法キー) */
export type ConfigKey = ConfigTopLevelKey | ConfigDotPath;

/** ドット記法キーが指す値の型。途中のオブジェクトが省略可能なら undefined を含める */
export type ConfigValueAt<T, P extends string> = P extends `${infer K}.${infer Rest}`
  ? K extends keyof T
    ? ConfigValueAt<NonNullable<T[K]>, Rest> | Extract<T[K], undefined>
    : never
  : P extends keyof T
    ? T[P]
    : never;
