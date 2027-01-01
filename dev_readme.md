# NNDD-RE 開発ガイド

TypeScript + React + Electron でニコニコ動画をダウンロード・再生するアプリケーション。このガイドは新機能追加・バグ修正時の指針。

## クイックスタート

```bash
npm install
npm run dev          # 開発実行 (main + renderer HMR)
npm run tc:all      # 型チェック (node + web 両方)
npm run build       # プロダクションビルド
npm run check:ipc   # IpcChannel と ipcMain.handle 登録の突き合わせ
npm run dev:fresh   # 設定・DB・Cookie を一時フォルダへ隔離し、まっさらな状態で起動 (初回起動の確認用)
npm run gen:proto   # proto/nicolive から src/main/nicovideo/live/gen/ を生成
```

---

## アーキテクチャ概観

```
┌─────────────────┐
│  Renderer       │  React 18 + Tailwind
│  (Browser)      │
└────────┬────────┘
         │ IPC (contextBridge)
┌────────▼────────┐
│  Preload        │  node_integration=false 下で contextBridge 経由で API 公開
└────────┬────────┘
         │ ipcMain.handle
┌────────▼────────┐
│  Main           │  Electron main process (Node.js)
│  Process        │  ・API呼び出し ・DB操作 ・ファイルI/O ・外部プロセス
└─────────────────┘
```

### データ保存先

| 用途 | パス |
|---|---|
| SQLite DB | `~/Documents/NNDD-RE/system/library.db` (設定 `systemFolder` が ON なら `<動画の保存先>/system/library.db`。場所は `db/DbLocation.ts` の `resolveDbLocation` が起動時に決め、変わるときは DB を開く前にコピーする。ネットワーク上では WAL を使わない) |
| DL動画 | `~/Documents/NNDD-RE/library/Downloads/` |
| 画像キャッシュ (サムネ・アイコン) | `userData/nndd-cache/image/` (画面にはローカル URL を渡すが、DB・バックアップには `imageOrigin.ts` の `toStorableImageUrl` で元の URL に戻して保存する) |
| 映像ストリームキャッシュ | `userData/nndd-cache/movie/` (設定 `cacheRoot` 時は `<cacheRoot>/cache/movie/`。使えないときは既定の場所) |
| 設定 | `userData/nndd-config.json` (electron-store、`name: 'nndd-config'`)。起動時に、保存済みの設定に無い項目の既定値を補う (`fillConfigDefaults`)。JSON として読めなければ `nndd-config.<時刻>.broken.json` に退避し、既定値で起動して知らせる |
| DLリスト | `userData/download-queue.json` (未完了の項目。`DownloadQueueStore`) |
| Cookie | `userData/accounts/<ユーザーID>.json` (tough-cookie、アカウント別。旧単一アカウント時代は `userData/cookies.json`) |
| ログ | `userData/log/nndd.log` (超過分は `nndd.log.1` 〜 `.N` へローテート。N は設定の保持世代数、既定3) |

---

## メインプロセス（src/main）

### シングルトン・マネージャー

| クラス | 役割 | 初期化 |
|---|---|---|
| `NicoContext` | ニコニコAPI認証 + HTTP クライアント管理 | `main.ts` (`NicoContext.initialize()`、`get()`はstaticシングルトン) |
| `LibraryManager` | DB + 全 DAO (Video/MyList/History 等) 管理 | `main.ts` (`LibraryManager.createDefault(dbLocation)`) |
| `ConfigStore` | 設定値の永続化 | `main.ts` (`getConfigStore()`) |
| `BackupManager` | GitHub Gist バックアップ/同期 | `main.ts` で `new`（`src/main/githubSync/BackupManager.ts`） |
| `TrayManager` | システムトレイ・メニュー管理 | `main.ts` で `new` |
| `AccountManager` | ニコニコのマルチアカウント管理 (アクティブ ID・切り替え) | `main.ts` (`AccountManager.initialize()`、staticシングルトン) |
| `NnddHttpServer` | 内蔵HTTPサーバー | `main.ts` ではなく `ipc/handlers/http.ts` 内で `new`（`httpServer.enabled` またはヘッドレス時に自動起動、`HTTPD_START` でも起動）。`main.ts` は終了時の `shutdownHttpServer()` のみ参照 |
| `PlayerManager` | プレイヤー BrowserWindow 生成・管理 | staticシングルトン (`PlayerManager.get()`)。実際の起動は `ipc/handlers/video.ts` の `VIDEO_OPEN_PLAYER` ハンドラ、`main.ts` では終了時の `closeAll()` のみ参照 |
| `DownloadManager` | 動画 DL キュー・進捗 emit | `main.ts` ではなく `registerIpc.ts` 内で `new` |
| `ScheduleManager` | スケジューラー定期実行 | `main.ts` ではなく `registerIpc.ts` 内で `new` |
| `UpdateManager` | electron-updater ラッパー | `getUpdateManager()` による遅延取得。`main.ts` は起動時の `checkOnStartup()`、`ipc/handlers/system.ts` の update系ハンドラが `check()` / `download()` / `install()` を呼ぶ |

### ニコニコAPI（src/main/nicovideo）

#### 認証・セッション

- **`AuthManager`**: Cookie 取得 → `NicoContext` へ登録
- **`LoginWindow`**: ブラウザウィンドウでログイン・Cookie 抽出
- **`CookieStore`**: tough-cookie で Cookie 永続化。応答の Cookie は、送信時のアカウントの Jar へ保存する (`current()` で控え、`receive()` で戻す)
- **`NicoHttp` のタイムアウト**: 既定は API 30 秒・`getBinary` 120 秒で、本文の受信が終わるまで有効。変えるときは `timeoutMs`、呼び出し側の `signal` で管理するときは `timeoutMs: 0`
- **自動再ログイン**: ログインウィンドウは `runExclusive('login-window')` で同時に 1 つだけ動かす。終わったときに別のアカウントが選ばれていたら、Cookie の保存だけ行いアクティブにはしない。通信できずに確認できなかったときは `unreachable` を返し、`LoginArea` が間隔を延ばしながら (10 秒〜5 分、`online` イベントでも) 確認し直す

#### 動画取得・DL

- **`WatchPageParser`**: watch ページの HTML/JSON 抽出 (動画メタ、低レイヤ)
- **`WatchInfoHandler`**: `WatchPageParser` を使いつつ画像キャッシュ差し替え等の上位処理を行うハンドラ。`ipc/handlers/` から呼ばれる実際の取得口はこちら。取得順は `POST /v4/watch/{id}` + `/v4/watch/lazy/{id}` → 旧 `/api/watch/v3` (`v3_guest`) → watch ページの HTML
  - v4 本体には投稿者・チャンネル・シリーズが無く、lazy から取る。視聴履歴は v4 本体では付かず、lazy を `noSideEffect` なしで呼ぶと付く (v3 は取得だけで付く)
  - セッション切れでも v4 はエラーにならず、`viewer` が無いゲスト扱いの応答を返す
- **`WatchSession`**: `/v1/watch/{id}/access-rights/hls` で session ID 取得。再生 (ストリーミング) 側は `ipc/handlers/video.ts` の `ensureStreamSession()` 経由で使う。ネイティブDLも `VideoDownloader` からセッション取得に使う
- **`VideoDownloader`** (`src/main/nicovideo/video/VideoDownloader.ts`): **既定の動画DL**。`WatchSession` → `M3U8Parser` → `SegmentDownloader` で HLS セグメントを取得・AES-128 復号し、mux して保存する。yt-dlp・FFmpeg 不要
- **`YtDlpDownloader`**: yt-dlp で bestvideo+bestaudio を取得して mux。`useNativeVideoDownloader` が false のときと、ネイティブ失敗時のフォールバック (下記「動画DLの経路」)
- **`MovieCache`**: ストリーミングキャッシュ (`userData/nndd-cache/movie` または `<cacheRoot>/cache/movie`) の管理 (パス解決・キャッシュ確認・削除)
- **`M3U8Parser` / `SegmentDownloader` / `segmentKeys` / `Aes128Decryptor`**: ネイティブDL (`VideoDownloader`) と生放送の録画 (`LiveRecorder` / `LiveDownloader`) が使うHLS処理
- **`MediabunnyMuxer`**: 既定の mux (JS 実装、stream copy、ffmpeg 不要)
- **`FFmpegManager`**: `downloadMuxImplementation` が `ffmpeg` のときの mux

### 動画DL・再生とyt-dlp/FFmpegの関係

yt-dlp・FFmpeg は既定では使わない。外部ツールが要るのは設定で yt-dlp / ffmpeg を選んだときだけ。

**動画DLの経路** (`DownloadManager.downloadVideoWithFallback`、`src/main/downloader/DownloadManager.ts`) は設定で決まる:

- 既定 (`useNativeVideoDownloader: true`、`downloadMuxImplementation: 'mediabunny'`): ネイティブDL + mediabunny mux。yt-dlp・FFmpeg 不要。失敗時はエラーをそのまま出す (yt-dlp へはフォールバックしない)
- `downloadMuxImplementation: 'ffmpeg'`: ネイティブでセグメント取得 → FFmpeg で mux。ネイティブが失敗したら yt-dlp にフォールバックする (この場合のみ)
- `useNativeVideoDownloader: false`: 常に yt-dlp (mux は yt-dlp が行い、FFmpeg バイナリを使う)。トラブル時の緊急回避用
- 音声のみ (`isAudioOnly`) はネイティブ必須。`useNativeVideoDownloader: false` だとエラー
- `commentOnly: true` は動画DLをスキップ (コメントのみ)。コメントを取得できなければジョブの失敗になる (動画と一緒に取るときは、失敗しても動画の保存を続ける)
- どの経路でも `{保存先}.part` に書き、できあがってから置き換える。失敗・中断しても保存済みの動画は残る。中間ファイルは `%TEMP%/nndd-video-dl/{ジョブID}`
- ライブラリの登録は 1 動画につき 1 ファイル。映像のあるファイルを登録済みなら、音声のみの保存では置き換えない (`mediaFilePriority`)。再生回数・登録日は引き継ぐ

- **再生** (`VIDEO_GET_STREAM_URL`): `getConfigStore().get('player').streamingMode` (`'native' | 'hls' | 'niconico'`、デフォルト `native`) に応じて分岐。`native`/`hls` はどちらも `ensureStreamSession()` → `WatchSession.ensure()` で HLS URL を取得し、`native` は hls.js が直接、`hls` は `StreamServer`/`HlsProxy` 経由でプロキシ再生。`niconico` は公式プレイヤーの埋め込み (`WebContentsView`)。**いずれも yt-dlp・FFmpeg 不要**。既にキャッシュ済みファイル (`MovieCache.getCachedPath()`) があれば最優先でそれを再生
- **`BinaryInstaller.ts`** (`src/main/util/BinaryInstaller.ts`): yt-dlp/FFmpeg/ffplay のパス解決・バージョン確認・オンデマンドインストールを一元管理。`userData/bin/` に配置。yt-dlpはGitHub Releases本家、ffmpeg/ffplayは `yt-dlp/FFmpeg-Builds` から取得 (Windowsはwinget優先、macOSのffmpeg自動取得は非対応でbrew案内)。バイナリが見つからない場合、`YtDlpDownloader.findExe()` は `ytDlpPath`設定 → `userData/bin/` → PATH上の `yt-dlp` の順にフォールバックし、最終的に見つからなければDL項目が `FAIL` になるだけでアプリはクラッシュしない

