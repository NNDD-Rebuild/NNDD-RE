import type { NgListItem } from './comment';
import type { RssTypeValue } from './mylist';
import type { SearchItem } from './search';
import type { ScheduleTargetTypeValue } from './download';

/**
 * GitHub Gist バックアップ・同期機能
 */

/** 同期対象データの範囲 */
export interface DataScope {
  /** アプリ設定 (機微・機体固有情報を除く) */
  config: boolean;
  /** NGリスト (コメントNG/NGタグ/NGユーザー) */
  ngList: boolean;
  /** マイリスト登録一覧 */
  myList: boolean;
  /** スケジュール (予約DL) */
  schedule: boolean;
  /** 保存検索 */
  savedSearch: boolean;
  /** 自作プレイリスト */
  playlist: boolean;
  /** 視聴履歴 (個人情報寄り・データ量が多いため既定OFF) */
  history: boolean;
}

export const DEFAULT_DATA_SCOPE: DataScope = {
  config: true,
  ngList: true,
  myList: true,
  schedule: true,
  savedSearch: true,
  playlist: true,
  history: false
};

/** 同期プロファイル (1プロファイル = 1 Gist) */
export interface SyncProfile {
  id: string;
  /** 表示名 (例: "仕事用", "自宅PC") */
  name: string;
  /** 紐付くGist ID。未アップロードの場合は null */
  gistId: string | null;
  dataScope: DataScope;
  /** 最終同期日時 (ISO8601) */
  lastSyncedAt: string | null;
  lastSyncDirection: 'upload' | 'download' | null;
  /** true の場合、アプリ起動時・終了時にこのプロファイル(アクティブ時のみ)へ自動アップロードする */
  autoUploadEnabled: boolean;
  /** 前回アップロード成功時のペイロードハッシュ (SHA256)。変更検知用、未アップロードなら undefined */
  lastUploadedContentHash?: string;
  /** 送信中のペイロードハッシュ。応答を受け取れずに終わったとき、届いていたかを次回確かめるために使う */
  pendingUploadHash?: string;
  /** 最後に同期したときの Gist の版。これと違えば、別の PC が更新している */
  lastSyncedRevision?: string;
  /** 過去の版を復元したままか。古い内容を最新の版として送らないよう、手動でアップロード・ダウンロードするまで自動アップロードを止める */
  restoredPastRevision?: boolean;
  /** 自動アップロードを止めている理由。手動でアップロード・ダウンロードすると消える */
  autoUploadBlocked?: string;
}

/** GitHub連携設定 (ConfigStore に保存) */
export interface GitHubSyncConfig {
  /** アクセストークン (safeStorage で暗号化した base64 文字列) */
  accessTokenEnc?: string;
  /** ログイン中の GitHub ユーザー名 (表示用) */
  username?: string;
  profiles: SyncProfile[];
  activeProfileId: string | null;
  /** 削除したプロファイルの Gist ID。GitHub からの取り込みで復活させない */
  ignoredGistIds?: string[];
}

export const BACKUP_SCHEMA_VERSION = 1;

/** アカウントごとのバックアップデータの形 (マイリスト・スケジュール・プレイリスト・コメントNG) */
export interface BackupAccountData {
  /** コメントNG。無いのは、これを知らない古いアプリで作ったとき */
  ngComments?: NgListItem[];
  myList?: Array<{
    url: string;
    name: string;
    type: RssTypeValue;
    isDir: boolean;
    parentUrl?: string | null;
    /** 無いのは、これを知らない古いアプリで作ったとき */
    icon?: string | null;
  }>;
  schedule?: Array<{
    id: string;
    name: string;
    targetType?: ScheduleTargetTypeValue;
    targetMyListUrl: string;
    targetId?: string;
    daysOfWeek: number[];
    time: string;
    enabled: boolean;
    makeSubfolder?: boolean;
  }>;
  /**
   * 自作プレイリスト。id は AUTOINCREMENT のため保持しない
   * (復元時は create()+addVideo() で再採番、配列順序で並びを保持)
   */
  playlist?: Array<{
    name: string;
    icon?: string | null;
    /** 同期しているニコニコ側マイリストの ID と登録キー。同期していなければ null */
    serverMylistId?: string | null;
    syncKey?: string | null;
    items: Array<{
      videoId: string;
      title: string;
      thumbnailUrl: string;
      lengthSec: number;
    }>;
  }>;
}

