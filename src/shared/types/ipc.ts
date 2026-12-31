/**
 * IPC チャネル名定義 (preload <-> main)
 *
 * `nndd:` 名前空間を必ず付けてElectronシステム標準と衝突しないようにする。
 */
export const IpcChannel = {
  // ライブラリ
  LIBRARY_LIST: 'nndd:library:list',
  LIBRARY_LIST_COMMENT_ONLY: 'nndd:library:listCommentOnly',
  LIBRARY_GET: 'nndd:library:get',
  LIBRARY_DELETE: 'nndd:library:delete',
  /** 複数の動画を、コメントなどの付属ファイルごと削除 (ids: number[]) → LibraryDeleteResult */
  LIBRARY_DELETE_MANY: 'nndd:library:deleteMany',
  /** 動画のファイル名・動画ファイル・サムネイルを変更 (VideoEditRequest) → true */
  LIBRARY_VIDEO_EDIT: 'nndd:library:video:edit',
  /** 過去ログを取得し、保存済みのコメントに追記 (PastLogRequest) → PastLogResult。進捗は PAST_COMMENT_FETCH_PROGRESS */
  LIBRARY_PAST_LOG_FETCH: 'nndd:library:pastLog:fetch',
  /** 実行中の過去ログの取得を中止 → 中止対象があったか (boolean) */
  LIBRARY_PAST_LOG_CANCEL: 'nndd:library:pastLog:cancel',
  /** ライブラリをスキャン。LibraryScanOptions → LibraryScanResult。実行中に呼ぶと実行中のスキャンの結果を返す */
  LIBRARY_SCAN: 'nndd:library:scan',
  /** 実行中のスキャンを中断 → 中断対象があったか (boolean) */
  LIBRARY_SCAN_CANCEL: 'nndd:library:scanCancel',
  /** スキャン進捗通知 (main→renderer) → LibraryScanProgress */
  LIBRARY_SCAN_PROGRESS: 'nndd:library:scanProgress',
  LIBRARY_UPDATE_TAGS: 'nndd:library:updateTags',
  LIBRARY_SET_FAVORITE: 'nndd:library:setFavorite',

  // 認証
  AUTH_LOGOUT: 'nndd:auth:logout',
  AUTH_STATUS: 'nndd:auth:status',
  /** ブラウザログインウィンドウを開く。{ ssoProvider?: 'apple'|'google'|'line'|'x'|'facebook' } で該当SSOボタンを自動クリック */
  AUTH_OPEN_LOGIN_WINDOW: 'nndd:auth:openLoginWindow',
  /** メール+パスワード送信 (アプリ内ログイン) */
  AUTH_LOGIN_FORM: 'nndd:auth:loginForm',
  /** 2段階認証コード送信 */
  AUTH_LOGIN_MFA: 'nndd:auth:loginMfa',
  /** メール/パスワードをセキュアストレージに保存 ({ email, password }) */
  AUTH_SAVE_CREDENTIALS: 'nndd:auth:saveCredentials',
  /** 保存済みメール/パスワードを削除 */
  AUTH_CLEAR_CREDENTIALS: 'nndd:auth:clearCredentials',
  /** 保存済みメール/パスワードが存在するか → boolean */
  AUTH_HAS_CREDENTIALS: 'nndd:auth:hasCredentials',
  /** 起動時セッション確認 + 期限切れなら保存済み認証情報で自動再ログイン → AutoReloginResult */
  AUTH_AUTO_RELOGIN: 'nndd:auth:autoRelogin',
  /** 保存済みメールアドレスを返す → string | null */
  AUTH_GET_SAVED_EMAIL: 'nndd:auth:getSavedEmail',
  /** 保存済み認証情報でログイン → FormLoginResult */
  AUTH_LOGIN_WITH_SAVED: 'nndd:auth:loginWithSaved',
  /** セッション期限切れ通知 (main→renderer) */
  AUTH_SESSION_EXPIRED: 'nndd:auth:sessionExpired',
  /** ログイン中に2段階認証コードが必要になった通知 (main→renderer) → { error?: string }。応答は AUTH_LOGIN_MFA の { code } (空文字=フォームを閉じた) か { cancel: true } (ログインをやめる) */
  AUTH_MFA_REQUEST: 'nndd:auth:mfaRequest',

  // アカウント (マルチアカウント)
  /** 登録済みアカウント一覧とアクティブID → AccountsState */
  ACCOUNT_LIST: 'nndd:account:list',
  /** アカウント切替 ({ id }) → { ok, error? } */
  ACCOUNT_SWITCH: 'nndd:account:switch',
  /** アカウント削除 ({ id }) → boolean。Cookie・保存パスワードも破棄 */
  ACCOUNT_REMOVE: 'nndd:account:remove',
  /** アカウント一覧/アクティブ/プロフィール変化通知 (main→renderer) → AccountsState */
  ACCOUNT_CHANGED: 'nndd:account:changed',
  /** アカウントごとのローカルデータ (マイリスト・プレイリスト・スケジュール・録画予約) の件数一覧 → AccountDataEntry[] */
  ACCOUNT_DATA_LIST: 'nndd:account:dataList',
  /** アカウント間でローカルデータを移動・コピー (AccountDataTransferRequest) → AccountDataCounts (移した件数) */
  ACCOUNT_DATA_TRANSFER: 'nndd:account:dataTransfer',

  // メンテナンス検知
  /** 現在のメンテナンス状態を取得 → MaintenanceState */
  MAINTENANCE_GET: 'nndd:maintenance:get',
  /** メンテナンス状態の変化通知 (main→renderer) → MaintenanceState */
  MAINTENANCE_CHANGED: 'nndd:maintenance:changed',

  // ダウンロード
  DOWNLOAD_ENQUEUE: 'nndd:download:enqueue',
  DOWNLOAD_CANCEL: 'nndd:download:cancel',
  DOWNLOAD_CANCEL_ALL: 'nndd:download:cancelAll',
  DOWNLOAD_PAUSE: 'nndd:download:pause',
  DOWNLOAD_RESUME: 'nndd:download:resume',
  DOWNLOAD_PAUSE_ALL: 'nndd:download:pauseAll',
  DOWNLOAD_RESUME_ALL: 'nndd:download:resumeAll',
  MYLIST_AUTO_DOWNLOAD_ALL: 'nndd:mylist:autoDownloadAll',
  DOWNLOAD_LIST: 'nndd:download:list',
  DOWNLOAD_RETRY: 'nndd:download:retry',
  DOWNLOAD_REMOVE: 'nndd:download:remove',
  DOWNLOAD_CLEAR_COMPLETED: 'nndd:download:clearCompleted',
  DOWNLOAD_PROGRESS_EVENT: 'nndd:download:progress', // 通知

  // 検索
  SEARCH_EXECUTE: 'nndd:search:execute',
  SEARCH_SAVED_LIST: 'nndd:search:savedList',
  SEARCH_SAVED_ADD: 'nndd:search:savedAdd',
  SEARCH_SAVED_REMOVE: 'nndd:search:savedRemove',
  /** 保存検索 (フォルダ含む) を別のフォルダへ移動 ({id, parentId: string | null}) → true */
  SEARCH_SAVED_MOVE: 'nndd:search:savedMove',

  // 入力欄の履歴 (検索ワード / マイリストURL)
  INPUT_HISTORY_SEARCH_LIST: 'nndd:inputHistory:searchList',
  INPUT_HISTORY_SEARCH_ADD: 'nndd:inputHistory:searchAdd',
  INPUT_HISTORY_SEARCH_CLEAR: 'nndd:inputHistory:searchClear',
  INPUT_HISTORY_MYLIST_LIST: 'nndd:inputHistory:myListList',
  INPUT_HISTORY_MYLIST_ADD: 'nndd:inputHistory:myListAdd',
  INPUT_HISTORY_MYLIST_CLEAR: 'nndd:inputHistory:myListClear',

  // ランキング
  RANKING_FETCH: 'nndd:ranking:fetch',
  RANKING_GENRES: 'nndd:ranking:genres',

  // マイリスト
  MYLIST_LIST: 'nndd:mylist:list',
  /** 登録中のマイリストの未再生の件数 → Record<myListUrl, number> (0 件・未取得のものは含まない) */
  MYLIST_UNPLAYED: 'nndd:mylist:unplayed',
  /** [event] 未再生の件数が変わった可能性がある (MYLIST_UNPLAYED で取り直す) */
  MYLIST_UNPLAYED_CHANGED: 'nndd:mylist:unplayedChanged',
  MYLIST_GET: 'nndd:mylist:get',
  MYLIST_ADD: 'nndd:mylist:add',
  MYLIST_REMOVE: 'nndd:mylist:remove',
  /** 動画一覧を全ページ取得し直し、中の動画の記録 (未再生の件数の元) を更新 ({url, type}) → MyListItem[] */
  MYLIST_RENEW: 'nndd:mylist:renew',
  /** ログイン済みアカウントのマイリスト一覧を取得 */
  MYLIST_FETCH_ACCOUNT: 'nndd:mylist:fetchAccount',
  /** {url, type} からマイリスト/チャンネル/ユーザー投稿の表示名を取得 → {name: string} | null */
  MYLIST_FETCH_INFO: 'nndd:mylist:fetchInfo',
  /** {url, type, page, pageSize} から動画一覧をページ指定で取得 → {items: MyListItem[], total: number, description?: string} */
  MYLIST_FETCH_PAGE: 'nndd:mylist:fetchPage',
  /** シリーズIDから1ページ分 (100件) の一覧を取得 (プレイヤー用。再生中の動画があるページを探す) */
  SERIES_FETCH: 'nndd:series:fetch',
  /** シリーズIDから全ページ分の一覧を取得 → {name, description, items} */
  SERIES_FETCH_ALL: 'nndd:series:fetchAll',
  /** マイリストの表示名を更新 */
  MYLIST_UPDATE_NAME: 'nndd:mylist:updateName',
  /** マイリストの登録先を変える ({url, newUrl, name}) → 変更後の {url, type}。このアプリの登録だけで、ニコニコ側は変えない */
  MYLIST_UPDATE_SOURCE: 'nndd:mylist:updateSource',
  /** マイリストのカスタムアイコン (絵文字) を更新 */
  MYLIST_UPDATE_ICON: 'nndd:mylist:updateIcon',
  MYLIST_MOVE: 'nndd:mylist:move',
  /** 動画をとりあえずマイリストに追加 → true */
  MYLIST_ADD_VIDEO_DEFLIST: 'nndd:mylist:addVideoDeflist',
  /** ニコニコのアカウントにマイリストを新規作成し、RE にも登録する ({name, isPublic}) → MyList。要ログイン */
  MYLIST_CREATE_SERVER: 'nndd:mylist:createServer',
  /** 自分のマイリストをニコニコ上から削除し、RE の登録も外す ({url}) → true。取り消せない。他人のマイリストはエラー */
  MYLIST_DELETE_SERVER: 'nndd:mylist:deleteServer',
  /** 自分のマイリストのID一覧 → string[]。書き込み(追加・削除・名前変更)できるマイリストの判定に使う */
  MYLIST_OWN_IDS: 'nndd:mylist:ownIds',
  /** 自分のマイリストへ動画を追加 ({url, videoId}) → true。他人のマイリストはエラー */
  MYLIST_SERVER_ADD_ITEM: 'nndd:mylist:serverAddItem',
  /** 自分のマイリストから項目を削除 ({url, itemIds, videoIds?}) → true。他人のマイリストはエラー。itemId は MYLIST_FETCH_PAGE の項目の itemId (動画IDではない)。videoIds は未再生の件数から外す動画 */
  MYLIST_SERVER_REMOVE_ITEM: 'nndd:mylist:serverRemoveItem',
  /** ローカルとニコニコのサーバー側コメントNGを、前回同期時点との3者比較でマージ (削除も伝える)。引数 {force?: boolean} → NgSyncResult */
  NG_SERVER_SYNC: 'nndd:ng:serverSync',
  /** ニコニコのサーバー側コメントNGのうちローカルに無いものを取り込む (削除なし)。→ {pulled, serverCount} */
  NG_SERVER_PULL: 'nndd:ng:serverPull',
  /** あとで見る (サーバー側) の全件取得 → {items: MyListItem[], total: number}。項目に itemId を含む */
  WATCH_LATER_FETCH: 'nndd:watchLater:fetch',
  /** あとで見るから削除 ({itemIds: number[]}) → true。itemId は WATCH_LATER_FETCH の値 (動画IDではない) */
  WATCH_LATER_REMOVE: 'nndd:watchLater:remove',

  // 動画
  VIDEO_GET_WATCH_INFO: 'nndd:video:getWatchInfo',
  VIDEO_GET_COMMENTS: 'nndd:video:getComments',
  VIDEO_POST_COMMENT: 'nndd:video:postComment',
  VIDEO_GET_RELATED: 'nndd:video:getRelated',
  VIDEO_OPEN_PLAYER: 'nndd:video:openPlayer',
  /** 「動画を開く」でユーザーが指定した任意の場所のファイルを再生する */
  VIDEO_OPEN_FILE: 'nndd:video:openFile',
  VIDEO_BUILD_LOCAL_URL: 'nndd:video:buildLocalUrl',
  /** 再生が許可された動画ファイルの容量 (path) → バイト数。許可されていない・読めないときは null */
  VIDEO_FILE_SIZE: 'nndd:video:fileSize',
  VIDEO_GET_STREAM_URL: 'nndd:video:getStreamUrl',
  /** サムネイルホバープレビュー用。常に視聴履歴を残さずにストリームURLを取得する */
  VIDEO_GET_PREVIEW_STREAM_URL: 'nndd:video:getPreviewStreamUrl',
  /** ストリーミング (yt-dlp 経由) の進捗通知 */

  // 履歴
  HISTORY_LIST: 'nndd:history:list',
  HISTORY_ADD: 'nndd:history:add',
  HISTORY_CLEAR: 'nndd:history:clear',
  /** アプリ内履歴を1件削除 (history.id 指定) */
  HISTORY_REMOVE: 'nndd:history:remove',

  // ニコニコ動画本家 視聴履歴
  NICO_HISTORY_LIST: 'nndd:nicoHistory:list',
  /** 本家APIへ差分取得しに行きDBへ反映してから最新件数を返す (履歴タブの手動更新ボタン用) */
  NICO_HISTORY_SYNC: 'nndd:nicoHistory:sync',
  /** 本家APIで視聴履歴を1件削除し、成功したらローカルキャッシュからも消す */
  NICO_HISTORY_REMOVE: 'nndd:nicoHistory:remove',
  /** アプリ内history + ニコ動本家履歴の両方をORで判定するバッチ照合 (再生済みバッジ用) */
  WATCHED_CHECK_BATCH: 'nndd:nicoHistory:watchedCheckBatch',

  // プレイリスト (完全ローカル、サーバー同期なし)
  PLAYLIST_LIST: 'nndd:playlist:list',
  PLAYLIST_CREATE: 'nndd:playlist:create',
  PLAYLIST_RENAME: 'nndd:playlist:rename',
  PLAYLIST_UPDATE_ICON: 'nndd:playlist:updateIcon',
  PLAYLIST_REMOVE: 'nndd:playlist:remove',
  PLAYLIST_GET_ITEMS: 'nndd:playlist:getItems',
  PLAYLIST_ADD_VIDEO: 'nndd:playlist:addVideo',
  PLAYLIST_REMOVE_VIDEO: 'nndd:playlist:removeVideo',
  PLAYLIST_REORDER: 'nndd:playlist:reorder',
  /** プレイリストの動画をすべて外す (id)。同期中ならニコニコ側のマイリストからも外す */
  PLAYLIST_CLEAR: 'nndd:playlist:clear',
  /** 保存先を選ばせて m3u に書き出す (id) → 保存したパス。キャンセルなら null */
  PLAYLIST_EXPORT_M3U: 'nndd:playlist:exportM3u',
  /** m3u を選ばせて、新しいプレイリストとして取り込む → PlaylistM3uImportResult。キャンセルなら null */
  PLAYLIST_IMPORT_M3U: 'nndd:playlist:importM3u',
  /** 同期中のプレイリストを、同期先のニコニコのマイリストごと削除する ({id}) → true。取り消せない。ニコニコ側を先に消し、成功したらプレイリストも消す */
  PLAYLIST_REMOVE_WITH_SERVER: 'nndd:playlist:removeWithServer',
  /** プレイリストのニコニコ同期を ON/OFF ({id, enabled}) → {ok:true, result?: PlaylistSyncResult, error?: string} | {ok:false, reason:'notLoggedIn'|'notSynced'}。ON は同名の非公開マイリストを作成して初回マージ */
  PLAYLIST_SET_SYNC: 'nndd:playlist:setSync',
  /** ニコニコ側に登録キー付きのマイリストがあれば、この PC のプレイリストとして取り込む (別の PC で作ったもの) → {id, name}[]。ローカルで削除・同期解除したものは取り込まない */
  PLAYLIST_ADOPT_SERVER: 'nndd:playlist:adoptServer',
  /** 同期中のプレイリストをニコニコ側マイリストとマージ ({id, force?}) → {ok:true, result: PlaylistSyncResult} | {ok:false, reason} */
  PLAYLIST_SERVER_SYNC: 'nndd:playlist:serverSync',
  /** 動画が登録済みのプレイリストID一覧 (追加メニューのチェック表示用) */
  PLAYLIST_LIST_CONTAINING: 'nndd:playlist:listContaining',

  // 再生位置レジューム
  RESUME_GET: 'nndd:resume:get',
  RESUME_SAVE: 'nndd:resume:save',
  RESUME_CLEAR: 'nndd:resume:clear',
  /** 複数動画IDのレジューム情報をまとめて取得 (VideoCard等でのバッジ表示用) */
  RESUME_LIST_BATCH: 'nndd:resume:listBatch',

  // スケジュール
  SCHEDULE_LIST: 'nndd:schedule:list',
  SCHEDULE_ADD: 'nndd:schedule:add',
  SCHEDULE_UPDATE: 'nndd:schedule:update',
  SCHEDULE_REMOVE: 'nndd:schedule:remove',

  // 設定
  CONFIG_GET: 'nndd:config:get',
  CONFIG_SET: 'nndd:config:set',
  CONFIG_GET_ALL: 'nndd:config:getAll',
  /** テーマの変更通知 (main → 全ウィンドウ): 'dark' | 'light' */
  THEME_CHANGED: 'nndd:config:themeChanged',
  /** 設定の変更通知 (main → 全ウィンドウ): 変更されたキー (ドット区切り) */
  CONFIG_CHANGED: 'nndd:config:changed',

  // ライブラリの DB の場所
  /** → SystemFolderStatus */
  SYSTEM_FOLDER_STATUS: 'nndd:systemFolder:status',
  /** (enabled: boolean) → 取りやめたら false。次の起動から有効になる */
  SYSTEM_FOLDER_SET: 'nndd:systemFolder:set',
  /** (libraryRoot: string) 動画の保存先を変える前に、DB も移せる場所かを確かめる → 取りやめるなら false */
  SYSTEM_FOLDER_PREPARE: 'nndd:systemFolder:prepare',

  // システム
  /** 通常の終了手順を通って、アプリを起動し直す */
  SYS_RELAUNCH: 'nndd:sys:relaunch',
  /** URL、またはアプリが使うフォルダの中のフォルダ・文書 (HTML・ログなど) を OS の既定アプリで開く → エラーの文 (成功なら空) */
  SYS_OPEN_PATH: 'nndd:sys:openPath',
  SYS_CHOOSE_DIRECTORY: 'nndd:sys:chooseDirectory',
  /** ファイル選択ダイアログ (filters?: Electron.FileFilter[]) → string | null */
  SYS_CHOOSE_FILE: 'nndd:sys:chooseFile',
  SYS_GET_VERSION: 'nndd:sys:getVersion',
  SYS_GET_APP_INFO: 'nndd:sys:getAppInfo',

  // NGリスト
  NG_LIST_COMMENT: 'nndd:ng:listComment',
  NG_ADD_COMMENT: 'nndd:ng:addComment',
  NG_REMOVE_COMMENT: 'nndd:ng:removeComment',
  /** コメントNGリストの変更通知 (main → 全ウィンドウ)。受信側は NG_LIST_COMMENT で再取得する */
  NG_COMMENT_CHANGED: 'nndd:ng:commentChanged',
  NG_TAG_CHANGED: 'nndd:ng:tagChanged',
  NG_LIST_TAG: 'nndd:ng:listTag',
  NG_ADD_TAG: 'nndd:ng:addTag',
  NG_REMOVE_TAG: 'nndd:ng:removeTag',
  NG_LIST_UP: 'nndd:ng:listUp',
  NG_ADD_UP: 'nndd:ng:addUp',
  NG_REMOVE_UP: 'nndd:ng:removeUp',

  // コメントローカル読み込み
  COMMENT_READ_LOCAL: 'nndd:comment:readLocal',

  // 過去コメント
  /** 過去コメントをニコニコから取得 (videoId + whenUnixSec + maxCount?) */
  PAST_COMMENT_FETCH: 'nndd:pastComment:fetch',
  /** 過去コメント取得の進捗通知 (main→renderer, msg: string) */
  PAST_COMMENT_FETCH_PROGRESS: 'nndd:pastComment:fetchProgress',
  /** ローカルXMLから日時フィルタして過去コメント取得 (filePath + whenUnixSec) */
  PAST_COMMENT_FETCH_LOCAL: 'nndd:pastComment:fetchLocal',

  // ThumbInfo XML ローカル読み込み (ローカル再生時の動画情報復元)
  THUMB_INFO_XML_READ: 'nndd:info:readLocal',

  // 再生回数カウントアップ (10秒以上再生時)
  VIDEO_INCREMENT_PLAY_COUNT: 'nndd:video:incrementPlayCount',
  VIDEO_DELETE_CACHE: 'nndd:video:deleteCache',

  // ニコニコ市場情報ファイルを開く (存在しない場合は null を返す)
  LIBRARY_OPEN_ICHIBA: 'nndd:library:openIchiba',

  // 接続診断
  DIAG_RUN: 'nndd:diag:run',

  // 生放送 視聴フロー調査 PoC (デバッグ設定から実行)
  LIVE_POC_RUN: 'nndd:live:pocRun',

  // 生放送
  /** 生放送プレイヤーウィンドウを開く (programId) */
  LIVE_OPEN_PLAYER: 'nndd:live:openPlayer',
  /** 生放送プレイヤーから視聴開始を要求 (programId) → LiveStartResult */
  LIVE_START: 'nndd:live:start',
  /** 視聴終了 */
  LIVE_STOP: 'nndd:live:stop',
  /** 再生位置 (vposMs) の周辺のコメントを取得 → LiveCommentRange | null。コメントは LIVE_EVENT で届く */
  LIVE_FETCH_COMMENTS_AROUND: 'nndd:live:fetchCommentsAround',
  /** タイムシフトの予約 → 視聴開始 (programId)。ユーザー確認後にのみ呼ぶ */
  LIVE_TIMESHIFT_ACTIVATE: 'nndd:live:timeshiftActivate',
  /** タイムシフトの予約 (視聴開始はしない) */
  LIVE_TIMESHIFT_RESERVE: 'nndd:live:timeshiftReserve',
  /** タイムシフト予約の解除 (番組ID配列) */
  LIVE_TIMESHIFT_CANCEL: 'nndd:live:timeshiftCancel',
  /** 画質変更 (quality) */
  LIVE_CHANGE_QUALITY: 'nndd:live:changeQuality',
  /** 追っかけ再生 (巻き戻し可能・高遅延) / 通常のライブ視聴 (低遅延) の切り替え (enabled: boolean) */
  LIVE_SET_CHASE_PLAY: 'nndd:live:setChasePlay',
  /** アンケートに回答する (選択肢の 0 始まりインデックス) */
  LIVE_ANSWER_ENQUETE: 'nndd:live:answerEnquete',
  /** コメント投稿 (LivePostCommentRequest) → LivePostCommentResult */
  LIVE_POST_COMMENT: 'nndd:live:postComment',
  /** 録画の開始前の確認 (最初から録画できる番組なら選ばせる)。戻り値は 'fromStart' | 'now' | 'cancel' */
  LIVE_RECORD_ASK: 'nndd:live:recordAsk',
  /** 録画予約の追加 (放送予定の番組を開始時刻に自動録画) */
  LIVE_RECORD_RESERVE: 'nndd:live:recordReserve',
  /** 録画予約の解除 (番組ID) */
  LIVE_RECORD_UNRESERVE: 'nndd:live:recordUnreserve',
  /** 録画予約の一覧 (LiveProgramListResult) */
  LIVE_RECORD_RESERVATIONS: 'nndd:live:recordReservations',
  /** 録画を始めた・放送が終わっていたため、録画予約が一覧から外れた (main → renderer) */
  LIVE_RECORD_RESERVATIONS_CHANGED: 'nndd:live:recordReservationsChanged',
  /** ニコ生ゲーム (akashic) の external.api: HTTP 要求を Cookie 付きで代理送信 → LiveAkashicApiResponse */
  LIVE_AKASHIC_API: 'nndd:live:akashicApi',
  /** フォロー中の番組一覧 ({ status: 'onair' | 'reserved', offset }) → LiveProgramListResult */
  LIVE_LIST_FOLLOWING: 'nndd:live:listFollowing',
  /** 番組検索 (LiveSearchParams) → LiveProgramListResult */
  LIVE_SEARCH: 'nndd:live:search',
  /** 生放送ランキング (LiveRankingParams) → LiveRankingResult */
  LIVE_RANKING: 'nndd:live:ranking',
  /** カテゴリ別の放送中番組 (LiveRecentParams) → LiveProgramListResult */
  LIVE_RECENT: 'nndd:live:recent',
  /** アニメ生放送 (anime.nicovideo.jp/live) の番組一覧 (LiveAnimeParams) → LiveAnimeResult */
  LIVE_ANIME: 'nndd:live:anime',
  /** タイムシフト予約一覧 → LiveProgramListResult */
  LIVE_LIST_TIMESHIFT_RESERVATIONS: 'nndd:live:listTimeshiftReservations',
  /** 生放送のコメントウィンドウ (フロート) を開く / 閉じる (プレイヤーから invoke) */
  LIVE_COMMENT_WINDOW_OPEN: 'nndd:live:commentWindow:open',
  LIVE_COMMENT_WINDOW_CLOSE: 'nndd:live:commentWindow:close',
  /** プレイヤー → コメントウィンドウ (LiveCommentWindowMessage、main が中継) */
  LIVE_COMMENT_WINDOW_PUSH: 'nndd:live:commentWindow:push',
  /** main → プレイヤー (LiveCommentWindowEvent) */
  LIVE_COMMENT_WINDOW_EVENT: 'nndd:live:commentWindow:event',
  /** コメントウィンドウ → main: 準備完了 / シーク要求 (vposMs) / 最前面表示の切替 (boolean) */
  LIVE_COMMENT_WINDOW_READY: 'nndd:live:commentWindow:ready',
  LIVE_COMMENT_WINDOW_SEEK: 'nndd:live:commentWindow:seek',
  LIVE_COMMENT_WINDOW_SET_ON_TOP: 'nndd:live:commentWindow:setOnTop',
  /** main → 生放送プレイヤーへのイベント通知 (LiveEvent) */
  LIVE_EVENT: 'nndd:live:event',

  // HTTPサーバー制御
  HTTPD_START: 'nndd:httpd:start',
  HTTPD_STOP: 'nndd:httpd:stop',
  HTTPD_STATUS: 'nndd:httpd:status',

  // LANライブラリ (本家NNDD互換クライアント)
  LAN_STATUS: 'nndd:lan:status',
  LAN_LIBRARY_LIST: 'nndd:lan:library:list',
  LAN_VIDEO_STREAM: 'nndd:lan:video:stream',

  // Tailscale サイドカー。外部ツールとして取得・更新・削除・ログインを行う
  TAILSCALE_STATUS: 'nndd:tailscale:status',
  TAILSCALE_INSTALL: 'nndd:tailscale:install',
  TAILSCALE_UNINSTALL: 'nndd:tailscale:uninstall',
  TAILSCALE_AUTHKEY_SET: 'nndd:tailscale:authkey:set',
  TAILSCALE_LOGOUT: 'nndd:tailscale:logout',

  // ログ
  LOG_READ: 'nndd:log:read',
  LOG_CLEAR: 'nndd:log:clear',
  LOG_GET_PATH: 'nndd:log:getPath',
  LOG_EXPORT_PREVIEW: 'nndd:log:exportPreview',
  LOG_EXPORT_SEND: 'nndd:log:exportSend',
  LOG_EXPORT_HISTORY: 'nndd:log:exportHistory',
  LOG_EXPORT_SYNC: 'nndd:log:exportSync',
  LOG_EXPORT_DELETE: 'nndd:log:exportDelete',

  /** プレイヤー画面が起動パラメータ (nndd:player:init) を受け取れるようになった通知 (renderer → main) */
  PLAYER_READY: 'nndd:player:ready',

  // niconicoモード WebContentsView制御 (one-way)
  PLAYER_NICONICO_INIT: 'nndd:player:niconico:init',
  PLAYER_NICONICO_RESIZE: 'nndd:player:niconico:resize',
  PLAYER_NICONICO_DESTROY: 'nndd:player:niconico:destroy',
  /** 開く動画の情報 → プレイヤーへ通知 (InitParams) */
  PLAYER_INIT: 'nndd:player:init',
  /** niconicoプレイヤーのフルスクリーン状態変化 → renderer通知 */
  PLAYER_NICONICO_FULLSCREEN: 'nndd:player:niconico:fullscreen',
  /** BrowserWindowのフルスクリーン状態変化 → renderer通知 */
  PLAYER_WINDOW_FULLSCREEN: 'nndd:player:window:fullscreen',
  /**
   * プレイヤーウィンドウの縦幅を指定px増減する (deltaPx: number) → 実際に増減したpx。
   * 全画面・最大化中は変更せず 0 を返す。ユーザーニコ割の帯を動画に被せないために使う
   */
  PLAYER_WINDOW_ADJUST_HEIGHT: 'nndd:player:window:adjustHeight',
  /**
   * 窓が最小化・非表示でも描画とタイマーを止めない (enabled: boolean)。
   * PiP 中、メイン窓を最小化してもコメント合成が止まらないようにするために使う
   */
  PLAYER_WINDOW_KEEP_ACTIVE: 'nndd:player:window:keepActive',

  // 更新
  UPDATE_CHECK: 'nndd:update:check',
  UPDATE_DOWNLOAD: 'nndd:update:download',
  UPDATE_INSTALL: 'nndd:update:install',
  UPDATE_EVENT: 'nndd:update:event',

  // コメントファイル (XML) ビューア (別 BrowserWindow)
  /** ビューアでファイルを開く。args: (絶対パス) */
  COMMENT_XML_OPEN: 'nndd:commentXml:open',
  /** ビューアが、開くよう指定されているファイルを取りに来る → 絶対パス (無ければ null) */
  COMMENT_XML_CURRENT: 'nndd:commentXml:current',
  /** Main→ビューア: 別のファイルを表示する */
  COMMENT_XML_SHOW: 'nndd:commentXml:show',
  /** ファイルの中身を CommentXmlRow[] で返す。args: (絶対パス) */
  COMMENT_XML_READ: 'nndd:commentXml:read',
  /** ドロップされたファイルの文字列を CommentXmlRow[] にする */
  COMMENT_XML_PARSE: 'nndd:commentXml:parse',

  // コメントウィンドウ (別 BrowserWindow)
  /** Player→Main: コメントウィンドウを開く/フォーカス */
  COMMENT_WINDOW_OPEN: 'nndd:comment:window:open',
  /** Player→Main(→Comment): コメント配列をプッシュ */
  COMMENT_WINDOW_PUSH: 'nndd:comment:window:push',
  /** Player→Main(→Comment): 現在再生位置 (秒) */
  COMMENT_WINDOW_TIME: 'nndd:comment:window:time',
  /** Player→Main(→Comment): 映像の上でクリックしたコメントを一覧で選ぶ。args: ({ key }) */
  COMMENT_WINDOW_SELECT: 'nndd:comment:window:select',
  /** Comment→Main(→Player): シーク要求 (秒) */
  COMMENT_WINDOW_SEEK: 'nndd:comment:window:seek',
  /** Main→Comment: 初期化データ */
  COMMENT_WINDOW_INIT: 'nndd:comment:window:init',
  /** Comment→Main: レンダラー側の IPC リスナー登録完了通知 (初期化データ送信のトリガー) */
  COMMENT_WINDOW_READY: 'nndd:comment:window:ready',
  /** Main→Player: コメントウィンドウからのシーク通知 */
  PLAYER_SEEK: 'nndd:player:seek',

  /**
   * Comment→Main(→Player): 過去コメント配列をプッシュ。
   * null を送ると過去コメントモード解除。
   */
  COMMENT_WINDOW_PAST_PUSH: 'nndd:comment:window:past:push',
  /** Main→Player: コメントウィンドウからの過去コメント */
  PLAYER_PAST_COMMENTS: 'nndd:player:pastComments',
  /** Comment→Main(→Player): ローカルのコメントを取り直したので読み直してほしい。args: (videoId, files) */
  COMMENT_WINDOW_REFETCHED: 'nndd:comment:window:refetched',
  /** Main→Player: コメントウィンドウでローカルのコメントを取り直した。args: (videoId, files) */
  PLAYER_COMMENTS_REFETCHED: 'nndd:player:commentsRefetched',

  /**
   * ローカルXMLに対して差分コメント取得・マージ保存。
   * args: (videoId: string, xmlPath: string)
   * returns: { added: number }
   */
  PAST_COMMENT_REFETCH: 'nndd:pastComment:refetch',

  // ストリームキャッシュ管理
  /** キャッシュ情報取得 → { sizeBytes: number; fileCount: number; dir: string } */
  CACHE_INFO: 'nndd:cache:info',
  /** キャッシュ全削除 */
  CACHE_CLEAR: 'nndd:cache:clear',
  /** キャッシュディレクトリ変更 (再起動後に有効) */
  CACHE_SET_DIR: 'nndd:cache:setDir',

  // フォロー中フィード
  /** フォロー中の新着動画取得 → SearchResultItem[] */
  FOLLOW_FEED: 'nndd:follow:feed',
  /** フォロー新着APIエンドポイント候補を全て試してレスポンス確認 (デバッグ用) */
  FOLLOW_PROBE: 'nndd:follow:probe',
  /** フォロー中ユーザー一覧取得 → { id, nickname, iconUrl }[] */
  FOLLOW_USERS: 'nndd:follow:users',
  /** フォロー中チャンネル一覧取得 → { id (ch 接頭辞つき), name, iconUrl }[] */
  FOLLOW_CHANNELS: 'nndd:follow:channels',

  // システム
  /** 内蔵ブラウザウィンドウで URL/ファイルを開く */
  SYS_OPEN_IN_BROWSER: 'nndd:sys:openInBrowser',
  /** クリップボードにあるニコニコ動画の動画URL → string | null (それ以外の内容は渡さない) */
  SYS_CLIPBOARD_VIDEO_URL: 'nndd:sys:clipboardVideoUrl',
  /** 動画保存先ドライブの空き容量 → { freeBytes: number; totalBytes: number } | null */
  SYS_GET_FREE_SPACE: 'nndd:sys:getFreeSpace',

  // ナビゲーション (プレイヤーウィンドウ → メインウィンドウ)
  /** マイリストIDを指定してマイリストタブを開く */
  NAV_MYLIST: 'nndd:nav:mylist',
  /** トレイのメニュー → メインウィンドウのタブを切り替える (MainTab) */
  NAV_OPEN_TAB: 'nndd:tray:openTab',
  /** シリーズIDを指定してマイリストタブ(シリーズ表示)を開く */
  NAV_SERIES: 'nndd:nav:series',
  /** タグ文字列を指定して検索タブでタグ検索を実行する */
  NAV_SEARCH_TAG: 'nndd:nav:searchTag',
  /** キーワード (タグ) を指定して生放送タブで番組検索を実行する */
  NAV_LIVE_SEARCH: 'nndd:nav:liveSearch',
  /** ユーザー情報を指定してフォロー中タブでそのユーザーの投稿動画に絞り込む(フォロー有無問わず) */
  NAV_FOLLOW_USER: 'nndd:nav:followUser',

  /** ユーザーIDからアイコンURL取得 → string | null */
  USER_ICON_FETCH: 'nndd:user:iconFetch',
  /** ユーザーIDからニックネーム・アイコンURLを取得 → { nickname: string; iconUrl: string } | null */
  USER_INFO_FETCH: 'nndd:user:infoFetch',
  /** ユーザーIDから公開マイリスト一覧を取得 → MyList[] */
  USER_MYLISTS_FETCH: 'nndd:user:mylistsFetch',
  /** ユーザーIDから公開シリーズ一覧を取得 → { id: string; title: string; itemsCount: number; thumbnailUrl: string }[] */
  USER_SERIES_FETCH: 'nndd:user:seriesFetch',

  // 画像キャッシュ
  /** 画像URLをImageCacheで取得してローカルURLを返す (url: string) → string */
  IMAGE_FETCH: 'nndd:image:fetch',
  /** キャッシュ使用状況取得 → { sizeBytes: number; fileCount: number; dir: string } */
  IMAGE_CACHE_INFO: 'nndd:imageCache:info',
  /** キャッシュを全削除 → true */
  IMAGE_CACHE_CLEAR: 'nndd:imageCache:clear',
  /** キャッシュ有効/無効設定 (enabled: boolean) → true */
  IMAGE_CACHE_ENABLED_SET: 'nndd:imageCache:enabledSet',
  /** キャッシュ上限サイズ設定 (maxSizeMb: number) → true */
  IMAGE_CACHE_MAX_SIZE_SET: 'nndd:imageCache:maxSizeSet',

  // ライブラリ フォルダ操作
  /** 動画IDの配列を渡してライブラリにDL済みのものだけ返す ({ videoIds: string[] } → string[]) */
  LIBRARY_CHECK_BATCH: 'nndd:library:checkBatch',
  /** ライブラリ配下にフォルダを作成 (folderName: string) → createdPath: string */
  LIBRARY_FOLDER_CREATE: 'nndd:library:folder:create',
  /** フォルダとその配下ファイルを削除 (folderPath: string) → true */
  LIBRARY_FOLDER_DELETE: 'nndd:library:folder:delete',
  /** フォルダ名を変更 ({ path: string, newName: string }) → 変更後のフォルダのパス。同名のフォルダがあるときなどはエラー */
  LIBRARY_FOLDER_RENAME: 'nndd:library:folder:rename',
  /** フォルダを別のフォルダの中へ移動 ({ path: string, targetParent: string | null }) → 移動後のフォルダのパス。null はライブラリの直下 */
  LIBRARY_FOLDER_MOVE: 'nndd:library:folder:move',
  /** ライブラリ配下のサブディレクトリ一覧を返す () → string[] */
  LIBRARY_FOLDER_LIST: 'nndd:library:folder:list',
  /** 今コメント no 配列JSONを読む (filePath: string) → number[] */
  COMMENT_NOW_IDS_READ: 'nndd:comment:nowIds:read',
  /** 投稿者コメントXMLの <ngups> (投稿者フィルター: ワード→置換語) を読む (filePath: string) → NgUpReplacement[] */
  COMMENT_READ_NGUPS: 'nndd:comment:ngups:read',
  /** 動画ファイルを別フォルダへ移動 ({ videoIds: number[], targetFolder: string }) → true */
  LIBRARY_VIDEO_MOVE: 'nndd:library:video:move',
  /** 指定フォルダ内の動画ファイル一覧を名前順で返す (folderPath: string) → string[] */
  LIBRARY_FOLDER_VIDEOS: 'nndd:library:folder:videos',
  /** ニコ割SWFから画像・音声を取り出す (swfPath: string) → NicowariContent */
  LIBRARY_NICOWARI_READ: 'nndd:library:nicowari:read',
  /** ライブラリ内の mp4 を、本家 NNDD で再生できる形に直す (開発者向け)。{ dryRun: boolean } → Mp4RepairResult */
  LIBRARY_REPAIR_MP4: 'nndd:library:repairMp4',
  /** mp4 修復の進捗通知 (main→renderer) → Mp4RepairProgress */
  LIBRARY_REPAIR_MP4_PROGRESS: 'nndd:library:repairMp4Progress',
  /** 実行中の mp4 修復を中断 → 中断対象があったか (boolean) */
  LIBRARY_REPAIR_MP4_CANCEL: 'nndd:library:repairMp4Cancel',

  // 外部ツール (バイナリ管理)
  /** yt-dlp / ffmpeg の検出状態を返す → { ytDlp: BinaryStatus, ffmpeg: BinaryStatus } */
  BINARY_STATUS: 'nndd:binary:status',
  /** yt-dlp を userData/bin にダウンロードする → installPath: string */
  BINARY_INSTALL_YT_DLP: 'nndd:binary:install:yt-dlp',
  /** ffmpeg を userData/bin にダウンロード → installPath: string */
  BINARY_INSTALL_FFMPEG: 'nndd:binary:install:ffmpeg',
  /** ダウンロード進捗イベント (main → renderer) { tool: string; pct: number } */
  BINARY_INSTALL_PROGRESS: 'nndd:binary:install:progress',

  // ウィンドウ制御 (カスタムタイトルバー用)
  WIN_MINIMIZE: 'nndd:win:minimize',
  WIN_MAXIMIZE_TOGGLE: 'nndd:win:maximizeToggle',
  WIN_CLOSE: 'nndd:win:close',
  /** メインウィンドウを初期の大きさで画面の中央に戻す */
  WIN_RESET_BOUNDS: 'nndd:win:resetBounds',
  WIN_IS_MAXIMIZED: 'nndd:win:isMaximized',
  /** Main→Renderer: 最大化状態変化通知 (maximized: boolean) */
  WIN_MAXIMIZE_CHANGED: 'nndd:win:maximizeChanged',

  // GitHub OAuth Device Flow
  /** → GitHubStatus */
  GITHUB_STATUS: 'nndd:github:status',
  /** Device Flow開始 → DeviceFlowStartResult | { error: string } */
  GITHUB_START_DEVICE_FLOW: 'nndd:github:startDeviceFlow',
  /** Main→Renderer: Device Flow進捗通知 → DeviceFlowEvent */
  GITHUB_DEVICE_FLOW_EVENT: 'nndd:github:deviceFlowEvent',
  GITHUB_CANCEL_DEVICE_FLOW: 'nndd:github:cancelDeviceFlow',
  GITHUB_LOGOUT: 'nndd:github:logout',

  // バックアップ・同期 (GitHub Gist)
  /** → SyncProfile[] */
  BACKUP_LIST_PROFILES: 'nndd:backup:listProfiles',
  /** → string | null (自動アップロード対象のアクティブプロファイルID) */
  BACKUP_GET_ACTIVE_PROFILE_ID: 'nndd:backup:getActiveProfileId',
  /** (name: string) → SyncProfile */
  BACKUP_ADD_PROFILE: 'nndd:backup:addProfile',
  /** (id: string, patch: Partial<SyncProfile>) → SyncProfile */
  BACKUP_UPDATE_PROFILE: 'nndd:backup:updateProfile',
  /** (id: string) → void */
  BACKUP_REMOVE_PROFILE: 'nndd:backup:removeProfile',
  /** (id: string | null) → void */
  BACKUP_SET_ACTIVE_PROFILE: 'nndd:backup:setActiveProfile',
  /** (profileId: string, gistId: string) → SyncProfile */
  BACKUP_LINK_EXISTING_GIST: 'nndd:backup:linkExistingGist',
  /** → GistSummary[] (自アプリ作成のGistのみ) */
  BACKUP_LIST_CANDIDATE_GISTS: 'nndd:backup:listCandidateGists',
  /** → SyncProfile[] (GitHub上の未連携Gistから新規インポートされたプロファイル) */
  BACKUP_IMPORT_PROFILES: 'nndd:backup:importProfiles',
  /** (profileId: string) → BackupResult */
  BACKUP_UPLOAD: 'nndd:backup:upload',
  /** (profileId: string) → BackupResult */
  BACKUP_DOWNLOAD: 'nndd:backup:download',
  /** (profileId: string) → BackupPayload | null */
  BACKUP_PREVIEW: 'nndd:backup:preview',
  /** (profileId: string) → GistRevision[] */
  BACKUP_LIST_REVISIONS: 'nndd:backup:listRevisions',
  /** (profileId: string, sha: string) → BackupResult */
  BACKUP_RESTORE_REVISION: 'nndd:backup:restoreRevision',

  // Discord Rich Presence
  /** → { connected: boolean } */
  DISCORD_RPC_STATUS: 'nndd:discordRpc:status',
  /** (DiscordActivityInfo) 動画再生中のPresenceを設定 (send, 返り値なし) */
  DISCORD_RPC_SET_ACTIVITY: 'nndd:discordRpc:setActivity',
  /** Presenceをクリア (send, 返り値なし) */
  DISCORD_RPC_CLEAR_ACTIVITY: 'nndd:discordRpc:clearActivity',

  // 本家NNDDからのインポート
  /** → HonkeImportSource[] 自動検出した本家データの候補 */
  HONKE_DETECT: 'nndd:honke:detect',
  /** (pickedDir: string) → HonkeImportSource | null 手動選択フォルダから本家データを解決 */
  HONKE_RESOLVE: 'nndd:honke:resolve',
  /** (source: HonkeImportSource) → HonkeImportPreview */
  HONKE_PREVIEW: 'nndd:honke:preview',
  /** (selection: HonkeImportSelection) → HonkeImportReport */
  HONKE_APPLY: 'nndd:honke:apply',
  /** main → renderer: HonkeImportProgress */
  HONKE_PROGRESS: 'nndd:honke:progress',

  // 匿名の利用統計 (オプトイン)
  /** → TelemetryState */
  TELEMETRY_GET_STATE: 'nndd:telemetry:getState',
  /** (granted: boolean) → TelemetryState。同意/拒否を保存し、送信の開始/停止を即時反映する */
  TELEMETRY_SET_CONSENT: 'nndd:telemetry:setConsent',
  /** → void。匿名IDを作り直す (同意中のみ) */
  TELEMETRY_RESET_ID: 'nndd:telemetry:resetId',
  /** (TelemetryRendererEvent) → void。許可リスト外のイベントや同意前は何もしない */
  TELEMETRY_TRACK: 'nndd:telemetry:track'
} as const;