#### コメント

- **`CommentClient`**: V3 API でスレッド/コメント取得
- **`CommentXmlReader`**: XML コメントファイル読み込み
- **`CommentCommandParser`**: `@sm12345` `!jikkyou` コマンド解析

#### 検索・ランキング・マイリスト

- **`SearchClient`**: snapshot API v2 / nvapi (`SearchApiMode`、キーワード・タグ検索)。snapshot につながらない (5xx・タイムアウト・接続失敗) ときは、最初のページに限り nvapi で検索し直して `fellBack: true` を返す。続きのページは renderer が `api: 'nvapi'` を指定する
- **`RankingClient`**: ニコニコ動画本体のランキングページの BFF (`/ranking/genre/{featuredKey}?term=…&responseType=json`) を取得。ジャンルは新体系の `featuredKey`、期間は `RankingTerm` (`hour` / `24h` / `week` / `month` / `total`)
- **`MyListClient`**: nvapi (`/v2/mylists/{id}` 公開マイリスト、`/v1/users/me/mylists` 自分のマイリスト)。取得は `MylistFetcher`、サーバー側プレイリスト同期は `PlaylistServerSync`。プレイリストの m3u の読み書きは `library/PlaylistM3u.ts` (本家取り込みと共通)
- **`FollowFeedClient`**: フォロー情報・新着動画の取得
  - フォロー中チャンネルは nvapi ではなく `public-api.ch.nicovideo.jp/v1/user/followees/channels` から取る。Cookie と `X-Frontend-Id` が必須 (無いと 401 / 400)。`limit` は 100 まで、ページ送りは `offset` (`page` は無視される)。`id` は `ch` なしの数字
- **`ChannelClient`** のサムネイル: 動画一覧ページの HTML には 130x100 の URL しか無いので、末尾に `.M` を付けて 320x180 にする (`src/shared/utils/thumbnailUrl.ts`)。末尾に番号の無い古い動画には中サイズが無い。番号があっても 404 になる動画がまれにあり、`VideoCard` の `onError` で小さい方に戻す
- **コメントXMLの `NNDDRE-CompleteUntil`**: 途中で切れた取得や直近だけの取得で抜けがありうるとき、抜けなくそろっている最後の時刻を XML コメントとして残す。差分取得はそこまで遡り、最後まで取れたら印を消す (`CommentXmlStore`)。ライブラリの「過去ログを取得」は、保存済みの最新より後から遡ってつながったときだけ印を消す
- **Pマーク (プレミアム会員向けの動画)**: 動画カードの右上に出す。判定元は watch ページの `payment.video.isPremium` と一致することを実測した一覧側の値で、検索 (nvapi) とランキングは各項目の `acf68865` (難読化されたキー名で、仕様ではないため変わる可能性あり)、検索 (スナップショット) はタグ「プレミアム限定動画（プレミアム）」。同じ「…（お試し）」タグは無料動画に付くので対象外。マイリスト・フォローの一覧には判定できる値が無く、Pマークは出ない

### DB（src/main/db）

#### スキーマ・クエリ

- **`schema.ts`**: SQL DDL (`CREATE_TABLES`) + `Q` オブジェクト (共通クエリ) + `DB_SCHEMA_VERSION` (現在 `'25'`)
- **`Database.ts`**: better-sqlite3 ラッパー。`migrate(from, to)` が `version` テーブルの値と `DB_SCHEMA_VERSION` を比べて段階的に ALTER / 表の作り直しを行う。列の追加は `addColumn` を使い、失敗は握り潰さない (全体が 1 トランザクションなので巻き戻る)。移行の前に DB の控えを `<DB>.before-migration.bak` に取る (1 世代)
- DB が壊れているなどで開けないときは、`main.ts` の `openLibrary` が `DbLocation.ts` の `askBrokenDb` で「もう一度試す・控えから戻す・新しく始める・終了」を尋ねる (ヘッドレスでは終了する)。開けなかった DB は消さずに `library.db.<時刻>.bak` として残す

#### アカウント別のデータ

マイリスト (`mylist`)・マイリスト入力履歴 (`mylist_history`)・自作プレイリスト (`playlist` / `playlist_sync_dismissed`)・スケジュール (`schedule`)・コメントNG (`ng_list` / `ng_sync_base`)・ニコ動視聴履歴 (`nico_watch_history`) は `account` 列 (ニコニコのユーザーID。未ログインは空文字) を持ち、アカウントごとに分かれる。スキーマ版 18 で `mylist` / `mylist_history` / `playlist` / `playlist_sync_dismissed` / `schedule` に、版 19 で `ng_list` / `nico_watch_history` に追加した (`playlist` 以外は一意制約を `account` 付きに変えるため `Database.rebuildWithAccount` で表を作り直す。`playlist` は `ALTER TABLE` で列だけ足す)。版 20 で `schedule` に `activeSince` (追加・日時変更・再有効化した時刻) を足した。`ScheduleManager` は、これより前の予定時刻を実行し忘れとみなさない。版 21 で、フォルダ名の ID を動画のキーにしていた行を直した (`fixVideoKeys`。パスから ID を取るときは `extractVideoIdFromPath` を使う)。版 22 で、ショート動画 (`ss`) のうちパスをキーにしていた行を直した。版 24 で昔の種類と数字だけの動画ID、版 25 で題名の中の `[sm9]` などをキーにしていた行も、同じように直した。版 23 で `mylist` に `videoIds` (中の動画IDの JSON 配列。全件を取得するまで NULL) を足した。未再生の件数は保存せず、`MyListDao.unplayedCounts` が `videoIds` と視聴履歴 (`history` / `nico_watch_history`) から毎回数える (`unPlayCount` 列は使っていない)。件数が変わりうるときは `LibraryManager.onUnplayedChanged` から `MYLIST_UNPLAYED_CHANGED` を送る。

- DAO の一覧・追加・削除は第1引数に `account` を取る。IPC ハンドラは `AccountManager.key` を渡す。非同期の長い処理 (スケジュール実行、マイリスト一括更新、プレイリストの取り込み) は、開始時点の `account` を控えて渡す。途中で切り替わっても、始めたアカウントの行を更新するため
- `playlist_item` / `playlist_sync_base` は `playlist_id` で結びつくので `account` を持たない。ニコニコ側に触れるプレイリスト操作は、`library.ts` の `assertOwnPlaylist` で今のアカウントのものか確かめる
- バージョン 17 以前 (NG・視聴履歴は 18 以前) のデータは `account=''` になり、最初にログインしたアカウントへ一度だけ引き継ぐ (`registerIpc.ts` の `AccountManager.onActiveChange` → `LibraryManager.adoptUnscopedData`、設定 `accountScopeAdopted` で一回限り。コメントNG・ニコ動視聴履歴は版 19 で後から対象になったため、設定 `accountScopeAdoptedNgHistory` で別に一度だけ引き継ぐ)
- 初回起動時の本家NNDD移行案内: 設定 `honkeImportPrompt` (`pending`/`unasked`/`dismissed`/`done`)。`pending` (既定) なら `registerIpc.ts` が起動時に決める (統計同意が未回答の新規ユーザーは `unasked`、既存ユーザーは `dismissed`)。`App.tsx` が `HONKE_DETECT` で候補があれば `HonkeMigrationPromptDialog` を統計同意ダイアログの後に表示し、「移行する」で設定 > バックアップ・移行へ遷移。`HONKE_APPLY` 成功時に main が `done` にする
- アカウント間の移動・コピーは `LibraryManager.transferAccountData` (DB) と `library.ts` の `ACCOUNT_DATA_TRANSFER` (録画予約は config)。UI は設定 > バックアップ・移行 > アカウントのデータ移動 (`general/AccountDataSection.tsx`)。プレイリストは移動・コピーでニコニコ側との同期を解除する。移動先に同じ URL / 番組 / ID があれば移動先を優先する
- 録画予約 (`liveRecordReservations`) は各予約に `account` を持つ。`LiveRecordScheduler` は今のアカウントの予約だけ実行する
- 切り替えで捨てる基準: `LiveFollowNotifier.seen` と `ChannelWatcher.seenVideoIds` はアカウントごとに持つ。renderer は `useAppStore` の `accounts.activeId` を依存にして読み込み直す
- バックアップ (`BackupManager`) は `accounts` (ユーザーID → マイリスト・スケジュール・プレイリスト・コメントNG) を書き出す。形式 1 のアプリでも読めるよう、従来の `myList` / `schedule` / `playlist` に今のアカウント分を重ねて入れる。復元は `accounts` に入っているアカウント分だけを置き換える。同じ ID のスケジュールは実行の記録 (`lastRun`) を引き継ぐ。書き出す設定は `SYNCABLE_CONFIG_KEYS`、そのうち端末ごとの値と秘密の値は `LOCAL_ONLY_FIELDS` で除き、復元でも今の値を残す。設定の復元後は、起動時にしか読まない項目を `applyConfigToMain` (`src/main/config/applyConfig.ts`)、動いている機能と画面を `applyRestoredConfig` (`handlers/config.ts`) で反映する (トレイ・内蔵HTTPサーバー・`ChannelWatcher` は再起動後)。プレイリストの同期 (`syncKey` / `serverMylistId`) と、プレイリスト・マイリスト・フォルダのアイコンも復元する。視聴履歴は置き換えずに、無いものだけ追加する。自動アップロードは、Gist の最新の版が最後に同期した版 (`lastSyncedRevision`) と違うときと、過去の版を復元したまま (`restoredPastRevision`) のときは、止めて `autoUploadBlocked` に理由を残す。送信中の内容のハッシュは `pendingUploadHash` に残し、応答を受け取れずに終わったときは、次回の自動アップロードの前に Gist の内容と照合して、届いていれば自分の版として記録する (`settlePendingUpload`)。新規作成の応答を受け取れなかったときは、紐付いていない Gist から同じ内容のものを探して紐付ける。アップロード・ダウンロード・復元・取り込みは `runExclusive` で 1 つずつ行う

#### DAO

| DAO | テーブル | メソッド例 |
|---|---|---|
| `VideoDao` | `NNDDREVideo`, `tagstring`, `NNDDREVideo_tag`, `file` | list, getByKey, insertOrUpdate, setTags, delete |
| `MyListDao` | `mylist` | list(account), upsert(account, …), remove(account, url) |
| `HistoryDao` | `history` | list, add, remove, clear, existsBatch |
| `SearchDao` | `saved_search` | list, upsert, move, remove |
| `ScheduleDao` | `schedule` | list(account), upsert(account, …), remove(account, id) |
| `NgListDao` | `ng_list`, `ng_sync_base`, `ng_tag`, `ng_up` | listComment(account), addComment, removeComment, listTags, listUps |
| `InputHistoryDao` | `search_history`, `mylist_history` | listSearch, addSearch, listMyList(account), addMyList |
| `PlaylistDao` | `playlist`, `playlist_item`, `playlist_sync_base`, `playlist_sync_dismissed` | (自作プレイリスト) |
| `ResumeDao` | `resume_position` | (動画ごとの再生位置) |
| `NicoWatchHistoryDao` | `nico_watch_history` | (ニコニコ本家側の視聴履歴) |

各 DAO は `constructor(db: NnddDatabase)` で依存注入。

### ダウンロード