/** Gist にアップロードするバックアップペイロード */
export interface BackupPayload {
  schemaVersion: number;
  /** 書き出し日時 (ISO8601) */
  exportedAt: string;
  /** 書き出し時のアプリバージョン (互換性表示用、判定には未使用) */
  appVersion: string;
  /** このペイロードに実際に含まれるデータの範囲 */
  scope: DataScope;
  /** アプリ設定 (機微・機体固有情報を除いたサブセット) */
  config?: Record<string, unknown>;
  ngList?: {
    comments: NgListItem[];
    tags: string[];
    ups: string[];
  };
  /**
   * アカウントごとのマイリスト・スケジュール・プレイリスト (キーはニコニコのユーザーID、未ログイン時のデータは空文字)。
   * 復元時はアカウントごとに、そのアカウント分だけを置き換える。形式の版は上げない (古いアプリは無視するだけで読める)。
   * 下の myList / schedule / playlist は、これを知らない古いアプリでも読めるよう、書き出したときのアカウント分を重ねて入れる
   */
  accounts?: Record<string, BackupAccountData>;
  myList?: Array<{
    url: string;
    name: string;
    type: RssTypeValue;
    isDir: boolean;
    parentUrl?: string | null;
    /** 無いのは、これを知らない古いアプリで作ったとき */
    icon?: string | null;
  }>;
  schedule?: Array<{
    id: string;
    name: string;
    targetType?: ScheduleTargetTypeValue;
    targetMyListUrl: string;
    targetId?: string;
    daysOfWeek: number[];
    time: string;
    enabled: boolean;
    makeSubfolder?: boolean;
  }>;
  /** 保存検索 */
  savedSearch?: SearchItem[];
  /**
   * 自作プレイリスト。id は AUTOINCREMENT のため保持しない
   * (復元時は create()+addVideo() で再採番、配列順序で並びを保持)
   */
  playlist?: Array<{
    name: string;
    icon?: string | null;
    /** 同期しているニコニコ側マイリストの ID と登録キー。同期していなければ null */
    serverMylistId?: string | null;
    syncKey?: string | null;
    items: Array<{
      videoId: string;
      title: string;
      thumbnailUrl: string;
      lengthSec: number;
    }>;
  }>;
  /**
   * 視聴履歴。watchedAt は Date だが JSON化での暗黙変換に頼らず ISO 文字列として明示する。
   */
  history?: Array<{
    videoId: string;
    title: string;
    thumbnailUrl: string;
    watchedAt: string;
    isLocal: boolean;
    watchSeconds?: number;
  }>;
}

/** Gist 一覧・要約情報 (Gist選択UI用) */
export interface GistSummary {
  id: string;
  description: string;
  updatedAt: string;
  htmlUrl: string;
}

/** Gist のリビジョン (世代) 情報 */
export interface GistRevision {
  /** リビジョンSHA */
  sha: string;
  committedAt: string;
  /** 変更行数の合計 (追加+削除)。0 = 初回コミット等で差分なし */
  totalChanges: number;
}

/** Device Flow 開始結果 */
export interface DeviceFlowStartResult {
  userCode: string;
  verificationUri: string;
  expiresIn: number;
}

/** GitHub のログインの進捗と、認証の失効の通知 (main -> renderer) */
export interface DeviceFlowEvent {
  /** invalidated: 保存していた認証が GitHub に断られたので、ログアウトした */
  status: 'pending' | 'success' | 'error' | 'expired' | 'denied' | 'invalidated';
  message?: string;
  username?: string;
}

/** GitHub ログイン状態 */
export interface GitHubStatus {
  loggedIn: boolean;
  username?: string;
}

/** バックアップ アップロード/ダウンロード結果 */
export interface BackupResult {
  ok: boolean;
  error?: string;
  gistUrl?: string;
  applied?: DataScope;
}
