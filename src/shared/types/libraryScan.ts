/** ライブラリスキャンの進捗 (main → renderer) */
export interface LibraryScanProgress {
  /**
   * walk: フォルダを走査して動画ファイルを集めている (current = 見つけた動画ファイル数, total = 0)
   * register: 動画ファイルをDBへ登録している (current = 処理済み数, total = 対象数)
   * cleanup: ディスクから消えた動画をDBから外している
   */
  phase: 'walk' | 'register' | 'cleanup';
  current: number;
  total: number;
}

/** ライブラリスキャンの結果 */
export interface LibraryScanResult {
  added: number;
  updated: number;
  removed: number;
  /** 前回から変更が無く、読み込みを省いた動画数 */
  unchanged: number;
  /** 見つけた動画ファイルの総数 */
  total: number;
  /** ユーザー操作で途中中断した */
  cancelled: boolean;
  /**
   * DBからの削除判定を行わなかった理由。
   * フォルダが読めなかった/ライブラリが空に見える場合に、NAS切断等で誤って消さないための抑止。
   * notFound は保存先のフォルダが無く、スキャン自体を行わなかった
   */
  removalSkipped: 'empty' | 'unreadable' | 'notFound' | null;
}

export interface LibraryScanOptions {
  /** true なら変更の有無に関わらず全件の付帯情報を読み直す */
  full?: boolean;
  /** このフォルダとその中だけを対象にする (ライブラリ内のフォルダのパス)。省略はライブラリ全体 */
  folder?: string;
}

/** 動画の削除 (LIBRARY_DELETE_MANY) の結果 */
export interface LibraryDeleteResult {
  deleted: number;
  /** 削除できなかった動画の名前 */
  failed: string[];
  /** 一覧を読んだあとに登録が変わっていて、見つからなかった件数 */
  notFound: number;
}

/** 動画の編集 (LIBRARY_VIDEO_EDIT)。省略した項目は変えない */
export interface VideoEditRequest {
  id: number;
  /** ファイル名のうち、「 - [動画ID].拡張子」を除いた部分 */
  title?: string;
  /** 差し替える動画ファイルのパス */
  videoPath?: string;
  /** サムネイルにする画像のパス */
  thumbPath?: string;
}

/** 過去ログの取得 (LIBRARY_PAST_LOG_FETCH) */
export interface PastLogRequest {
  /** 動画の登録番号 */
  id: number;
  /** この日時 (Unix秒) から過去へ遡る */
  whenUnixSec: number;
  /** 取得する最大件数 */
  maxCount: number;
}

export interface PastLogResult {
  /** 中止した。何も保存していない */
  cancelled: boolean;
  /** 取得した件数 */
  fetched: number;
  /** そのうち、保存済みのコメントに無く、新しく加えた件数 */
  added: number;
  /** 取得した中で最も古いコメントの日時 (Unix秒)。投稿者コメントは含めない */
  oldestUnixSec: number | null;
  /** 通信エラーなどで途中までしか取得できなかった */
  incomplete: boolean;
}

/** ライブラリ内 mp4 の本家 NNDD 互換修復 (LIBRARY_REPAIR_MP4) の結果 */
export interface Mp4RepairResult {
  dryRun: boolean;
  /** 調べた mp4 の数 */
  scanned: number;
  /** 修復が必要だった (dryRun) / 修復した mp4 のパス */
  targets: string[];
  /** 修復に失敗した mp4 */
  failed: { path: string; error: string }[];
  /** 途中で中断した */
  cancelled: boolean;
}

/** mp4 修復の進捗 (LIBRARY_REPAIR_MP4_PROGRESS) */
export interface Mp4RepairProgress {
  /** 対象 mp4 の総数。数え終わるまで null */
  total: number | null;
  /** 処理済みの数 */
  done: number;
  /** 修復が必要だった (dryRun) / 修復した数 */
  targets: number;
  /** 処理中のファイル */
  current: string;
}