- **`DownloadManager`** (`EventEmitter`): キュー・進捗 emit
  - `enqueue(opts: EnqueueOptions)` (`videoId`・`commentOnly`・`saveDir` など) でキューに追加。同じ動画・種類の項目が未完了なら、追加せずそれを返す (ライブラリには 1 つの動画につき 1 ファイルしか登録できないので、保存先が違っても重複とみなす)。フォルダや動画を移したときは、`relocateFolder` / `relocateVideo` で、まだ始めていない項目の保存先も合わせる
  - 同じ動画を同じフォルダへ書く項目は同時に実行しない
  - 「全て一時停止」は今ある項目を `PAUSED` にする。`PAUSED` が残っている間は、新しい項目も `PAUSED` で追加する。録画は対象外で、常に始まる
  - 一時停止・セグメントの取得失敗・保存先への置き換えの失敗 (`replace`) では一時フォルダを残し、再開・リトライで続きから取得する (`VideoDownloader.discardOtherStream` が、残っているセグメントと同じストリームかを確かめる)。結合の失敗やキャンセルでは消す。タイムシフトも同じ。保存し終えたコメントも取り直さない
  - 自動リトライは `RETRY_DELAYS_SEC` の間隔を空け、削除・非公開 (`VIDEO_DELETED` / `VIDEO_RESTRICTED`) では行わない
  - 未完了の項目は `DownloadQueueStore` が `userData/download-queue.json` に保存し (変更から1秒後と終了時。進捗だけの変化では書かない)、起動時にコンストラクターで戻す。ID を引き継ぐので、一時フォルダの続きから取得できる。実行中だった項目は `WAIT`、`PAUSED` と `FAIL` はそのまま戻し、`SUCCESS`・`CANCELED`・録画は戻さない。戻すときは `change` を出さない (失敗の通知が起動のたびに出るため)。始めるのは `recoverRecordings()`
  - アプリの終了時は `suspendForQuit()` が、実行中の項目を一時停止と同じ方法で止めてから保存する
  - 速度と残り時間は `TransferMeter` が、直近約8秒の受信量と、残りのセグメント数から求める (取得済みで受信しなかったセグメントは数えない)
  - `on('change', item)` / `on('changeAll', list)` を購読して `DOWNLOAD_PROGRESS_EVENT` で renderer へ通知
- **`MyListAutoDownloader`** / **`SeriesAutoDownloader`** / **`FollowUserAutoDownloader`**: マイリスト・シリーズ・フォローユーザーの新着を取得 + enqueue
- **`MylistRenewScheduler`**: 設定 `mylistRenew` に従い `MyListAutoDownloader.renewAll(false, { background: true })` を起動時・一定間隔で実行 (未再生の件数の更新だけ)。手動の一括更新が始まったら譲る
- **`ScheduleManager`**: 曜日・時刻指定のスケジュール実行 (上記3つの自動DLを呼ぶ)。失敗したら実行済みにせず、間隔を空けて最大 5 回やり直す。保存できる内容かは `src/shared/utils/schedule.ts` の `validateSchedule` で、画面と IPC の両方で確かめる
- **`ChannelWatcher`**: チャンネル新着監視 (トレイ通知)

### プレイヤー・カスタムプロトコル

- **`openPlayer` (`ipc/handlers/video.ts`)**: 旧形式の変換・コピーを待つ間に別の動画が開かれたら、前の要求を捨てる。手動で選んだ動画の準備中は、連続再生 (`autoNext`) の要求を無視する
- **`PlayerManager`**: 動画プレイヤー BrowserWindow の生成・管理（既存ウィンドウがあれば再利用して新しい動画パラメータを送る。`hideWatchHistory` が切り替わったときだけ作り直す）
- **`LocalVideoProtocol`**: `nndd-re-local://` の Electron カスタムプロトコルハンドラ (`protocol.handle()`、ローカルファイル再生)。`registerScheme()` で権限を宣言する。`standard` を外すと、このスキームの動画を開いた画面のプロセスが落ちる (Electron 43 で確認)。統計の SDK も同じ API を呼び、後の呼び出しだけが有効になるため、`initTelemetry()` より後に呼ぶ。`protocol.handle()` で実装しているのはこれのみ (外部起動用の `nndd-re-cmd://` は下記 `CmdProtocol.ts`)
- **`StreamServer`**: 通常の Node `http` サーバー (`/hls/proxy` 等)。HLSプロキシ再生 (`streamingMode: 'hls'`) 用
- **`HlsProxy`**: `StreamServer` 上で master/variant m3u8 とセグメントをプロキシするロジック。Cookie を付けて送るので、宛先は https の nicovideo.jp ドメインだけ (`nicoHost.ts`)
- **`HlsSessionInterceptor`**: HLSセッション関連のリクエストインターセプト。ログイン扱い / ゲスト扱い (履歴を残さない) は webContents ごとに持つ (メインウィンドウのプレビューとプレイヤーが同じセッションを使うため)
- **プレイヤーの起動パラメータ**: `PlayerManager` は、画面から `PLAYER_READY` が届くまで `nndd:player:init` を送らずに持っておく。準備中に別の動画を開いたら新しい方で置き換える
- **動画の切り替え (`PlayerApp.tsx`)**: 読み込みの前に `resetVideoState` で前の動画の情報を消す。URL の差し替えは `showSource` で行い、映像に載っている動画の ID (`getLoadedVideoId`) を一緒に更新する。`playInfoRef` は次の動画を開いた時点で変わるので、再生位置の保存には使わない
- **`OpenPlayerParams.originalPath`**: 拡張子と中身が違う旧ファイル (.flv / .swf で中身が MP4) は `localPath` が変換後のキャッシュになる。動画ID・タイトル・フォルダ内の位置は `originalPath` で判断する
- **HLS の復旧**: 復号エラーは `VideoPlayer` が hls.js を作り直す。通信エラーは `onStreamError` で `PlayerApp` に任せ、視聴情報と URL を取り直して同じ位置から再開する (`handleStreamError`)
- **`util/httpRange.ts` / `util/pathInside.ts`**: Range ヘッダーの解釈と「フォルダの配下か」の判定。配信系 (`StreamServer` / `LocalVideoProtocol` / `NnddHttpServer`) とファイル操作はこれを使い、`startsWith` で判定しない
- **`CommentWindowManager`**: コメント別ウィンドウの管理
- **`CommentXmlWindowManager`**: コメントファイル (XML) の中身をそのまま一覧で見るウィンドウ (`comment-xml.html` / `CommentXmlApp.tsx`)。「動画を開く」で `.xml` を指定すると開く
- **`LivePlayerManager`** / **`LiveCommentWindowManager`**: 生放送プレイヤー / コメントリスト浮動ウィンドウ (下記「ニコニコ生放送」)
- **`ExternalPlayer`**: 外部プレイヤー起動
- **`src/main/protocol/CmdProtocol.ts`** (`nndd-re-cmd://`): 外部起動用 (ブラウザ拡張等)。`app.setAsDefaultProtocolClient` で登録。`play/videoId` / `download/videoId` / `mylist/mylistId` / `live/programId` / `liveRecord/programId` / `sendLogin/code[/accountId]` に対応
- **`src/main/protocol/NnddLoginHandoff.ts`** (`sendLogin`): NNDD (AIR版) のログイン画面へ `user_session` を渡す。NNDD が画面を開いている間だけ立てる `127.0.0.1:12301/NNDDLogin` へ POST する (送り先は固定)。最初に `status: started` を送ってコードを確かめ、通らなければ何も表示しない。渡すアカウントは `HandoffAccountPicker` の小さなウィンドウで選んでもらう。`httpServer.shareAccountCookies` (TV版と共通の設定) が ON なら、前回のアカウントか唯一のアカウントを確認なしで渡す。セッション切れなら `AuthManager.getUserSession` がログインし直す (使用中のアカウントは変えない)。未起動の状態から呼ばれたときは、`main.ts` の `handoffOnly` により画面やライブラリを始めず、渡し終えたら終了する

### GitHub同期バックアップ (`src/main/githubSync/`)

- **`BackupManager`**: GitHub Gist を使った設定・データのバックアップ/同期。対象は「アプリ設定・NGリスト・マイリスト・スケジュール・保存検索・プレイリスト・視聴履歴」の7項目で、`SyncProfile.dataScope` ごとにON/OFF選択可能。`auth.*`/`developer.*`/`githubSync.*`（機微情報）や `libraryRoot` 等の端末固有パスは、`SYNCABLE_CONFIG_KEYS` に入れないことで除外。入れた設定のうち、端末ごとの値 (ウィンドウの位置、NCV の場所など) と秘密の値 (Webhook の URL) は `LOCAL_ONLY_FIELDS` で除く。画像の URL は `toPortableImageUrl` でネット上のものだけにし、動画IDの無いローカルファイルの履歴 (`videoId` がファイルのパス) は含めない。`httpServer` のうち公開範囲に関わる項目 (`bindMode` / `allowExternal` / `allowedHosts` / `shareAccountCookies`) も `LOCAL_ONLY_FIELDS` に入れ、復元時は端末の値を保つ
- 認証は GitHub Device Flow（`GitHubLoginArea.tsx` がログインUI、`DeviceFlowModal.tsx` がユーザーコード表示・認証待ちUI、進捗は `GITHUB_DEVICE_FLOW_EVENT` で Main→Renderer 通知）
- 複数の「同期プロファイル」（`ProfileList.tsx`、`ProfileEditor.tsx`）を作成でき、プロファイルごとに1つのGistと紐付け・アクティブ切替が可能。既存Gistへの再連携もサポート
- アップロードは手動または起動時・終了時の自動実行（内容ハッシュ比較で無変更時はスキップ）。ダウンロードは常に手動（ローカルデータを対象スコープについて全置換する破壊的操作のため、UI側で確認ダイアログを出す）
- 関連ファイル: `src/main/githubSync/BackupManager.ts`, `src/renderer/components/settings/BackupSettings.tsx`, `src/renderer/components/settings/githubSync/`（`DeviceFlowModal.tsx`, `GitHubLoginArea.tsx`, `ProfileEditor.tsx`, `ProfileList.tsx`）

### LANライブラリ共有

同一LAN上の他の NNDD/NNDD-RE インスタンスとサーバー/クライアントの表裏関係で連携する:

- **サーバー側**: `NnddHttpServer.ts` が `POST /NNDDServer` で本家NNDD互換のXML API (`GET_VIDEO_ID_LIST` 等) を提供 (`httpServer` 設定で有効化)
- **クライアント側**: `src/main/server/LanLibraryClient.ts` が同じXMLプロトコルで他インスタンスに接続 (`remoteNndd` 設定を使用)
- UI は `src/renderer/components/library/LibraryView.tsx` のサイドバーにある「LANライブラリ」(`LAN_FOLDER` を選択した状態) で、本体は `LanLibraryPane.tsx`、取得は `hooks/library/useLanLibrary.ts`。IPCチャンネルは `LAN_STATUS` / `LAN_LIBRARY_LIST` / `LAN_VIDEO_STREAM`

### ニコニコ生放送 (`src/main/nicovideo/live/`)

放送中・追っかけ再生・タイムシフトの視聴。データの流れ:

```
live.nicovideo.jp/watch/lvXXX の #embedded-data (data-props)
  → site.relive.webSocketUrl (視聴WebSocket)
      送信: startWatching { stream: { quality, protocol:'hls', latency:'low', chasePlay }, room, reconnect }
            keepSeat (seat.keepIntervalSec ごと) / ping への pong
      受信: stream        → HLS の URL + 署名Cookie (stream.cookies)
            messageServer → コメントサーバー (NDGR) の viewUri
            statistics / disconnect / serverTime 等
  → HLS: hls.js で再生 (renderer)
  → コメント: NDGR (protobuf over HTTP) から受信 → niconicomments で描画
```