export type IpcChannelValue = typeof IpcChannel[keyof typeof IpcChannel];

/** ニコニコ側アカウント (UI 表示用。認証情報は含まない) */
export interface NicoAccount {
  /** ニコニコのユーザーID */
  id: string;
  nickname: string;
  iconUrl?: string;
  isPremium: boolean;
  /** 保存済みパスワードがあるか */
  hasCredentials: boolean;
}

export interface AccountsState {
  accounts: NicoAccount[];
  /** ログイン中 (Cookie 有効) のアクティブアカウント。未ログインなら null */
  activeId: string | null;
}

/** アカウントごとに持つローカルデータの件数 */
export interface AccountDataCounts {
  /** マイリスト・チャンネル・ユーザー・シリーズの登録 (フォルダを含まない) */
  mylist: number;
  playlist: number;
  schedule: number;
  /** 生放送の録画予約 */
  liveReservation: number;
}

/** ローカルデータを持つアカウント。id が空文字なら未ログイン時のデータ */
export interface AccountDataEntry {
  id: string;
  counts: AccountDataCounts;
}

export interface AccountDataTransferRequest {
  from: string;
  /** 登録済みアカウントのID */
  to: string;
  /** move: 移動元から消す / copy: 移動元にも残す */
  mode: 'move' | 'copy';
  kinds: Record<keyof AccountDataCounts, boolean>;
}

export interface AutoReloginResult {
  ok: boolean;
  /** 保存済み認証情報なし — 何もしない */
  noCredentials?: boolean;
  /** 通信できず、ログイン状態を確認できなかった (期限切れとは限らない) */
  unreachable?: boolean;
  error?: string;
}
