/**
 * ダウンロード状態種別
 * 元: src/org/mineap/nndd/download/DownloadStatusType.as
 */
export const DownloadStatusType = {
  /** 待機中 */
  WAIT: 'wait',
  /** 一時停止中 */
  PAUSED: 'paused',
  /** 視聴ページ取得中 */
  WATCH: 'watch',
  /** コメントダウンロード中 */
  COMMENT: 'comment',
  /** サムネイル取得中 */
  THUMB: 'thumb',
  /** マスタープレイリスト解析中 (新DMS) */
  MASTER_PLAYLIST: 'masterPlaylist',
  /** キー取得中 (新DMS, AES-128) */
  KEY: 'key',
  /** セグメントダウンロード中 (新DMS) */
  SEGMENT: 'segment',
  /** FFmpegでの結合中 */
  MERGE: 'merge',
  /** 動画ダウンロード中 */
  VIDEO: 'video',
  /** 成功 */
  SUCCESS: 'success',
  /** 失敗 */
  FAIL: 'fail',
  /** キャンセル */
  CANCELED: 'canceled'
} as const;

export type DownloadStatusTypeValue =
  typeof DownloadStatusType[keyof typeof DownloadStatusType];

/**
 * ダウンロードキュー項目
 * 元: src/org/mineap/nndd/model/DownloadQueueItem.as
 */
export interface DownloadQueueItem {
  /** 内部ID (UUID) */
  id: string;
  /** ニコニコ動画ID (sm12345 等) */
  videoId: string;
  /** 表示名 */
  videoName: string;
  /** ステータス */
  status: DownloadStatusTypeValue;
  /** 進捗 0..1 */
  progress: number;
  /** 進捗詳細メッセージ */
  message: string;
  /** リトライ回数 */
  retryCount: number;
  /** 保存先ディレクトリ */
  saveDir: string;
  /** コメントのみダウンロードか */
  isCommentOnly: boolean;
  /** 動画だけ取得するか (コメント・サムネは取り直さない) */
  isVideoOnly: boolean;
  /** 既存コメントXMLとの差分だけ取得してマージするか (isCommentOnly 時のみ有効) */
  isCommentDiff: boolean;
  /** コメントを取得しないか (isCommentOnly と合わせて、サムネイルと動画情報だけを取り直すとき) */
  skipComments?: boolean;
  /** 取り直しのため、ライブラリにあるファイルと同じ名前で保存するか */
  keepFileName?: boolean;
  /** 音声のみダウンロードか */
  isAudioOnly: boolean;
  /** 生放送 (タイムシフト) のダウンロードか。videoId が lv12345 のとき true */
  isLive: boolean;
  /** 生放送で、未予約・未視聴のタイムシフトの予約と視聴開始を自動で行ってよいか */
  activateTimeshift?: boolean;
  /** 放送中の生放送を録画するジョブか (番組の終了か停止まで続く。同時実行数の枠に数えない) */
  isRecording?: boolean;
  /** 録画を放送開始から (追っかけ再生で) 行うか */
  recordFromStart?: boolean;
  /** 失敗したが、録画データは残っていて保存し直せるか (リトライで結合からやり直す。削除すると録画データも消える) */
  hasUnsavedRecording?: boolean;
  /** 完了したが、途中までしか保存できなかったときなどの理由 */
  warning?: string;
  /** 生放送のサムネイルの URL (一覧で見えていたもの。番組情報から取れないときの代わり) */
  liveThumbnailUrl?: string;
  /** 開始時刻 */
  startTime: Date | null;
  /** 終了時刻 */
  endTime: Date | null;
  /** エラーメッセージ */
  errorMessage: string | null;
}

/** DOWNLOAD_ENQUEUE の戻り値 */
export interface EnqueueResponse extends DownloadQueueItem {
  /** 同じ内容が DL リストに登録済みで、新しく追加しなかった */
  alreadyQueued: boolean;
}

/**
 * スケジュールの対象種別
 */
export const ScheduleTargetType = {
  /** マイリスト */
  MYLIST: 'mylist',
  /** シリーズ */
  SERIES: 'series',
  /** フォロー中投稿者の新着 */
  FOLLOW_USER: 'followUser'
} as const;

export type ScheduleTargetTypeValue =
  typeof ScheduleTargetType[keyof typeof ScheduleTargetType];

/**
 * スケジュール
 * 元: src/org/mineap/nndd/model/Schedule.as
 */
export interface Schedule {
  id: string;
  /** スケジュール名 */
  name: string;
  /** 対象種別 (未指定時は 'mylist' 扱い) */
  targetType: ScheduleTargetTypeValue;
  /** 対象マイリストURL (targetType='mylist' の場合に使用) */
  targetMyListUrl: string;
  /** 対象ID (targetType='series' はシリーズID、'followUser' はユーザーID) */
  targetId: string;
  /** 起動曜日 (0=日 .. 6=土) */
  daysOfWeek: number[];
  /** 起動時刻 "HH:MM" */
  time: string;
  /** 有効か */
  enabled: boolean;
  /** true なら保存先に対象の名前 (マイリスト名/シリーズ名/投稿者名) のサブフォルダを作る */
  makeSubfolder: boolean;
  /** 最終実行 */
  lastRun: Date | null;
  /** この設定で有効になった時刻 (保存時に main が決める)。これより前の設定時刻は実行しない */
  activeSince?: Date | null;
}

/**
 * 動画カードの DL ボタンが選べるダウンロード種別。
 * - audio: 音声のみ (.m4a)
 * - comment: コメントのみ (全件取得して上書き)
 * - video: 動画だけ (コメント・サムネは取り直さない。「コメントのみ」取得済みの動画向け)
 * - commentDiff: DL済み動画のコメントを差分だけ取得してマージ + 今コメ更新
 */
export type DownloadKind = 'audio' | 'comment' | 'commentDiff' | 'video';