`reconnect: true` で接続し直すと、`stream` と `messageServer` は送られてこない (2026-12-26 に実際の番組で確認)。そのため、視聴 WebSocket が切れても `NdgrClient` は止めずに使い続ける。視聴・録画の途中でアカウントを切り替えても、再接続は始めたときのアカウント (`CookieStore.current()` を控えたもの) で行う。1 分を超えて切れていたときと、視聴の開始や画質・追っかけ再生の切り替えを頼んで `stream` / `messageServer` をまだ受け取っていないとき、失敗が続いてコメントの受信をやめていたとき (`gaveUp`) は、`reconnect: false` で接続し、両方を受け取り直す

主なファイル:

- **`LiveWatchPage.ts`**: watchページの解析 (`fetchLiveWatchPage`)、視聴できない理由の判定、タイムシフトの予約→視聴開始 (`activateTimeshift`、視聴期限のカウントが始まるので必ずユーザー確認後に呼ぶ)
- **`LiveSession.ts`**: 1番組分の視聴セッション。WebSocket の維持・再接続・画質変更、NDGR の起動、受信内容を `LiveEvent` として renderer へ送る。タイムシフトかどうかは webSocketUrl が `/timeshift` で終わるかで判定
- **`NdgrClient.ts`**: コメントサーバー (NDGR) のクライアント。放送中の受信 (`start`)、過去コメントの全件取得 (`fetchArchive`)、指定時刻の周辺だけの取得 (`fetchBackwardAround`)。通信エラーは最長 35 分まで再試行し、受信していた位置 (`resumeState`) の続きから受け取る。接続時の状態スナップショット (`readSnapshot`) も読み、途中から開いても表示中の運営コメント・アンケート・投稿制限などを反映する (お知らせの一覧には足さない)
- **`LiveChatConverter.ts`**: NDGR の Chat → `NNDDREComment` (位置・サイズ・色・フォント・184 をコマンド文字列に変換)
- **`LiveListClient.ts`**: 番組一覧 (フォロー中・番組検索・ランキング・カテゴリ別・タイムシフト予約)
- **`LiveDownloader.ts`** / **`LiveRecorder.ts`**: タイムシフトの保存と放送中の録画。同じ番組を保存済みなら上書きせず、`[lv123-2]` のように枝番を付ける。保存した生放送のIDの判定は `isSavedLiveId`、番組IDへの変換は `toLiveProgramId` (`src/shared/utils/liveId.ts`)。録画中の通信断は最長30分まで再試行して続け、それでも戻らなければ途中までを保存して `DownloadQueueItem.warning` に残す。配信側でセグメントの通し番号が振り直されたら続きとして保存する (初期化セグメントの変化は、ログと `init-after-*.mp4` に残すだけで、結合には最初のものを使う)。コメントは録画した範囲の分だけを保存する。録画・ダウンロード中の番組は、視聴セッションが奪い合いになるため `LivePlayerManager` が視聴開始を断る。録画中と、予約した番組の開始 1 時間前からは、PC の自動スリープを防ぐ (`src/main/util/SleepBlocker.ts`)
- **`LiveRecordScheduler.ts`**: 録画予約。開始の 3 分前に録画ジョブを積む。アプリを止めている間に終了予定を過ぎていたら、番組ページで状態を確認し、延長して放送中なら録画する
- **`RecordingStore.ts`**: 録画の途中経過 (`recording.json` / `comments.json`)。録画の中間フォルダ (`%TEMP%/nndd-live-dl/{ジョブID}`) に定期的に書き出す。結合の失敗やアプリの終了で保存できなかった録画は消さずに残し、DLリストのリトライか次回起動時 (`DownloadManager.recoverRecordings`) に結合からやり直す
- **`LivePoc.ts`**: 視聴フロー・番組一覧APIの調査用 PoC。設定 > デバッグ から番組ID または URL を指定して実行し、結果をログに出す
- **`src/main/player/LivePlayerManager.ts`**: 生放送プレイヤーウィンドウの管理。ウィンドウごとにメモリ上の専用 partition を使い、HLS の署名Cookieを webRequest でリクエストヘッダーへ付与する。同じ番組は1ウィンドウのみ
- **`src/main/player/LiveCommentWindowManager.ts`**: コメントリストの浮動ウィンドウ。コメントのデータはプレイヤー側が持ち、このクラスは中継だけ行う (プレイヤー → snapshot / append / position → 浮動ウィンドウ)

コメントの protobuf 定義は `proto/nicolive/` (`n-air-app/nicolive-comment-protobuf`、MIT。取得元とコミットは同フォルダの README)。`npm run gen:proto` で `src/main/nicovideo/live/gen/` に TypeScript を生成する (`@bufbuild/protobuf` v2 + buf)。生成物は手で編集しない。

過去コメントの取得方法は番組のコメント数で切り替える (`LiveSession` の `FULL_ARCHIVE_LIMIT` = 1万件):

- 1万件以下: 開いたときに全件をバックグラウンドで取得
- 1万件超: 再生位置の周辺だけ取得し、シーク時や取得済み範囲の端に近づいたときに追加で取得。失敗したときは、次の取得までの間隔を最長 1 分まで延ばしていく

プレイヤーが保持するコメントは 3 万件 (`MAX_LIVE_COMMENTS`) まで。超えたら、放送中は古いものから、タイムシフトは再生位置から遠いものから捨てる。捨てた範囲は取得済みの範囲からも外すので、そこへシークすると取り直す。放送中に巻き戻している間 (追っかけ再生) は、見ている位置の分を押し出さないよう捨てるのを止める。受信後に捨てた生コメントの位置は `droppedBeforeRef` に控え、巻き戻したときに `useLiveAroundFetch` が取り直す

#### 生放送 API の注意点 (調査で分かったこと)

- **NDGR**: `viewUri?at=now` は `ChunkedEntry.next.at` だけを返す。`?at={next.at}` をストリーミングで読むと `segment` / `previous` / `backward` と次の `next` が流れてくる。`at` に過去の unix 秒を渡すと、その時点から遡る `backward` が取れる
- **NDGR の過去コメント**: `backward.segment.uri` の応答は `PackedSegment` 単体 (長さプレフィックス無し)。`next.uri` を辿ると更に古い区間。1ページ約570件
- **HLS の署名Cookie**: `stream.cookies` は CloudFront 署名Cookieがパス別 (playlists / segments/video / segments/audio / keys) に複数来る。URL のパスに合うものだけ送らないと 403。hls.js は withCredentials 無しで取得するため、Chromium の Cookie ストアに入れても送られない → webRequest でヘッダーに付ける
- **番組検索** (`api.cas.nicovideo.jp/v2/search/programs.json`): `X-Frontend-Id: 9` ヘッダー必須、`searchWord` 必須 (空は不可)、`searchTargets` は `keyword` のみ、`limit` は 20 が上限 (超えると `invalid limit`)
- **フォロー中**: 放送中は `/front/api/pages/follow/v1/programs?status=onair`。放送予定はこの API では取れず、`/follow` ページの embedded-data (`followedPrograms.comingsoonProgramListState`) から読む。視聴ページの無い「ニコニコ実況」の枠を除いて返すため、続きの取得には件数ではなく `LiveProgramListResult.nextOffset` を使う
- **ランキング**: 専用 API は無く、`/ranking?type=onair|comingsoon|closed` (closed は `select_date=YYYYMMDD`) の embedded-data から読む
- **カテゴリ別**: `/front/api/pages/recent/v1/programs?tab=…&offset=…&sortOrder=…`。`offset` は件数ではなくページ番号 (1ページ70件)
- **アニメ生放送** (`LiveAnimeClient.ts`、生放送タブの「アニメ」): 専用 API は無く、`anime.nicovideo.jp/live/` の HTML にある `<script id="tktk-module">` の `window.TKTK['live_reserved' | 'live_past' (+ `_regular` / `_ikkyo` / `_tokuban`)]` から読む。ページは放送予定 (`/live/`, `reserved-*.html`) と見逃し配信 (`past*.html`) に分かれる。項目は `s("…")` / `n('…')` / `b('…')` / `d_s('…')` (JST) の呼び出しの並びで、リモートの JS は実行せず正規表現で読む。見逃し配信の項目には開始時刻が無く、`timeshiftExpired` (視聴期限) と視聴数・コメント数だけ付く。未ログインでも全件読める。会員種別: 一覧データにプレミアムのフラグは無く、「【ニコニコプレミアム限定】」はタイトルの文字列で判断している。サイトの案内では、プレミアム会員は見逃し配信を事前予約なしで視聴でき、一般会員はタイムシフト予約が必要。プレミアム判定は nvapi `/v1/users/me` の `isPremium` を優先し、取れなければ `window.TKTK.user` を見る (ログイン中の `TKTK.user` の形式は未確認)
- **コメント描画**: niconicomments の流れコメントは vpos の1秒前に右端から出現する。生放送コメントの vpos は投稿した瞬間なので、流れコメントは +1秒して渡す。遅れて届いたリアルタイムのコメントは出現位置を「今」に寄せる (接続直後にまとめて届く直前区間の分は寄せない)
- **追っかけ再生はプレミアム会員限定**: watchページの `program.isChasePlayEnabled` は会員種別に関係なく `true` になる。一般会員・未ログインで `chasePlay: true` を送ると、公式番組は `NO_PERMISSION`、チャンネル・ユーザー番組は `NO_STREAM_AVAILABLE` で断られる (`chasePlay: false` なら視聴できる)。`LiveSession` は `user.accountType === 'premium'` のときだけ追っかけ再生で要求し、念のため上記エラー時は通常視聴でつなぎ直す。同種の「フラグは会員種別を反映しない」問題は他機能にも起こりうる → 実装前に `nico-account-diff` スキルを参照
- **低遅延 (LL-HLS) と追っかけ再生の切り替え**: 公式プレイヤーは常に `chasePlay: false` で受信する。このとき HLS は LL-HLS (`TARGETDURATION` 3秒、`PART-TARGET` 0.5秒、`PART-HOLD-BACK` 1秒) で、遅延はライブ端から約1〜2秒になる。`chasePlay: true` だと part の無い6秒セグメントの通常 HLS になり、再生位置の工夫では遅延を詰められない (ブラウザより8秒以上遅れる原因だった)。NNDD-RE は放送中は `chasePlay: false` で始め、巻き戻したいときだけ `changeStream` で `chasePlay: true` に切り替え、「最新」で戻す。公式プレイヤーの「通信モード」(`latency: high | low`) は `chasePlay` に影響せず、どちらも LL-HLS のままだった
- **低遅延の hls.js 設定**: `liveSyncDuration` を指定すると `PART-HOLD-BACK` より優先されて遅延が固定されるので、低遅延では指定しない (追っかけ再生の通常 HLS だけ `liveSyncDuration: 8` に詰める)
- **巻き戻しの切り替え** (`LivePlayerApp.tsx` の `rewindToVpos`): 低遅延中のシークバーは、巻き戻せる範囲が無いので番組開始〜現在の仮のバー (`LiveRewindBar.tsx`) にし、5秒以上前へ操作すると追っかけ再生へ切り替える。切り替え直後の新しい Hls は、いったんライブ端付近から再生を始める。その前にシークすると上書きされてライブ端に戻るので、再生を止めたまま (`holdPlaybackRef`) 開始位置への移動が終わるのを待ってからシークし、再生を始める。待つ間は映像・コメントを隠し、つまみを巻き戻し先に留める
- **映像の通信エラー** (`useLiveHls.ts`): hls.js の再試行が尽きたら、間隔を空けて 6 回まで読み込み直す。それでも駄目なら画面に理由と「接続し直す」を出し、押すと `LIVE_START` からやり直す (映像の URL と Cookie も受け取り直す)
- **遅れ表示**: hls.js はライブ時に最新セグメントより数セグメント手前を再生する。遅れはシーク可能範囲の末尾ではなく `hls.liveSyncPosition` を基準に計算する

#### 放送者の操作・番組状態の表示 (コメントサーバーの state / message)

コメントサーバー (NDGR) からは、コメント以外に放送者の操作や番組の状態も届く。`LiveSession` が `LiveEvent` に変換して renderer へ送る。`NicoliveState` は変わった項目だけが入ってくる。

- **アンケート** (`enquete`): 映像の左下に表示 (`LiveOverlays.tsx` の `EnqueteOverlay`)。投票中は選択肢、結果は得票率のバー。左下のパネルから投票できる (視聴 WebSocket へ `{type:"answerEnquete",data:{answer:選択肢の0始まりindex}}` を送る。サーバーからの応答は無い)。開始と結果はお知らせタブにも残る
- **コメント表示レイアウト** (`comment_mode`): `splitTop` はコメントを映像の上半分だけに流す、`background` はコメントを薄く (不透明度 0.4) 表示する。コメント描画領域 (`overlayRef`) のスタイルを切り替えるだけで、描画エンジンは ResizeObserver で追従する
- **コメント投稿制限** (`comment_lock`): 制限中は映像の右下に表示し、番組情報タブにも出す (状態の表示のみ。投稿できるかはサーバーが判定する)
- **タグ更新** (`tag_updated`): 番組情報のタグを差し替える
- **放送者の NG (SSNG)** (`ssng_updated`): ユーザー・ワード・コマンドの追加と削除。削除は id しか届かないので id をキーに renderer のメモリだけで持ち、番組ごとの一時的なものとして扱う (保存しない)。ユーザー自身の NG リストに足して、画面の描画とコメントリスト (浮動ウィンドウ含む) に適用する
- **終了予定** (視聴 WebSocket の `schedule`): 番組情報タブに終了予定時刻と残り時間を出し、延長で値が変わったら追従する
- **移動指示** (`move_order`): 別番組へのジャンプ / URL への移動。映像上部にバナーを出し、お知らせタブにも残す。設定 > 生放送の「放送者の移動指示に自動で従う」が ON のときだけ、待ち時間 (最短 5 秒) の後に自動で移動する (バナーの「中止」で止められる)。自動で移動するのは番組だけで、それ以外の URL はバナーのボタンを押したときだけ開く
- **クリエイターサポート** (`creator_support_goal_status`): 目標名・達成率・達成済みを小さなゲージで映像の右上に出す
- **転送コメント** (`forwarded_chat`): 別番組から転送されたコメント。コメントリストで「転送」の表示を付ける。コラボは画面にも流し、クルーズはリストのみ
- **タイムシフト予約数**: `state.statistics` の `timeshift_reservations`。番組情報とコメントウィンドウのヘッダーに出す

#### ニコ生ゲーム (akashic) とニコ生クルーズ

ニコ生クルーズの「次の行き先を選ぶ投票」と「下部の番組情報 (フォロー星ボタン付き)」は HTML ではなく、**ニコ生ゲーム (akashic) の canvas ゲーム**として描画される。`enquete` / `move_order` は使われない。公式プレイヤーと同じく、公式 CDN のゲームコードをそのまま実行して映像の上に重ねている (クルーズ以外のニコ生ゲームも同じ仕組みで動く見込み)。

**データの流れ**

1. watch ページの embedded-data から `akashic.enabled` と `site.coe.coeContentBaseUrl` を読む (`LiveWatchPage.ts` → `LiveStartResult.akashic`)。ログイン中ならユーザー ID・名前・プレミアムかどうかも渡す
2. 視聴 WebSocket の `akashicMessageServer.viewUri` (mpn) を `AkashicClient` が購読する。形式はコメントサーバーと同じ NDGR で、`NicoliveState.akashic_state` (`epoch` / `join` / `continuation` / `shared`) にゲームの進行イベントが入る。`NdgrClient` の `readSnapshot` で、接続時の状態スナップショット (`backward.snapshot`) も先に読む (途中参加でも進行中のゲームを復元するため)
3. `LiveEvent` の `akashic` で renderer へ送り、`AkashicLayer` が sandbox 付き iframe (`public/akashic/akashic-host.html`。親の CSP を引き継がないよう別文書にしている) の中のホスト (`akashic-host.js`) に postMessage で渡す
4. ホストは公式 CDN のランタイム (`engineFilesV3_13_4_Canvas.js` など) を読み込み、土台のゲーム (`nicocas/5.0.2.0`) を起動する。イベントは `[32, 2, ":akashic", payload]` として注入する。子ゲーム (クルーズなど) は、土台のゲームが `external.coe.startSession` を呼んだときに起動する

**イベントの適用ルール** (ホストの `applyBatch`)

- `epoch` の昇順に適用し、すでに適用した `epoch` 以下は捨てる
- 接続時のスナップショットは `join` + `shared`、以降は `continuation` + `shared` を適用する (`join` は途中参加者向け、`continuation` は参加済みの視聴者向け、`shared` は全員向け)
- 途中参加時は、スナップショットの後に過去分の更新が短時間にまとめて届き、子ゲームが立て続けに入れ替わる。起動中に破棄された子ゲームは起動せずに片付ける

**ホストが用意する plugin** (`external.*`)

- `api`: 投票・フォローの HTTP。iframe → 親 → main (`LIVE_AKASHIC_API`、`AkashicApi.ts`) の順に渡し、ログイン済みの Cookie と `X-Frontend-Id: 9` を付けて送る。宛先は https の `nicovideo.jp` ドメイン、送信元は番組を視聴中のウィンドウに限る (子ゲームごとに使う API が違い、一覧も無いため、パスまでは絞らない)
  - 投票: `POST {voteBaseURL}/v1/services/cruise/programs/{番組ID}/votes`、body `{"id":"0|1"}`。ゲームは締め切り時に1回だけ送る (選択していなければ送らない)
  - フォロー: `POST {followBaseURL}/v1/slowly/follow/user/followees/{ユーザーID}`。成功は 202
- `send`: `nx:open` だけ処理する (http(s) の URL を開く。生放送の URL ならこのアプリのプレイヤーで開く)
- `nico`: フロントエンド情報・番組・アカウント・視聴状態を返す。`coe`: `startSession` / `exitSession`。`ichiba`・`agvSupplement`・`instanceStorage` は何もしないか、メモリ上だけで動く

**安全面**

- ゲームのコードは外部から読み込んだものなので、preload (`window.nndd`) の無い sandbox 付きの iframe で動かし (本番の file:// は `allow-scripts allow-same-origin`。file:// は 1 ファイルごとに別 origin なので親には届かない。開発サーバーは `allow-scripts` だけ)、ホストの文書自身の CSP でスクリプトの読み込み元を `resource.akashic.coe.nicovideo.jp` に絞る
- 子ゲームの URL も同じ配信元のものだけ実行する (公式の `trustedChildOrigin` と同じ)。iframe 実行を求める untrusted なゲームは対応しない
- ゲーム画面が出ている間 (子ゲームの実行中) だけ iframe がマウスを受け取り、それ以外は映像の操作を邪魔しない

**クルーズの仕様 (公式の採取結果、約72秒周期)**

- 投票画面 (「次の行き先を選んでください」→ 締め切りまで5秒のカウントダウン → 結果) → 番組情報パネル (約30秒) の繰り返し。選択肢は2つの番組で、番組のタグが並ぶだけ。結果は整数の %
- 投票・フォローはログインが必要 (未ログインはサーバーが拒否する)
- 土台の `nicocas` の版 (5.0.2.0) は公式 (usecase) も固定値で使っている。公式が更新したら `akashic/akashic-host.js` の `NICOCAS_VERSION` を追従させる

**未確認・未対応**

- ログイン状態での投票・フォローの実送信 (応答の形式、`X-Frontend-Id` 以外のヘッダの要否)
- タイムシフト視聴では表示しない (進行を再現できないため)
- ゲーム側の `platform` (alert など)・`ichiba`・非 local セッション (playlog サーバが必要) は未対応
- 音量は映像の `volume` / `muted` に連動 (公式と同じく最大 0.4 倍)

#### タイムシフト予約と通知

- 番組一覧の各カードに「TS予約」、タイムシフト予約一覧に「予約解除」のボタンがある。予約は `POST /api/v2/programs/{id}/timeshift/reservation` (視聴開始はしない)、解除は `DELETE /api/v2/timeshift/reservations?programIds=lv…` (いずれも live2.nicovideo.jp)。エラーコードは `LiveWatchPage.ts` の `TIMESHIFT_ERROR_MESSAGES` で日本語の文面にする
- フォロー中の放送者の番組開始通知 (`LiveFollowNotifier.ts`): 設定 > 生放送 > 通知で ON にすると、フォロー中 (放送中) の一覧を指定間隔で取得し、まだ見ていない番組を OS 通知する (一覧から一時的に消えて戻った番組は、もう一度通知しない)。最初の取得と未ログイン中は通知しない。一覧は先頭から 2 ページ分 (2 回目は 1 回目の `nextOffset` を指定) まで見る。2 ページ目までで取りきれない分は見えない。どちらかの取得に失敗した回は前回の状態を保ち、通知しない。通知クリックで生放送プレイヤーを開く

#### NCV 連携 (起動)

設定 > 外部ツール・連携 > 外部ツール > NCV (`ExternalToolsSettings.tsx`、`live.ncvEnabled` / `live.ncvPath`) が ON のとき、生放送を開くと `LivePlayerManager.launchNcv` が NCV を起動する。起動は視聴開始後 (`startSession`、タイムシフトかどうかが分かってから) に決め、`live.ncvLaunchDelaySec` 秒 (既定 3、0 で即時) 待ってから行う。タイムシフトは `live.ncvTimeshift` (既定 ON) が OFF なら起動せず、コメントリストも通常の表示方式になる。起動したかは `LiveStartResult.ncvLaunched` で renderer に返し、プレイヤーの URL の `ncv=pending` (RE から起動予定) / `ncv=linked` (NCV から呼ばれた) と合わせてコメントリスト表示を決める。

#### 実機で未確認の点

実際のレスポンスで確かめられていないため、動作確認のときはログ (`LiveSession` / `LiveWatchPage` / `LiveListClient`) を見ること。

- `schedule` の時刻の形式 (ISO 文字列 / 秒 / ミリ秒のどれでも読めるようにしてあるが、実データは未確認)
- `move_order` と `ssng_updated` の中身 (生データをログに出している。SSNG の種別対応は USER → ユーザーID、COMMAND → コマンド、WORD → ワード)
- タイムシフト予約の解除 API の応答形式、一般会員での予約件数制限などのエラーコード (`nico-account-diff` のとおり会員種別による差は未検証)
- タイムシフト予約一覧の `timeshiftSetting` (`status` / `watchLimit` / `endTime`) と `timeshiftTicket.expireTimeMs` の読み方は、プレミアム会員の実通信 (HAR) で確認済み。一般会員での値は未検証 (カードの視聴可否・期限表示は `LiveView.tsx` の `timeshiftStatusOf`。公式の一覧ページの判定を移植したもの)

### 会員種別による機能差

出典: https://premium.nicovideo.jp/payment/premium_detail (公式マーケティングページの要約。**数値は変動するため実装の根拠にはせず、必ず実機で会員種別を分けて検証すること**)

#### ニコニコ動画

| 機能 | 一般会員 | プレミアム会員 |
|---|---|---|
| 最高画質 | 制限あり | 1080p |
| 動画広告 | 表示 | 非表示 |
| バックグラウンド再生 | 非対応 | 対応 |
| サムネイルシーク (シークバーのプレビュー) | 非対応 | 対応 |
| レジューム再生 (続きから再生) | 非対応 | 対応 |
| プレミアム限定動画 | 視聴不可 | 視聴可能 |
| あとで見る / マイリスト登録数 | 少ない (100件等) | 大幅に多い |
| 視聴履歴保持期間 | 短い (30日) | 長い (180日) |
| 同時視聴タブ数 | 制限あり (3タブ) | 無制限 |
| 再生速度上限 | 1.25倍 | 2.0倍 |
| Picture-in-Picture | 非対応 | 対応 |
| 音声のみ再生 | 非対応 | 対応 |

#### ニコニコ生放送

| 機能 | 一般会員 | プレミアム会員 | 備考 |
|---|---|---|---|
| **追っかけ再生 (chasePlay)** | **非対応** | 対応 | **実機で確定済み** (2026-09-27、`account: standard/non` で `chasePlay: true` → `NO_PERMISSION`/`NO_STREAM_AVAILABLE`)。フラグ `isChasePlayEnabled` は会員種別に関係なく `true` |
| 視聴優先度 (満員時) | 入場規制あり | 優先入場 | 未検証 |
| 配信画質上限 | 低い | 高い | 未検証。画質リストは `startWatching` の応答 `availableQualities` で実際に確認するのが確実 |
| タイムシフト予約 | 要予約・件数制限あり | 予約不要な番組が広い・件数制限緩い | 未検証。`activateTimeshift` (予約→視聴開始) は会員種別を問わず呼べる想定だが、番組側の制限は別途あり得る |
| コメント表示色数・位置 | 制限あり | 拡張 | 未検証 |
| 再生速度上限 | 1.25倍 | 2.0倍 | タイムシフト再生時。未検証 |

「未検証」の項目は、この表の記載のみを信じて実装しない。前回と同じ事故になる。

### その他

- **`NnddHttpServer`**: Express サーバー (内蔵, `/api/library`, `/api/mylist`, `/api/video/:id/*`, `/library`, `POST /NNDDServer` 等)。TV版向けの `/api/tv/accounts` と `/api/tv/accounts/:id/cookies` は、アカウントの Cookie を返すため、`httpServer.shareAccountCookies` (既定 OFF) が ON のときだけ応答する (OFF なら 403)。Tailscale 公開は `src/main/server/tailscale/`
- **`TrayManager`**: システムトレイ・メニュー管理
- **`UpdateManager`**: electron-updater
- **`LogFormat.ts`**: ログ引数の整形。printf 形式 (`%s %d …`) に対応するが `util.format` は使わない (オブジェクトが inspect 形式になりマスクが効かなくなるため)
- **`RendererConsole.ts`**: レンダラーの console を main のログへ転送 (`console-message` の details 形式、debug は `log.verbose`)。新しいウィンドウでは直接 `console-message` を購読せずこれを使う
- **`Logger`**: ログファイル出力 (`userData/log/nndd.log`)。ファイルには生のまま書く (マスクしない)。起動ごとに `[INFO][Session] ===== session start =====` の目印行を `markSessionStart()` で書く (single instance lock 取得後。ログクリア時にも書き直す)
- **開発者へのログ送信** (設定 > ログ > 「開発者に送信」): `LogExtract.ts` (起動単位・日時での切り出し、electron 非依存) → `LogMask.ts` (送信時だけ Cookie・トークン・ユーザーID・メールなどを `***` に、ファイル/フォルダのパス (Windows・UNC・主要な POSIX ルート) を拡張子だけ残して `<path>` に) → `maskOptional` (UI のチェックで選ぶ追加マスク: 動画ID・タイトル・サムネ / チャンネルID・名前 / マイリスト・シリーズ・予約の名前。ログの定型書式のみ対象。会員種別 `premium=` はデバッグに必須なのでマスクしない。マスクは**エントリ単位**に掛ける: 「エントリ末尾まで伏せる」規則があるため) → `LogExport.ts` (プレビューを main が保持し、`LOG_EXPORT_SEND` は previewId だけ受けて gzip 送信)。送信先 `LOG_UPLOAD_URL` は `LogExport.ts` の定数で、受け口は別リポジトリ `NNDD-RE_cfworker` (Cloudflare Workers + R2)。URL が空だと送信はエラーになる。IPC は `LOG_EXPORT_PREVIEW` / `LOG_EXPORT_SEND` / `LOG_EXPORT_HISTORY` / `LOG_EXPORT_DELETE`。送信すると Worker が削除トークンを返し、`LogExportHistory.ts` が `userData/log-uploads.json` (ConfigStore には入れない: GitHub 同期で流れるため) に保存する。renderer にはトークンを渡さず、削除は id だけを受けて main がトークンを引く。30日超の履歴は読み込み時に間引く。`LOG_EXPORT_SYNC` (`syncLogExportHistory`) が `POST /upload/check` に履歴のトークンを送り、web 側で消された分・期限切れの分を履歴から外す (通信できないときは何もしない)
- **`LibraryScanner`**: ライブラリディレクトリをスキャン・DB 同期。`folder` を渡すと、そのフォルダの中だけを調べ、DB から外す行もその中に限る
- **`VideoEditor`** (`src/main/library/`): 「動画を編集」の本体 (改名・動画ファイルの差し替え・サムネイルの差し替え)。先に全部を確かめてからファイルを変え、改名は途中で失敗したら元に戻す。取得中の動画は `LIBRARY_VIDEO_EDIT` で断る
- **サムネイルの優先順** (`src/main/library/thumbImage.ts`): `タイトル - [sm…].jpg` (差し替えた画像) → `[ThumbImg].jpeg` (取得した画像)。取り直しで上書きされるのは後者だけなので、差し替えが残る。画面側は `libraryUtils.ts` の `thumbUrls` が `thumbUrl` を見て決める
- **`DiscordRpcManager`** (`src/main/discord/`): Discord Rich Presence。再生中の情報をウィンドウごとに持ち、最後に更新されたものを表示する
- **`WebhookNotifier`** (`src/main/notification/`): Webhook 通知
- **`HonkeImporter`** (`src/main/import/`): 本家 NNDD のデータ取り込み
- **`Telemetry`** (`src/main/telemetry/`): 利用状況の送信 (同意制)
- **`CmdProtocol`**: 上記「プレイヤー・カスタムプロトコル」参照
- **`BinaryInstaller`** (`src/main/util/BinaryInstaller.ts`): yt-dlp/FFmpeg/ffplay のパス管理・オンデマンドインストール (`userData/bin/`)

---

## IPC チャンネル（src/shared/types/ipc.ts）

`IpcChannel` は `enum` ではなく `export const IpcChannel = {...}` というオブジェクトリテラルで全チャンネルをホワイトリスト管理。キーは `LIBRARY_LIST` のようなSCREAMING_SNAKE_CASE、値は必ず `'nndd:namespace:action'` 形式。使用例（実在するチャンネル名で記載）：

### 認証・設定

| チャンネル | 説明 |
|---|---|
| `AUTH_OPEN_LOGIN_WINDOW` | ブラウザログイン |
| `AUTH_LOGIN_FORM` / `AUTH_LOGIN_MFA` / `AUTH_LOGIN_WITH_SAVED` | フォームログイン / 二要素認証 / 保存パスワードでのログイン |
| `AUTH_LOGOUT` | ログアウト |
| `AUTH_STATUS` | ログイン状態取得 |
| `CONFIG_GET` / `CONFIG_SET` / `CONFIG_GET_ALL` | 設定取得・保存・全件取得 (保存は、既定値と型が違う値を拒否する) |
| `SYSTEM_FOLDER_STATUS` / `SYSTEM_FOLDER_SET` / `SYSTEM_FOLDER_PREPARE` | DB を動画の保存先に置く設定の状態・切り替え・保存先を変える前の確認 (`CONFIG_SET` では変えられない) |
| `SYS_RELAUNCH` | 通常の終了手順を通ってアプリを起動し直す |
| `CONFIG_CHANGED` | 設定の変更通知 (main → 全ウィンドウ)。変更されたキーを渡す |

### ダウンロード

| チャンネル | 説明 |
|---|---|
| `DOWNLOAD_ENQUEUE` | DL キューに追加 |
| `DOWNLOAD_CANCEL` | DL キャンセル |
| `DOWNLOAD_LIST` | キュー一覧 |
| `DOWNLOAD_PAUSE` / `DOWNLOAD_RESUME` / `DOWNLOAD_RETRY` / `DOWNLOAD_REMOVE` / `DOWNLOAD_CLEAR_COMPLETED` | 一時停止・再開・再試行・削除・完了分クリア (`*_ALL` の一括版あり) |
| `DOWNLOAD_PROGRESS_EVENT` | 進捗通知 (Main→Renderer) |
| `SYS_CLIPBOARD_VIDEO_URL` | クリップボードにある動画URL (それ以外の内容は渡さない) |

### ライブラリ

| チャンネル | 説明 |
|---|---|
| `LIBRARY_LIST` | 全動画一覧 |
| `LIBRARY_GET` | 個別動画取得 |
| `LIBRARY_DELETE` / `LIBRARY_DELETE_MANY` | 削除 / 複数の削除 |
| `LIBRARY_VIDEO_EDIT` | ファイル名・動画ファイル・サムネイルの変更 |
| `LIBRARY_PAST_LOG_FETCH` / `LIBRARY_PAST_LOG_CANCEL` | 過去ログを取得して保存済みのコメントに追記 / 中止 |
| `LIBRARY_SCAN` | スキャン (`folder` でフォルダを限定) |
| `COMMENT_XML_OPEN` / `COMMENT_XML_SHOW` / `COMMENT_XML_CURRENT` / `COMMENT_XML_READ` / `COMMENT_XML_PARSE` | コメントファイルのビューアを開く / 開いているビューアへファイルの切り替えを通知 / 表示するファイル / 読み込み / ドロップされた中身の解析 |
| `LIBRARY_CHECK_BATCH` | DL済み一括確認 (VideoCardの緑ボタン表示に使用) |

### 検索・ランキング・マイリスト・プレイヤー

| チャンネル | 説明 |
|---|---|
| `SEARCH_EXECUTE` | 検索実行 |
| `RANKING_FETCH` | ランキング取得 |
| `MYLIST_LIST` / `MYLIST_GET` | マイリスト一覧 / 個別取得 |
| `MYLIST_RENEW` | マイリストの新着を再取得 |
| `SERIES_FETCH` / `SERIES_FETCH_ALL` | シリーズの動画一覧。1ページ分 (プレイヤー用) / 全件 (マイリストタブ用) |
| `MYLIST_UNPLAYED` / `MYLIST_UNPLAYED_CHANGED` | 未再生の件数 (URL → 件数) / 変わったことの通知 (main → 全ウィンドウ) |
| `MYLIST_UPDATE_SOURCE` | 登録したマイリストの URL・種別・表示名の変更 |
| `PLAYLIST_CLEAR` / `PLAYLIST_EXPORT_M3U` / `PLAYLIST_IMPORT_M3U` | 自作プレイリストを空にする / m3u の書き出し・取り込み (ファイルの選択も main で行う) |
| `MYLIST_AUTO_DOWNLOAD_ALL` | 全マイリストの新着を自動DL |
| `VIDEO_GET_WATCH_INFO` | watch ページ情報取得 |
| `VIDEO_OPEN_PLAYER` | プレイヤーウィンドウで再生 |
| `VIDEO_GET_STREAM_URL` | ストリーミングURL取得 (`player.streamingMode` に応じて分岐) |
| `VIDEO_GET_COMMENTS` | コメント取得 |
| `VIDEO_FILE_SIZE` | 再生を許可しているファイルの容量 (「接続情報」タブ) |

### GitHub同期・バックアップ

| チャンネル | 説明 |
|---|---|
| `GITHUB_STATUS` / `GITHUB_START_DEVICE_FLOW` / `GITHUB_DEVICE_FLOW_EVENT` / `GITHUB_CANCEL_DEVICE_FLOW` / `GITHUB_LOGOUT` | GitHub Device Flow ログイン・状態確認 |
| `BACKUP_LIST_PROFILES` / `BACKUP_ADD_PROFILE` / `BACKUP_UPDATE_PROFILE` / `BACKUP_REMOVE_PROFILE` / `BACKUP_SET_ACTIVE_PROFILE` | 同期プロファイルのCRUD・切替 |
| `BACKUP_LINK_EXISTING_GIST` / `BACKUP_LIST_CANDIDATE_GISTS` | 既存Gistへの再連携 |
| `BACKUP_LIST_REVISIONS` / `BACKUP_RESTORE_REVISION` | Gist のリビジョン一覧・復元 |
| `BACKUP_UPLOAD` / `BACKUP_DOWNLOAD` / `BACKUP_PREVIEW` | アップロード・ダウンロード（破壊的、要確認）・プレビュー |

### LANライブラリ

| チャンネル | 説明 |
|---|---|
| `LAN_STATUS` | リモートNNDD/NNDD-REへの疎通確認 |
| `LAN_LIBRARY_LIST` | リモートライブラリ一覧取得 |
| `LAN_VIDEO_STREAM` | リモート動画のストリームURL取得 |

### 生放送

| チャンネル | 説明 |
|---|---|
| `LIVE_OPEN_PLAYER` | 生放送プレイヤーを開く (番組ID / URL) |
| `LIVE_START` / `LIVE_STOP` | プレイヤーからの視聴開始・終了 (開始時に `LiveStartResult` を返す) |
| `LIVE_EVENT` | main → プレイヤーへのイベント (`LiveEvent`: ストリーム・コメント・統計・状態など) |
| `LIVE_CHANGE_QUALITY` | 画質変更 |
| `LIVE_TIMESHIFT_ACTIVATE` | タイムシフトの予約 → 視聴開始 (ユーザー確認後のみ) |
| `LIVE_TIMESHIFT_RESERVE` / `LIVE_TIMESHIFT_CANCEL` | タイムシフト予約 (視聴開始しない) / 予約解除 |
| `LIVE_SET_CHASE_PLAY` / `LIVE_ANSWER_ENQUETE` | 追っかけ再生の切り替え / アンケート投票 |
| `LIVE_RECORD_ASK` / `LIVE_RECORD_RESERVE` / `LIVE_RECORD_UNRESERVE` / `LIVE_RECORD_RESERVATIONS` | 生放送の録画 (確認・予約・解除・一覧) |
| `LIVE_AKASHIC_API` | ニコ生ゲームの投票・フォロー HTTP を main 経由で実行 |
| `LIVE_FETCH_COMMENTS_AROUND` | 再生位置の周辺のコメントを取得 (コメント数が多い番組) |
| `LIVE_LIST_FOLLOWING` / `LIVE_SEARCH` / `LIVE_RANKING` / `LIVE_RECENT` / `LIVE_ANIME` / `LIVE_LIST_TIMESHIFT_RESERVATIONS` | 番組一覧 |
| `LIVE_COMMENT_WINDOW_*` | コメントリストの浮動ウィンドウの開閉・中継 |
| `NAV_LIVE_SEARCH` | プレイヤーのタグから生放送タブで番組検索 |
| `LIVE_POC_RUN` | 調査用 PoC の実行 (デバッグ設定) |

---

## Preload（src/preload/index.ts）

`window.nndd` 経由で IPC API 公開 (`IpcChannel` にあるチャンネルだけを通す。preload はサンドボックスで動くので、Node のモジュールは使えない)：

```typescript
// レンダラー側での使用
const videos = await window.nndd.invoke<NNDDREVideo[]>(window.nndd.channels.LIBRARY_LIST);

// リスナー登録 (listener に event は渡らず、データだけが渡る。戻り値は解除関数)
const off = window.nndd.on(
  window.nndd.channels.DOWNLOAD_PROGRESS_EVENT,
  (item: DownloadQueueItem | DownloadQueueItem[]) => { /* handle */ }
);
```

---

## レンダラー（src/renderer）

### メインウィンドウ（App.tsx）

10 タブ構成（`useAppStore.ts` の `MAIN_TABS` で定義。ランキング・検索・フォロー中・生放送・マイリスト・DLリスト・ライブラリ・履歴・統計・設定）。主なもの：

1. **ランキング** (`components/ranking/RankingView.tsx`)
   - 24 ジャンル × 5 期間 (ジャンルは起動時に API から取得。取得できないときは `rankingGenres.ts` の一覧)
   - Zustand: `pendingMylistId` (マイリスト詳細へのナビ)

2. **検索** (`components/search/SearchView.tsx`)
   - キーワード / タグ検索
   - ページネーション。ページ送りと除外の切り替えは、入力欄ではなく結果を取得したときの条件 (`applied`) で行う

3. **マイリスト** (`components/mylist/MyListView.tsx`)
   - 登録マイリスト一覧
   - マイリスト内動画
   - 1ページの件数は `pageSizeOf` (`mylistUtils.ts`) で決める。チャンネルは動画一覧ページの HTML を読むため、サイト側の 20 件固定。投稿日や再生数を取れないので、並び替えも出さない
   - 並び替えと絞り込みは全ページを取得して行う (`useMylistSearch`)。取得に失敗したら自動では取り直さず、表示中のページだけを対象にして「再試行」を出す

4. **フォロー** (`components/follow/FollowView.tsx`)
   - 左上のタブでユーザー (新着動画・投稿動画) とチャンネル (`FollowChannelsPane.tsx`) を切り替える。チャンネル側は初めて開いたときに読み込み、動画は `MYLIST_FETCH_PAGE` (チャンネル種別) で取る
   - ユーザー側の「すべて」は新着 API (`api.feed`) の結果をそのまま出すので、チャンネルの動画も混ざる

- **生放送** (`components/live/LiveView.tsx`)
   - 番組ID・URL の直接入力、フォロー中 (放送中 / 放送予定)・ランキング・カテゴリ・アニメ・検索・タイムシフト予約・録画予約の一覧
   - 一覧の並びは動画一覧と同じ `VirtualizedItemList`

5. **DLリスト** (`components/download/DownloadView.tsx`)
   - キュー・進捗表示

6. **ライブラリ** (`components/library/LibraryView.tsx`)
   - ダウンロード済み動画
   - 検索・フィルター
   - 一覧は、表 (`LibraryTableView`)・グリッド (`LibraryGridView`) とも見えている行だけを描画する。表は前後の空行で高さを確保し、列幅は `table-fixed` で固定する (描画中の行で列幅が変わると、行の高さも変わり続けるため)。列を足すときは幅も指定する
   - 表示から外れた動画は、選択 (`selectedVideoIds`) からも外す
   - `ui.libraryEnabled` が false なら `LibraryPane` を描画せず、一覧も読み込まない。DL済みの判定・再生回数の記録・LAN共有は止めない
   - 右クリックの「すべて取り直す」は `keepFileName` を付けてキューに積む。今のフォルダと名前で保存するので、改名した動画が 2 つに分かれない
   - 表のサムネイルにマウスを乗せたときの拡大は `hooks/library/useThumbPreview.ts`。スクロールで行が入れ替わると `pointerleave` が来ないので、スクロールでも閉じる
   - フォルダだけのスキャンで消えたファイルがあれば、続けて全体をスキャンする (別のフォルダへ移しただけの動画を消すと、再生回数などが失われるため)
   - DL完了による再読み込みは 1.5 秒ごとにまとめる (`useLibraryVideos`)
   - 「LANライブラリ」（`LAN_STATUS`/`LAN_LIBRARY_LIST`/`LAN_VIDEO_STREAM` を利用、リモートNNDD/NNDD-RE参照）はサイドバー選択で `LanLibraryPane.tsx` を表示

7. **履歴** (`components/history/HistoryView.tsx`)
   - 視聴履歴。動画IDの無いローカルファイルは、`videoId` にファイルのパスが入る。ニコニコの動画として扱う操作の前に除くこと

- **統計** (`components/stats/StatsView.tsx`)

8. **設定** (`components/settings/SettingsView.tsx`)
   - 13サブタブ（下記参照）

### コンポーネント

#### common

- **`VideoCard.tsx`**: 動画カード (DL済みバッジ・再生ボタン)
- **`LoginModal.tsx`**: ログイン モーダル
- **`LoginArea.tsx`**: ログイン状態表示エリア
- **`VirtualizedItemList.tsx`**: 仮想スクロールの一覧 (`@tanstack/react-virtual`)。タブを隠したときの 0x0 通知を無視する設定は `virtualizerOptions.ts` にあり、`useVirtualizer` を直接使うときも指定する
- **`OpenVideoDialog.tsx`** / **`MaintenanceBanner.tsx`** / **`ErrorNotice.tsx`**: 動画ID・URL・ローカルファイルを開くダイアログ / メンテナンス告知 / エラー表示
- **`AddToPlaylistMenuItem.tsx`**: プレイリスト追加メニュー項目
- **`ContinuousPlayButton.tsx`** / **`BulkDownloadButton.tsx`**: 連続再生ボタン / 一括DLボタン
- **`SelectableCard.tsx`**: 動画カードをクリックで選択できるようにする枠。選択の状態は `useListSelection` が持つ
- **`ListFooter.tsx`** / **`ThumbScaleSlider.tsx`**: 一覧の下の段 / 表示サイズのスライダー (`ui.thumbScale`。全画面で共通)

#### player

- **`VideoPlayer.tsx`**: hls.js + canvas オーバーレイ
- **`CommentOverlay.tsx`**: コメント描画 (Canvas)
- **`CommentRenderer.ts`**: `@xpadev-net/niconicomments` をラップしたコメント描画
- **`CommentList.tsx`**: コメント一覧表示。「NG表示」の理由は `ngMatch.ts` の `findNg` の結果から作る
  - 映像の上のコメントをクリックすると、`commentKey` (`util/commentKey.ts`) で一覧の行を選ぶ。別ウィンドウには `COMMENT_WINDOW_SELECT` で送る
- **`NicowariBanner.tsx`**: ニコ割 (＠CM) の帯。常に表示する設定のときは、ウィンドウを伸ばさない (保存した大きさが開くたびに伸びるため)。時報を含む実行の判定は `hooks/player/useOwnerCommentCommands.ts`
- **`JumpConfirmDialog.tsx`** / **`JumpCountdown.tsx`**: ＠ジャンプ の確認 / 「確認せず移動」のときの3秒の案内
- **`VideoController.tsx`**: 再生制御（再生/一時停止・音量・画質・倍速）
- **`VideoInfoView.tsx`**: 動画情報（タイトル・説明・統計）
- **`NgListDialog.tsx`**: NGリスト管理ダイアログ
- **`PlayerContextMenu.tsx`**: 映像の、コメントの無い場所の右クリックメニュー
- **`videoInfo/`**: サイドパネルの各タブの中身。「プレイリスト」(`PlaylistTabContent.tsx`) は、一覧から連続再生しているときだけ `PlayerApp` が `playQueue` を渡して表示する。「接続情報」は `ConnectionInfoContent.tsx`
- 全画面中は、その要素の外に出したものが見えない。メニューやダイアログは `util/overlayRoot.ts` の `overlayRoot()` へ出す
- **`LiveRewindBar.tsx`**: 生放送の仮シークバー

#### 生放送 (別エントリ)

- **`LivePlayerApp.tsx`** (`live-player.html`): 生放送プレイヤー。レイアウト・操作バー・コメントリストは通常プレイヤーと共通 (`VideoController` の `live` などのオプション、`CommentList`)。`CommentRenderer` は `addComments` / `setVposProvider` で生放送用に使う
- **`LiveCommentApp.tsx`** (`live-comment.html`): コメントリストの浮動ウィンドウ。通常プレイヤーの `CommentApp` と同じ見た目

#### settings

`SettingsView.tsx` の `SUBTABS` は12個 + 開発者モード限定の「デバッグ」で計13サブタブ。各サブタブの中身:

- **`SettingsView.tsx`**: 設定ハブ
- 全般 (`GeneralSettings.tsx`): ログイン・ライブラリルート・トレイ/ウィンドウ・プライバシー・開発者モード (`general/` 配下の各 Section)
- 表示・検索 (`NicoSettings.tsx`): 起動時タブ・テーマなど
- ダウンロード (`LibrarySettings.tsx` の `DownloadSettings` + `ScheduleSettings.tsx` を `SettingsTabs` で束ねる)
- ライブラリ (`LibrarySettings.tsx` の `LibrarySettings`)
- プレイヤー (`PlayerSettings.tsx`)
- 生放送 (`LiveSettings.tsx`)
- NGコメント (`NgCommentSettings.tsx`)
- 外部ツール・連携 (`IntegrationSettings.tsx`): 外部ツール (`ExternalToolsSettings.tsx`: yt-dlp/FFmpeg/ffplayの検出状態・パス指定・オンデマンドインストール、外部プレイヤー、NCV)・通知/連携 (Discord Rich Presence / Webhook / チャンネル新着監視)・サーバー/LAN (`general/HttpServerSection.tsx`、`TailscaleSidecarSection.tsx`、`general/LanLibrarySection.tsx`)
- バックアップ・移行 (`BackupSettings.tsx`): GitHub Gistバックアップ/同期 (`githubSync/` のコンポーネントを利用)・`HonkeImportSettings.tsx` (本家NNDDからの取り込み)・`general/AccountDataSection.tsx`
- 情報・更新 (`UpdateSettings.tsx`): バージョン・更新チェック・`TelemetrySettings.tsx`
- 接続診断 (`ConnectionDiagnostics.tsx`)
- ログ (`LogViewer.tsx`)
- デバッグ (`DebugSettings.tsx`、開発者モード限定)
- **`settings/githubSync/`**: `DeviceFlowModal.tsx`, `GitHubLoginArea.tsx`, `ProfileEditor.tsx`, `ProfileList.tsx`, `RevisionHistoryModal.tsx`（`BackupSettings.tsx`からimport）

#### その他

各タブの View コンポーネントが `useAppStore`, `useConfig` フック経由で状態・設定を取得。

### Hooks

- **`useConfig.ts`**: 設定値の読み書き。型と既定値は `src/shared/config/nnddConfig.ts` の `NnddConfig` / `DEFAULT_CONFIG` から決まる (画面側に既定値を書かない)。`CONFIG_CHANGED` を受けて、他の画面・ウィンドウでの変更を反映する。「開いたときの初期値」として使い、ウィンドウごとに切り替えられる設定には `{ initialOnly: true }` を指定する
- **`useKeyboardShortcuts.ts`**: プレイヤーのキーバインド管理
- **`useListSelection.ts`**: 一覧の複数選択 (クリック・Ctrl・Shift) と、選択のキー操作 (`useSelectionKeys`)。ランキング・検索・履歴で使う。ライブラリはキー操作だけを使う
- **`useApplyUiFont.ts`**: 画面のフォントと文字サイズ (`ui.fontFamily` / `ui.fontScale`)。px で大きさを決める場所では、`useRemScale` の倍率を掛ける
- **`useSharedUiConfig.ts`**: 多数のカード・行が使う表示の設定を `useAppStore` へ反映する (カードごとに設定を読みに行かないため)
- **`player/usePlaylist.ts`**: 連続再生 (シリーズ / 関連動画 / フォルダ / 検索結果・プレイリスト) と前後スキップ。「プレイリスト」タブの並べ替えは、この中の一覧だけを変える (保存済みのプレイリストは変えない)。再生できない動画を飛ばした回数は、`playing` イベントで実際に再生が始まるまで戻さない (全体リピートで、壊れたファイルを飛ばし続けないため)
- `hooks/library/` / `hooks/live/` / `hooks/mylist/` / `hooks/player/`: 画面ごとの個別フック (例: `useLanLibrary.ts`、`useLiveHls.ts`)

### Store（Zustand）

**`useAppStore.ts`** が全アプリ状態を管理：

```typescript
type AppStore = {
  activeTab: MainTab;
  isLoggedIn: boolean;
  accounts: AccountsState;       // 登録済みアカウントとアクティブID
  pendingMylistId: string | null;  // マイリスト詳細へのナビ用
  pendingSeriesId: string | null;  // シリーズ詳細へのナビ用
  ...
}
```

---

## よくある開発タスク

### 1. 新しい IPC チャンネルを追加

1. `src/shared/types/ipc.ts` の `IpcChannel` オブジェクトリテラルに追加
   ```typescript
   export const IpcChannel = {
     // 既存...
     MY_NEW_CHANNEL: 'nndd:namespace:action',
   } as const;
   ```

2. `src/main/ipc/handlers/` の該当ドメインのファイル (`registerIpc.ts` から各 `register*Handlers` が呼ばれる) に handler 登録
   ```typescript
   ipcMain.handle(IpcChannel.MY_NEW_CHANNEL, async (event, args) => {
     return await myFunction(args);
   });
   ```

3. レンダラーから呼び出し
   ```typescript
   const result = await window.nndd.invoke(
     window.nndd.channels.MY_NEW_CHANNEL,
     { /* args */ }
   );
   ```

4. `npm run check:ipc` で、チャンネル定義と main の登録の突き合わせ (二重登録・未定義キーはエラー)

### 2. 新しい API エンドポイント（ニコニコ）を追加

1. `src/main/nicovideo/` に新 client クラスを作成 or 既存クラスに追加
2. `NicoContext.get().http` で HTTP リクエスト
3. API レスポンスを型定義 (`src/shared/types/` に追加)
4. IPC handler で呼び出し

例：
```typescript
// src/main/nicovideo/example/ExampleClient.ts
export class ExampleClient {
  constructor(private http: NicoHttp) {}
  
  async getExample(id: string): Promise<ExampleData> {
    const res = await this.http.get<ExampleResponse>(
      'https://api.nicovideo.jp/v2/example',
      { params: { id } }
    );
    return this.parseResponse(res);
  }
}

// src/main/ipc/handlers/<domain>.ts
ipcMain.handle(IpcChannel.EXAMPLE_GET, async (event, id) => {
  const client = new ExampleClient(NicoContext.get().http);
  return await client.getExample(id);
});
```

### 3. DB に新しいテーブル・DAO を追加

1. `src/main/db/schema.ts` に DDL を追加
   ```typescript
   const CREATE_TABLE_EXAMPLE = `
     CREATE TABLE IF NOT EXISTS examples (
       id TEXT PRIMARY KEY,
       name TEXT NOT NULL,
       created_at DATETIME DEFAULT CURRENT_TIMESTAMP
     )
   `;
   ```

2. `DB_SCHEMA_VERSION` を上げ、`Database.ts` の `migrate()` に旧版からの変更を追加
3. DAO クラスを `src/main/db/dao/` に作成し `dao/index.ts` で export
4. `LibraryManager` でインスタンス化 (`readonly xxxDao` として公開)

### 4. 新しいレンダラーコンポーネント

1. `src/renderer/components/{category}/{ComponentName}.tsx` を作成
2. タブなら App.tsx に import ・ mount
3. IPC call は `window.nndd.invoke(...)` で非同期実行
4. 状態は `useAppStore` / `useConfig` フック経由、または React local state

### 5. 型チェック

```bash
npm run tc:all      # node + web 両方
npm run tc          # node側のみ
npm run tc:web      # web側のみ
```

### 6. 既知の型エラーをスキップ

既知の型エラーリストは無い。`npm run tc:all` のエラーは基準 0 なので、出たら自分の変更を疑う。

---

## デバッグ・トラブルシューティング

### ログを見る

```bash
# リアルタイムログ (stdout)
npm run dev

# ログファイル
<userData>/log/nndd.log
```

### DevTools を開く

Electron DevTools: `Ctrl+Shift+I`（メインウィンドウ）

### better-sqlite3 ビルドエラー

```bash
npm ci  # 依存を入れ直す (package.json に rebuild スクリプトは無い)
```

### IPC 呼び出しがタイムアウト

- レンダラー側で `window.nndd.channels.XXX` が定義されているか確認
- メインプロセスで `ipcMain.handle(...)` が登録されているか確認

### 動画が再生できない

- 接続診断（設定 > 接続診断）を実行
- Cookie 再ログインを試す
- `<userData>/log/nndd.log` (設定 > ログ でも閲覧可) を確認

### 動画がダウンロードできない

- 既定の設定ではダウンロードに yt-dlp / FFmpeg は不要。失敗時のエラー内容を確認する (ネイティブDLはフォールバックしない)
- yt-dlp / FFmpeg を使う設定 (`useNativeVideoDownloader: false` または `downloadMuxImplementation: 'ffmpeg'`) の場合は、設定 > 外部ツール・連携 で検出されているか確認する（本ドキュメントの「動画DL・再生とyt-dlp/FFmpegの関係」参照）
- `YtDlpDownloader.findExe()` は `ytDlpPath` 設定 → `userData/bin/` → PATH の順で探索するため、パス指定が誤っていないか確認

---

## リソース

- **README.md**: ユーザー向けドキュメント
- **src/shared/types/**: 全型定義
- **src/main/nicovideo**: ニコニコ API クライアント
- **オリジナル**: `../NNDD-master/` (AS3 実装参考)
