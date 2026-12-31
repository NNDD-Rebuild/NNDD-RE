import { EventEmitter } from 'node:events';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import { v4 as uuidv4 } from 'uuid';
import type {
  DownloadQueueItem,
  DownloadStatusTypeValue,
  NNDDREVideo,
  WatchPageInfo
} from '@shared/types';
import { DownloadStatusType } from '@shared/types';
import { VideoFileSuffix } from '@shared/constants/paths';
import { isCommentOnlyUri } from '@shared/utils/commentOnly';
import { isSavedLiveId, toLiveProgramId } from '@shared/utils/liveId';
import { mediaFilePriority } from '@shared/utils/mediaPriority';
import { toNowCommentIds } from '@shared/utils/nowComment';
import { NicoEndpoint } from '@shared/constants/api';
import { NicoContext } from '../nicovideo/NicoContext';
import { WatchInfoHandler } from '../nicovideo/watch/WatchInfoHandler';
import { CommentClient } from '../nicovideo/comment/CommentClient';
import { CommentDiffUpdater } from '../nicovideo/comment/CommentDiffUpdater';
import { connectsToSaved, saveComments } from '../nicovideo/comment/CommentXmlStore';
import { YtDlpDownloader } from '../nicovideo/video/YtDlpDownloader';
import { VideoDownloader } from '../nicovideo/video/VideoDownloader';
import { ThumbInfoXmlReader } from '../nicovideo/video/ThumbInfoXmlReader';
import type { VideoDownloadPhase } from '../nicovideo/video/VideoDownloader';
import { LiveDownloader, type LiveDownloadOptions, type LiveDownloadPhase } from '../nicovideo/live/LiveDownloader';
import { cleanupStaleTempDirs, findUnsavedRecordings, isRecoverable, RECORDING_MANIFEST_FILE, recordingTempRoot } from '../nicovideo/live/RecordingStore';
import { DownloadQueueStore } from './DownloadQueueStore';
import { TransferMeter } from './TransferMeter';
import { LivePlayerManager } from '../player/LivePlayerManager';
import {
  LocalFileHandler,
  LocalFileNaming
} from '../nicovideo/video/LocalFileHandler';
import { LibraryManager } from '../db/LibraryManager';
import { findThumbImage } from '../library/thumbImage';
import { getConfigStore } from '../config/ConfigStore';
import { createLogger } from '../util/Logger';
import { isSameOrInsideDir } from '../util/pathInside';
import { setSleepBlocked } from '../util/SleepBlocker';
import { track } from '../telemetry/Telemetry';
import { toUserFriendlyErrorMessage } from '@shared/utils/errorMessage';

const log = createLogger('DownloadManager');

const NATIVE_PHASE_LABEL: Record<VideoDownloadPhase, string> = {
  session: 'セッション確立中',
  master_playlist: 'マスタープレイリスト解析中',
  variant_playlist: 'ストリーム選択中',
  key: '暗号鍵取得中',
  video_segments: '映像セグメントDL中',
  audio_segments: '音声セグメントDL中',
  merge: 'FFmpegで結合中',
  replace: '保存中',
  done: '完了'
};

const NATIVE_PHASE_STATUS: Partial<Record<VideoDownloadPhase, DownloadStatusTypeValue>> = {
  master_playlist: DownloadStatusType.MASTER_PLAYLIST,
  variant_playlist: DownloadStatusType.MASTER_PLAYLIST,
  key: DownloadStatusType.KEY,
  video_segments: DownloadStatusType.SEGMENT,
  audio_segments: DownloadStatusType.SEGMENT,
  merge: DownloadStatusType.MERGE
};

export interface EnqueueOptions {
  videoId: string;
  /** 分かっているタイトル。省略すると、順番が近づいたときに調べる */
  title?: string;
  /** 保存先 (空なら設定のlibraryRoot/downloads) */
  saveDir?: string;
  /**
   * saveDir (省略時はデフォルト保存先) 配下に作成するサブフォルダ名。
   * マイリスト/シリーズ/投稿者名などをそのまま渡してよい (ファイル名に使えない文字は自動除去)。
   */
  subDir?: string;
  /** コメントのみ */
  commentOnly?: boolean;
  /**
   * 動画だけ取得する (コメント・サムネ・ThumbInfo は取り直さない)。
   * 「コメントのみ」で取得済みの動画に動画本体を足す用途
   */
  videoOnly?: boolean;
  /**
   * コメントを差分だけ取得して既存XMLにマージし、今コメ ([NowComment].json) も更新する。
   * DL済み動画向け。commentOnly を暗黙に有効化する
   */
  commentDiff?: boolean;
  /** commentOnly と合わせて指定すると、コメントは取らず、サムネイルと動画情報だけを取り直す */
  skipComments?: boolean;
  /** ライブラリにある動画の取り直し。同じフォルダに同じファイル名で保存する (改題や、ファイル名の変更で 2 つに分かれないように) */
  keepFileName?: boolean;
  /** 音声のみ (.m4a、映像トラックなし) */
  audioOnly?: boolean;
  /**
   * 生放送 (videoId が lv12345) で、未予約・未視聴のタイムシフトの予約と視聴開始を自動で行う。
   * 視聴開始で視聴期限のカウントが始まり取り消せないため、ユーザーの確認後に指定する
   */
  activateTimeshift?: boolean;
  /**
   * 放送中の生放送 (videoId が lv12345) を録画する。番組の終了か停止まで続き、同時実行数の枠に数えない。
   * 録画のキャンセルは破棄ではなく停止で、ここまでの録画を保存する
   */
  record?: boolean;
  /** 録画を放送開始から (追っかけ再生で) 行う。プレミアム会員のみ。使えないときはエラーで終わる */
  fromStart?: boolean;
  /** 生放送のサムネイルの URL (一覧で見えていたもの)。番組情報から取れないときの代わりに使う */
  thumbnailUrl?: string;
  /**
   * 登録元 (匿名統計の集計用。動作には影響しない)。省略は手動 (画面からの操作)。
   * 'internal' は他の処理が内部で足す登録で、統計には載せない
   */
  source?: EnqueueSource;
}

export type EnqueueSource =
  | 'manual'
  | 'mylist_auto'
  | 'series_auto'
  | 'follow_auto'
  | 'live_record'
  | 'cmd'
  | 'import'
  | 'internal';

/** 生放送 (タイムシフト) の保存先サブフォルダ名 (設定 downloadLiveToSubfolder が有効なとき) */
const LIVE_SUBDIR = 'live';

/** 通常動画のダウンロードの中間ファイルを置くフォルダ */
const videoTempRoot = (): string => path.join(os.tmpdir(), 'nndd-video-dl');

/** 自動リトライまでの待ち時間 (秒)。回数がこれを超えたら最後の値を使う */
const RETRY_DELAYS_SEC = [5, 15, 30, 60];

/** 視聴情報を使い回してよい時間 (ms)。中に入っている配信用の鍵は、約 10 分で切れる */
const WATCH_KEY_REUSE_MS = 5 * 60_000;

/** やり直しても直らない失敗か (削除・非公開など) */
function isPermanentError(message: string): boolean {
  return /^VIDEO_(DELETED|RESTRICTED):/.test(message);
}

/** 終わった (これ以上進まない) 状態 */
const FINISHED_STATUSES = new Set<DownloadStatusTypeValue>([
  DownloadStatusType.SUCCESS,
  DownloadStatusType.FAIL,
  DownloadStatusType.CANCELED
]);

/** 録画の取得が終わり、保存している状態 */
const SAVING_STATUSES = new Set<DownloadStatusTypeValue>([
  DownloadStatusType.COMMENT,
  DownloadStatusType.MERGE,
  DownloadStatusType.THUMB
]);

/** 項目が変わってから、DLリストを保存するまでの時間 (ms)。続けて変わる分をまとめる */
const QUEUE_SAVE_DELAY_MS = 1000;

/** 終了時に、実行中の項目が止まるのを待つ時間の上限 (ms) */
const QUIT_SETTLE_MS = 5000;

/** 秒 → H:MM:SS */
function formatElapsed(sec: number): string {
  const s = Math.floor(sec);
  const pad = (n: number): string => String(n).padStart(2, '0');
  return `${Math.floor(s / 3600)}:${pad(Math.floor((s % 3600) / 60))}:${pad(s % 60)}`;
}

const LIVE_PHASE_LABEL: Record<LiveDownloadPhase, string> = {
  ...NATIVE_PHASE_LABEL,
  connect: '視聴セッション接続中',
  waiting: '放送開始待ち',
  recording: '録画中',
  comment: 'コメント取得中',
  thumb: 'サムネイル保存中'
};

const LIVE_PHASE_STATUS: Partial<Record<LiveDownloadPhase, DownloadStatusTypeValue>> = {
  ...NATIVE_PHASE_STATUS,
  connect: DownloadStatusType.WATCH,
  waiting: DownloadStatusType.WATCH,
  recording: DownloadStatusType.SEGMENT,
  comment: DownloadStatusType.COMMENT,
  thumb: DownloadStatusType.THUMB
};

/**
 * ダウンロードキューマネージャ。
 *
 * 元: src/org/mineap/nndd/download/DownloadManager.as
 *  - キュー (ArrayCollection) + 同時並行数制限
 *  - ステータスイベント発火
 *  - リトライ
 *  - 未完了の項目の保存と、起動時の復元 (DownloadQueueStore)
 *
 * メインプロセスで動作し、IPC で renderer に進捗を流す。
 */
export class DownloadManager extends EventEmitter {
  private queue: DownloadQueueItem[] = [];
  private running = new Map<string, AbortController>();
  private isProcessing = false;
  /** 実行中に一時停止要求されたアイテムID (abort後 CANCELED ではなく PAUSED にするため) */
  private pausingIds = new Set<string>();
  /** 一時停止が済む前に再開されたアイテムID (abort後 PAUSED ではなく WAIT に戻すため) */
  private resumingIds = new Set<string>();
  /** 録画中のジョブID → 停止要求 (abort すると、ここまでの録画を保存して終わる) */
  private recordStops = new Map<string, AbortController>();
  /** 録画ジョブID → 保存が終わる (失敗を含む) と解決する Promise */
  private recordJobs = new Map<string, Promise<void>>();
  /** アプリの終了処理中: true の間は新規アイテムの実行を開始しない */
  private shuttingDown = false;
  /** 「全て一時停止」された。一時停止中のアイテムが残っている間は、新しいアイテムも一時停止の状態で登録する */
  private globalPaused = false;
  /** この時刻 (unix ms) までは次のアイテムを始めない (DL間クールダウン。録画は対象外) */
  private cooldownUntil = 0;
  /** 自動リトライ待ちのアイテムID → 始めてよい時刻 (unix ms) */
  private retryAt = new Map<string, number>();
  /** 待ち時間が明けたらキューを進めるタイマー */
  private wakeTimer: NodeJS.Timeout | null = null;
  /** コメントを最後まで保存できたアイテムID。リトライ・再開では取り直さない */
  private commentsDone = new Set<string>();
  /** 消している途中の一時フォルダ (アイテムID → 完了)。同じアイテムをすぐ始め直すときに待つ */
  private tempCleanups = new Map<string, Promise<void>>();

  /** 始める前にタイトルを調べた動画ID (調べられなかったものを、何度も調べないため) */
  private titleChecked = new Set<string>();
  /** 未完了の項目の保存先 */
  private readonly store = new DownloadQueueStore();
  private saveTimer: NodeJS.Timeout | null = null;
  /** 終了のために止めた項目。次回の起動時に続きから始める */
  private quitIds = new Set<string>();
  /** 終了処理で最後の保存を済ませた。以降の変化 (データベースを閉じたあとの失敗など) は保存しない */
  private queueSaveClosed = false;

  constructor(private readonly library: LibraryManager) {
    super();
    // スケジュールなどが先に登録すると重複を見つけられないので、作った時点で戻しておく。
    // 失敗の通知が起動のたびに出ないよう、変更は知らせない
    this.restoreQueue();
    this.on('change', () => this.scheduleSaveQueue());
    this.on('changeAll', () => this.scheduleSaveQueue());
  }

  /** 前回の終了時に残っていた項目を戻す。始めるのは recoverRecordings() */
  private restoreQueue(): void {
    const saved = this.store.load();
    this.globalPaused = saved.globalPaused;
    for (const { commentsDone, ...it } of saved.items) {
      if (commentsDone) this.commentsDone.add(it.id);
      this.queue.push({ ...it, progress: 0, message: '', retryCount: 0, startTime: null, endTime: null });
    }
    if (saved.items.length > 0) log.info(`restored ${saved.items.length} queue items`);
  }

  private scheduleSaveQueue(): void {
    if (this.queueSaveClosed) return;
    this.saveTimer ??= setTimeout(() => this.saveQueue(), QUEUE_SAVE_DELAY_MS);
  }

  /**
   * 未完了の項目を保存する。実行中のものは、次回は待機中から始める。
   * 録画は放送が終わると録れないので戻さない (録れた分は recoverRecordings で保存し直す)
   */
  private saveQueue(): void {
    if (this.saveTimer) clearTimeout(this.saveTimer);
    this.saveTimer = null;
    if (this.queueSaveClosed) return;
    const statusToSave = (q: DownloadQueueItem): DownloadStatusTypeValue | null => {
      if (q.isRecording || q.status === DownloadStatusType.SUCCESS || q.status === DownloadStatusType.CANCELED) return null;
      if (q.status === DownloadStatusType.FAIL) return q.status;
      if (this.quitIds.has(q.id)) return DownloadStatusType.WAIT;
      if (this.isEnding(q)) return null;
      return q.status === DownloadStatusType.PAUSED || this.pausingIds.has(q.id)
        ? DownloadStatusType.PAUSED
        : DownloadStatusType.WAIT;
    };
    this.store.save({
      globalPaused: this.globalPaused,
      items: this.queue.flatMap((q) => {
        const status = statusToSave(q);
        if (!status) return [];
        return [
          {
            id: q.id,
            videoId: q.videoId,
            videoName: q.videoName,
            status,
            saveDir: q.saveDir,
            isCommentOnly: q.isCommentOnly,
            isCommentDiff: q.isCommentDiff,
            isVideoOnly: q.isVideoOnly,
            skipComments: q.skipComments,
            keepFileName: q.keepFileName,
            isAudioOnly: q.isAudioOnly,
            isLive: q.isLive,
            activateTimeshift: q.activateTimeshift,
            liveThumbnailUrl: q.liveThumbnailUrl,
            errorMessage: status === DownloadStatusType.FAIL ? q.errorMessage : null,
            commentsDone: this.commentsDone.has(q.id)
          }
        ];
      })
    });
  }

  list(): DownloadQueueItem[] {
    return [...this.queue];
  }

  /** その動画の取得を実行しているか (待機中・一時停止中は含まない) */
  isRunning(videoId: string): boolean {
    return this.queue.some((q) => q.videoId === videoId && this.running.has(q.id));
  }

  /** そのフォルダの中 (またはフォルダ自身) へ保存するダウンロードを実行しているか */
  isRunningIn(folder: string): boolean {
    return this.queue.some((q) => this.running.has(q.id) && isSameOrInsideDir(folder, q.saveDir));
  }

  /** フォルダの名前や場所が変わったとき、まだ始めていない項目の保存先も合わせる (元の名前のフォルダを作り直さないように) */
  relocateFolder(src: string, dest: string): void {
    this.relocateItems((q) => (isSameOrInsideDir(src, q.saveDir) ? path.join(dest, path.relative(src, q.saveDir)) : null));
  }

  /** 動画を別のフォルダへ移したとき、同じ動画のまだ始めていない項目の保存先も合わせる (2つのフォルダに分かれないように) */
  relocateVideo(videoId: string, from: string, to: string): void {
    this.relocateItems((q) => (q.videoId === videoId && path.relative(from, q.saveDir) === '' ? to : null));
  }

  /** @param destOf 新しい保存先。変えないものは null */
  private relocateItems(destOf: (item: DownloadQueueItem) => string | null): void {
    let changed = false;
    for (const q of this.queue) {
      // 録画できた分の保存し直しは、録画したときの保存先を使う
      const dest = this.running.has(q.id) || q.hasUnsavedRecording ? null : destOf(q);
      if (dest === null) continue;
      q.saveDir = dest;
      changed = true;
    }
    if (changed) this.emit('changeAll', this.list());
  }

  enqueue(opts: EnqueueOptions): DownloadQueueItem {
    // コメントのみ・差分取得、および「コメントのみ」登録済みの動画の動画DLは、既存のコメントXMLの隣に
    // 書くため、保存先未指定ならライブラリ上の記録と同じフォルダにする
    let existingVideoPath: string | undefined;
    if (!opts.saveDir && !opts.subDir) {
      const existing = this.library.videoDao.getByKey(opts.videoId, true);
      if (existing && (opts.commentOnly || opts.commentDiff || opts.keepFileName || isCommentOnlyUri(existing.uri))) {
        existingVideoPath = existing.uri;
      }
    }
    const baseDir = opts.saveDir ?? (existingVideoPath ? path.dirname(existingVideoPath) : this.library.videoDir);
    const isLive = isSavedLiveId(opts.videoId);
    // ライブラリの2本目以降の録画 (lv123-2) から登録されたときも、取得するのは元の番組
    const videoId = toLiveProgramId(opts.videoId);
    let saveDir = opts.subDir
      ? path.join(baseDir, LocalFileNaming.sanitizeDirName(opts.subDir))
      : baseDir;
    if (isLive && (getConfigStore().get('downloadLiveToSubfolder') ?? false)) {
      saveDir = path.join(saveDir, LIVE_SUBDIR);
    }
    const item: DownloadQueueItem = {
      id: uuidv4(),
      videoId,
      videoName: opts.title || videoId,
      status: DownloadStatusType.WAIT,
      progress: 0,
      message: '',
      retryCount: 0,
      saveDir,
      isCommentOnly: Boolean(opts.commentOnly || opts.commentDiff),
      isCommentDiff: opts.commentDiff ?? false,
      isVideoOnly: opts.videoOnly ?? false,
      skipComments: opts.skipComments ?? false,
      keepFileName: opts.keepFileName ?? false,
      isAudioOnly: opts.audioOnly ?? false,
      isLive,
      activateTimeshift: isLive ? (opts.activateTimeshift ?? false) : undefined,
      isRecording: isLive && (opts.record ?? false),
      recordFromStart: isLive && (opts.record ?? false) && (opts.fromStart ?? false),
      liveThumbnailUrl: isLive ? opts.thumbnailUrl : undefined,
      startTime: null,
      endTime: null,
      errorMessage: null
    };
    // 同じ内容がまだ終わっていなければ、重ねて登録しない
    const duplicate = this.queue.find(
      (q) =>
        !FINISHED_STATUSES.has(q.status) &&
        !this.isEnding(q) &&
        q.videoId === item.videoId &&
        Boolean(q.isRecording) === Boolean(item.isRecording) &&
        // ライブラリには 1 つの動画につき 1 ファイルしか登録できないので、保存先が違っても重複とみなす
        (item.isRecording ||
          (Boolean(q.isCommentOnly) === Boolean(item.isCommentOnly) &&
            Boolean(q.isCommentDiff) === Boolean(item.isCommentDiff) &&
            Boolean(q.isVideoOnly) === Boolean(item.isVideoOnly) &&
            Boolean(q.skipComments) === Boolean(item.skipComments) &&
            Boolean(q.isAudioOnly) === Boolean(item.isAudioOnly)))
    );
    if (duplicate) {
      log.info(`already in the queue: ${item.videoId}`);
      return duplicate;
    }
    this.globalPaused &&= this.pausingIds.size > 0 || this.queue.some((q) => q.status === DownloadStatusType.PAUSED);
    // 録画は待たせると放送を録り逃すので、一時停止の対象にしない
    if (this.globalPaused && !item.isRecording) item.status = DownloadStatusType.PAUSED;
    this.queue.push(item);
    this.emit('change', item);
    this.tick();
    const source = opts.source ?? 'manual';
    if (source !== 'internal') {
      const kind = opts.record
        ? 'record'
        : opts.commentDiff
          ? 'commentDiff'
          : opts.commentOnly
            ? 'comment'
            : opts.audioOnly
              ? 'audio'
              : opts.videoOnly
                ? 'videoOnly'
                : 'video';
      track('download_enqueue', { kind, source, live: isLive });
    }
    return item;
  }

  cancel(id: string): boolean {
    const ac = this.running.get(id);
    if (ac) {
      this.pausingIds.delete(id);
      this.resumingIds.delete(id);
      this.interrupt(id, ac);
      return true;
    }
    const idx = this.queue.findIndex((q) => q.id === id);
    if (
      idx >= 0 &&
      (this.queue[idx].status === DownloadStatusType.WAIT || this.queue[idx].status === DownloadStatusType.PAUSED)
    ) {
      this.updateStatus(this.queue[idx], DownloadStatusType.CANCELED);
      return true;
    }
    return false;
  }

  remove(id: string): boolean {
    const idx = this.queue.findIndex((q) => q.id === id);
    if (idx < 0) return false;
    const item = this.queue[idx];
    if (this.running.has(id)) return false; // 実行中は削除不可
    if (item.hasUnsavedRecording) void this.removeLiveTemp(item.id);
    this.forget(item);
    this.queue.splice(idx, 1);
    this.emit('change', { ...item, status: DownloadStatusType.CANCELED });
    void this.resolveNextTitle(); // 次に始める項目が変わったかもしれない
    return true;
  }

  retry(id: string): boolean {
    const item = this.queue.find((q) => q.id === id);
    if (!item) return false;
    if (
      item.status === DownloadStatusType.FAIL ||
      item.status === DownloadStatusType.CANCELED
    ) {
      item.status = DownloadStatusType.WAIT;
      item.progress = 0;
      item.errorMessage = null;
      item.warning = undefined;
      item.retryCount = 0;
      this.emit('change', item);
      this.tick();
      return true;
    }
    return false;
  }

  clearCompleted(): void {
    this.queue = this.queue.filter((q) => q.status !== DownloadStatusType.SUCCESS);
    this.emit('changeAll', this.list());
  }

  /** キュー全体をキャンセルする (実行中は中断、待機中はCANCELED化) */
  cancelAll(): void {
    this.pausingIds.clear();
    this.resumingIds.clear();
    for (const [id, ac] of this.running) {
      this.interrupt(id, ac);
    }
    for (const item of this.queue) {
      if (item.status === DownloadStatusType.WAIT || item.status === DownloadStatusType.PAUSED) {
        this.updateStatus(item, DownloadStatusType.CANCELED);
      }
    }
  }

  /**
   * 個別アイテムを一時停止する。
   * 実行中なら現在の処理を中断して PAUSED に、待機中ならそのまま PAUSED にする。
   */
  pause(id: string): boolean {
    const ac = this.running.get(id);
    if (ac) {
      const item = this.queue.find((q) => q.id === id);
      if (!item) return false;
      // 録画は一時停止できない (止めている間の放送は録れない)。止めるときはキャンセル (停止) を使う
      if (item.isRecording) return false;
      this.abortForPause(id, ac);
      return true;
    }
    const item = this.queue.find((q) => q.id === id);
    if (item && item.status === DownloadStatusType.WAIT) {
      this.updateStatus(item, DownloadStatusType.PAUSED);
      return true;
    }
    return false;
  }

  /** 個別アイテムを再開する (PAUSED → WAIT) */
  resume(id: string): boolean {
    // 一時停止の処理中なら、止まりしだい始め直す
    if (this.pausingIds.delete(id)) {
      this.resumingIds.add(id);
      this.setMessage(id, '止まりしだい再開します…');
      return true;
    }
    const item = this.queue.find((q) => q.id === id);
    if (!item || item.status !== DownloadStatusType.PAUSED) return false;
    this.retryAt.delete(id);
    item.status = DownloadStatusType.WAIT;
    this.emit('change', item);
    this.tick();
    return true;
  }

  /** キュー全体を一時停止する (実行中/待機中いずれも PAUSED にする。録画は対象外) */
  pauseAll(): void {
    this.globalPaused = true;
    for (const [id, ac] of this.running) {
      if (this.recordStops.has(id)) continue; // 録画は一時停止しない
      this.abortForPause(id, ac);
    }
    for (const item of this.queue) {
      if (item.status === DownloadStatusType.WAIT && !item.isRecording) {
        this.updateStatus(item, DownloadStatusType.PAUSED);
      }
    }
  }

  /** キュー全体の一時停止を解除する (PAUSED → WAIT にして再開) */
  resumeAll(): void {
    this.globalPaused = false;
    for (const id of [...this.pausingIds]) this.resume(id);
    for (const item of this.queue) {
      if (item.status === DownloadStatusType.PAUSED) {
        this.retryAt.delete(item.id);
        item.status = DownloadStatusType.WAIT;
        this.emit('change', item);
      }
    }
    this.tick();
  }

  /** 録画中 (放送開始待ち・保存中を含む) の番組の表示名 */
  activeRecordings(): string[] {
    return [...this.recordJobs.keys()].map((id) => this.queue.find((q) => q.id === id)?.videoName ?? id);
  }

  /** アプリの終了前に、録画をすべて止めて保存が終わるまで待つ。以降は新しいダウンロードを始めない */
  async stopRecordingsForQuit(): Promise<void> {
    this.shuttingDown = true;
    for (const id of this.recordStops.keys()) {
      const ac = this.running.get(id);
      if (ac) this.interrupt(id, ac);
    }
    await Promise.all(this.recordJobs.values());
  }

  /**
   * アプリの終了前に、実行中のダウンロードを止めてDLリストを保存する。次回の起動時に続きから始める。
   * 録画は対象外 (stopRecordingsForQuit)
   */
  async suspendForQuit(): Promise<void> {
    this.shuttingDown = true;
    this.saveQueue();
    const jobs = [...this.running].filter(([id]) => !this.queue.find((q) => q.id === id)?.isRecording);
    for (const [id, ac] of jobs) {
      if (this.pausingIds.has(id)) continue; // 利用者が一時停止したもの
      if (ac.signal.aborted && !this.resumingIds.has(id)) continue; // キャンセルしたもの
      this.quitIds.add(id);
      this.abortForPause(id, ac);
    }
    const limit = Date.now() + QUIT_SETTLE_MS;
    while (jobs.some(([id]) => this.running.has(id)) && Date.now() < limit) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    this.saveQueue();
    this.queueSaveClosed = true;
  }

  /** 前回の終了時などに保存できなかった録画を、キューに入れて保存し直す。戻した項目もここで始める (起動時に1回呼ぶ) */
  recoverRecordings(): void {
    cleanupStaleTempDirs([videoTempRoot(), recordingTempRoot()], new Set(this.queue.map((q) => q.id)));
    for (const { id, manifest } of findUnsavedRecordings()) {
      if (this.queue.some((q) => q.id === id)) continue;
      log.info(`unsaved recording found: ${manifest.programId}`);
      const item: DownloadQueueItem = {
        id,
        videoId: manifest.programId,
        videoName: manifest.program.title || manifest.programId,
        status: DownloadStatusType.WAIT,
        progress: 0,
        message: '前回保存できなかった録画',
        retryCount: 0,
        saveDir: manifest.saveDir,
        isCommentOnly: false,
        isCommentDiff: false,
        isVideoOnly: false,
        isAudioOnly: false,
        isLive: true,
        isRecording: true,
        hasUnsavedRecording: true,
        startTime: null,
        endTime: null,
        errorMessage: null
      };
      this.queue.push(item);
      this.emit('change', item);
    }
    this.tick();
  }

  private liveTempDir(id: string): string {
    return path.join(recordingTempRoot(), id);
  }

  private removeLiveTemp(id: string): Promise<void> {
    const dir = this.liveTempDir(id);
    return this.removeTemp(id, async () => {
      // 先に録画の情報を消す。大きなフォルダの削除中に終了しても、次回起動時に同じ録画を保存し直さない
      await fs.promises.rm(path.join(dir, RECORDING_MANIFEST_FILE), { force: true });
      await fs.promises.rm(dir, { recursive: true, force: true });
    });
  }

  /** 実行中のジョブを止める。録画は破棄せず、ここまでの録画を保存して終わらせる */
  private interrupt(id: string, ac: AbortController): void {
    const stop = this.recordStops.get(id);
    if (stop) {
      stop.abort();
      // 停止してから結合に入るまで数秒かかるので、受け付けたことをすぐ見せる
      this.setMessage(id, '録画を停止しています…');
    } else {
      ac.abort();
    }
  }

  /** 実行中のアイテムを一時停止のために止める。止まるまで時間がかかることがあるので、受け付けたことをすぐ見せる */
  private abortForPause(id: string, ac: AbortController): void {
    this.pausingIds.add(id);
    this.resumingIds.delete(id);
    ac.abort();
    this.setMessage(id, '一時停止しています…');
  }

  private setMessage(id: string, message: string): void {
    const item = this.queue.find((q) => q.id === id);
    if (!item) return;
    item.message = message;
    this.emit('change', item);
  }

  /**
   * キューを進める。
   */
  private async tick(): Promise<void> {
    if (this.isProcessing || this.shuttingDown) return;
    this.isProcessing = true;
    try {
      const maxConcurrent = getConfigStore().get('maxConcurrentDownloads') ?? 2;
      while (true) {
        const now = Date.now();
        // 録画は放送を待たせると内容が欠けるため、同時実行数の枠に数えず、空きを待たずに始める
        const active = [...this.running.keys()].filter((id) => !this.queue.find((q) => q.id === id)?.isRecording).length;
        const next = this.queue.find(
          (q) =>
            q.status === DownloadStatusType.WAIT &&
            (this.retryAt.get(q.id) ?? 0) <= now &&
            (q.isRecording || (active < maxConcurrent && this.cooldownUntil <= now && !this.isSameFileRunning(q)))
        );
        if (!next) break;
        this.retryAt.delete(next.id);
        // WAIT → WATCH に先行して変更し、同一アイテムの重複起動を防ぐ
        next.status = DownloadStatusType.WATCH;
        this.runItem(next).catch((e) => {
          log.error('runItem unexpected error:', e);
        });
      }
      this.scheduleWake();
      void this.resolveNextTitle();
    } finally {
      this.isProcessing = false;
    }
  }

  /** 次に始める項目のタイトルがまだ分からなければ、調べて一覧に出す (視聴の扱いにならない API を使う) */
  private async resolveNextTitle(): Promise<void> {
    const next = this.queue.find((q) => q.status === DownloadStatusType.WAIT && !q.isRecording);
    if (!next || next.isLive || next.videoName !== next.videoId || this.titleChecked.has(next.videoId)) return;
    this.titleChecked.add(next.videoId);
    try {
      const xml = await NicoContext.get().http.getText(NicoEndpoint.thumbInfo(next.videoId), { noCookie: true });
      const title = ThumbInfoXmlReader.parse(xml)?.title;
      if (!title) return;
      for (const q of this.queue) {
        // 終わった項目の変更を知らせると、失敗の通知がもう一度出てしまう
        if (q.videoId !== next.videoId || q.videoName !== q.videoId || FINISHED_STATUSES.has(q.status)) continue;
        q.videoName = title;
        this.emit('change', q);
      }
    } catch (e) {
      log.warn(`title lookup failed (${next.videoId}):`, e);
    }
  }

  /** 待ち時間 (クールダウン・自動リトライ) が明ける時刻に、もう一度キューを進める */
  private scheduleWake(): void {
    if (this.wakeTimer) clearTimeout(this.wakeTimer);
    this.wakeTimer = null;
    const now = Date.now();
    const times = this.queue
      .filter((q) => q.status === DownloadStatusType.WAIT)
      .map((q) => Math.max(this.retryAt.get(q.id) ?? 0, q.isRecording ? 0 : this.cooldownUntil))
      .filter((t) => t > now);
    if (times.length === 0) return;
    this.wakeTimer = setTimeout(() => void this.tick(), Math.min(...times) - now);
  }

  /** 終わった・取り除いたアイテムの途中経過 (取得済みのセグメントなど) を捨てる */
  private forget(item: DownloadQueueItem): void {
    this.retryAt.delete(item.id);
    this.commentsDone.delete(item.id);
    if (!item.isLive) void this.removeVideoTemp(item.id);
    else if (!item.isRecording) void this.removeLiveTemp(item.id);
  }

  private videoTempDir(id: string): string {
    return path.join(videoTempRoot(), id);
  }

  private removeVideoTemp(id: string): Promise<void> {
    return this.removeTemp(id, () => fs.promises.rm(this.videoTempDir(id), { recursive: true, force: true }));
  }

  /** 一時フォルダを消す。同じアイテムの前の後片付けがまだなら、終わってから行う */
  private removeTemp(id: string, remove: () => Promise<void>): Promise<void> {
    const job = (this.tempCleanups.get(id) ?? Promise.resolve())
      .then(remove)
      .catch((e) => log.warn('download tempDir cleanup failed:', e))
      .finally(() => {
        if (this.tempCleanups.get(id) === job) this.tempCleanups.delete(id);
      });
    this.tempCleanups.set(id, job);
    return job;
  }

  /** 終わりかけで、同じ内容の登録を引き受けられないアイテムか (キャンセルの処理中、録画の停止・保存中、前回の録画の保存し直し) */
  private isEnding(item: DownloadQueueItem): boolean {
    if (item.hasUnsavedRecording || this.recordStops.get(item.id)?.signal.aborted) return true;
    if (item.isRecording && SAVING_STATUSES.has(item.status)) return true;
    const aborted = this.running.get(item.id)?.signal.aborted ?? false;
    return aborted && !this.pausingIds.has(item.id) && !this.resumingIds.has(item.id);
  }

  /** 同じ動画を同じフォルダへ書くジョブが実行中か (動画とコメントなど、種類が違っても同じファイルに触れる) */
  private isSameFileRunning(item: DownloadQueueItem): boolean {
    return this.queue.some(
      (q) => this.running.has(q.id) && q.videoId === item.videoId && q.saveDir === item.saveDir
    );
  }

  /** ライブラリ上の動画ファイル名から拡張子を除いたもの。同じフォルダにない・未登録なら null */
  private existingBaseName(videoId: string, baseDir: string): string | null {
    const uri = this.library.videoDao.getByKey(videoId, true)?.uri;
    if (!uri || path.dirname(uri) !== baseDir) return null;
    return path.basename(uri, path.extname(uri));
  }

  /**
   * 「コメントのみ」で取得した動画をライブラリに登録する。uri はコメントXML。
   * すでに動画ファイルを持つ記録があれば何もしない。コメントのみの記録があれば
   * 再生回数などを引き継いで情報だけ更新する。
   */
  private registerCommentOnly(
    watch: WatchPageInfo,
    baseDir: string,
    baseName: string,
    commentXmlPath: string,
    thumbImagePath: string
  ): void {
    const existing = this.library.videoDao.getByKey(watch.videoId, true);
    if (existing && !isCommentOnlyUri(existing.uri)) return;
    if (!fs.existsSync(commentXmlPath)) return;
    const now = new Date();
    const video: NNDDREVideo = {
      id: existing?.id ?? 0,
      uri: commentXmlPath,
      videoName: `${baseName}${VideoFileSuffix.COMMENT_XML}`,
      tagStrings: watch.tags,
      modificationDate: now,
      creationDate: existing?.creationDate ?? now,
      thumbUrl: findThumbImage(path.join(baseDir, baseName)) ?? thumbImagePath,
      playCount: existing?.playCount ?? 0,
      time: watch.duration,
      lastPlayDate: existing?.lastPlayDate ?? null,
      yetReading: existing?.yetReading ?? true,
      pubDate: watch.registeredAt ? new Date(watch.registeredAt) : null,
      isFavorite: existing?.isFavorite ?? false,
      description: watch.description ?? ''
    };
    this.library.videoDao.insertOrUpdate(video, this.library.videoDao.ensureFileDir(baseDir));
  }

  private async runItem(item: DownloadQueueItem): Promise<void> {
    const ac = new AbortController();
    this.running.set(item.id, ac);
    item.startTime = new Date();
    item.errorMessage = null;
    item.warning = undefined;
    item.message = '';
    try {
      if (item.isLive) {
        const job = this.runLiveItem(item, ac);
        if (item.isRecording) {
          this.recordJobs.set(item.id, job.catch(() => {}));
          setSleepBlocked('recording', true);
          try {
            await job;
          } finally {
            this.recordJobs.delete(item.id);
            setSleepBlocked('recording', this.recordJobs.size > 0);
          }
        } else {
          await job;
        }
        item.progress = 1;
        item.endTime = new Date();
        this.updateStatus(item, DownloadStatusType.SUCCESS);
        return;
      }
      this.updateStatus(item, DownloadStatusType.WATCH);
      // DLはユーザー操作起点の明示的な取得のため、hideWatchHistory設定に関わらず
      // ログイン経由 (v3) で取得する。ゲスト経由 (v3_guest) の threadKey は
      // nvComment API 側で INVALID_TOKEN 扱いされ、過去コメント全量取得に失敗するため。
      const watch = await WatchInfoHandler.fetchWatchInfoRaw(item.videoId, true);
      const watchFetchedAt = Date.now();
      item.videoName = watch.title;
      this.emit('change', item);

      const baseDir = item.saveDir;
      fs.mkdirSync(baseDir, { recursive: true });
      // 動画のみ指定 (「コメントのみ」取得済みへの動画追加)・コメントのみ・差分取得・取り直しは、動画の改題でファイル名が
      // ずれていても、再生時に付帯ファイルが見つかるよう、ライブラリ上のファイルと同じベース名で保存する
      const baseName =
        (item.isVideoOnly || item.isCommentOnly || item.keepFileName ? this.existingBaseName(watch.videoId, baseDir) : null) ??
        LocalFileNaming.baseName(watch.title, watch.videoId);
      const filePath = (suffix: string): string => path.join(baseDir, `${baseName}${suffix}`);
      const commentXmlPath = filePath(VideoFileSuffix.COMMENT_XML);
      const ownerXmlPath = filePath(VideoFileSuffix.OWNER_COMMENT_XML);
      const nowCommentJsonPath = filePath(VideoFileSuffix.NOW_COMMENT_JSON);
      const thumbImagePath = filePath(VideoFileSuffix.THUMB_IMAGE);
      const thumbInfoPath = filePath(VideoFileSuffix.THUMB_INFO_XML);
      const skipComments = item.isVideoOnly || item.skipComments || (item.isAudioOnly && (getConfigStore().get('skipCommentsOnAudioOnly') ?? false));
      // DL途中で設定が変わっても取得処理と完了検証の判定がずれないよう、ここで1回だけ読む
      const downloadAllComments = getConfigStore().get('downloadAllComments') ?? false;

      // コメント取得
      const commentsDone = this.commentsDone.has(item.id);
      if (!skipComments && !commentsDone) this.updateStatus(item, DownloadStatusType.COMMENT);
      /** コメントを取得・保存できなかった理由 */
      let commentError: { error: unknown } | null = null;
      /** コメントを最後まで取得できなかった (取得できた分は保存済み) */
      let commentIncomplete = false;

      // 今コメは全量取得より先に取る。全量取得は数分〜数時間かかり、その間に threadKey の期限が
      // 切れて失敗し、DL後検証が今コメJSON不足で commentOnly を再投入してしまうため
      // [NowComment].json: fetchComments (ストリーミング今コメ相当) の ID 一覧を保存
      // → ローカル再生時に fetchAllComments XML から今コメを再現するために使用
      if (!skipComments && !commentsDone && item.isCommentDiff) {
        // 差分取得: 設定「全コメントDL」に関わらず、既存XMLの最新コメントに届くまで遡ってマージする
        try {
          const { incomplete } = await CommentDiffUpdater.update(
            watch,
            { commentXml: commentXmlPath, ownerXml: ownerXmlPath, nowJson: nowCommentJsonPath },
            {
              refreshWatch: () => WatchInfoHandler.fetchWatchInfoRaw(item.videoId, true),
              signal: ac.signal,
              onProgress: (msg) => {
                item.message = msg;
                this.emit('change', item);
              }
            }
          );
          commentIncomplete = incomplete;
        } catch (e) {
          log.warn('comment diff failed:', e);
          commentError = { error: e };
        }
      } else if (!skipComments && !commentsDone) {
      try {
        const nowComments = await CommentClient.fetchComments(watch);
        LocalFileHandler.writeNowCommentJson(nowCommentJsonPath, toNowCommentIds(nowComments));
        // 全件取得オフ時は下のfetchAllCommentsブロックが実行されず通常コメントXMLが
        // 生成されないため、今コメの内容をそのまま通常コメントXMLとしても書き出す
        if (!downloadAllComments) {
          // 取得したのは直近の一部だけなので、保存済みのコメントは残して追記する
          saveComments(watch, { commentXml: commentXmlPath, ownerXml: ownerXmlPath }, nowComments, {
            replace: false,
            complete: connectsToSaved(commentXmlPath, nowComments),
            includesEasy: false
          });
        }
      } catch (e) {
        log.warn('now comment fetch failed (continuing):', e);
        // 全件取得オンなら、このあとの全件取得の結果で判断する
        if (!downloadAllComments) commentError = { error: e };
      }
      } // skipComments

      // コメント全量取得 (過去ログ含む — fetchAllComments でループ遡り)
      if (!skipComments && !commentsDone && !item.isCommentDiff && downloadAllComments) {
      try {
        const includeEasy = getConfigStore().get('downloadEasyComments') ?? false;
        const comments = await CommentClient.fetchAllComments(watch, {
          onIncomplete: () => {
            commentIncomplete = true;
          },
          includeEasy,
          comment429RetryWaitSec: getConfigStore().get('comment429RetryWaitSec') ?? 60,
          // threadKey は約8分で期限切れになるため、切れたら視聴情報を取り直して続きから再開する
          refreshWatch: () => WatchInfoHandler.fetchWatchInfoRaw(item.videoId, true),
          signal: ac.signal,
          onProgress: (msg) => {
            item.message = msg;
            this.emit('change', item);
          }
        });
        if (!ac.signal.aborted) {
          if (commentIncomplete) log.warn(`comments fetched partially, merging into the existing file (${watch.videoId})`);
          saveComments(watch, { commentXml: commentXmlPath, ownerXml: ownerXmlPath }, comments, {
            replace: !commentIncomplete,
            complete: !commentIncomplete,
            includesEasy: includeEasy
          });
        }
      } catch (e) {
        log.warn('comment download failed:', e);
        commentError = { error: e };
      }
      } // downloadAllComments

      // コメント取得中のキャンセル・一時停止は、取得処理が例外にせず途中で返る。ここで止めないと完了扱いになる
      if (ac.signal.aborted) throw new Error('aborted');
      if (!skipComments && !commentError && !commentIncomplete) this.commentsDone.add(item.id);
      // コメントだけの取得では、コメントの失敗がジョブの失敗になる (動画の取得では、動画を優先して続ける)
      if (item.isCommentOnly && commentError) throw commentError.error;
      if (commentError) item.warning = 'コメントを取得できませんでした';
      else if (commentIncomplete) item.warning = 'コメントを一部しか取得できませんでした';

      // サムネ取得 (動画のみ指定では取り直さない)
      if (!item.isVideoOnly) {
        this.updateStatus(item, DownloadStatusType.THUMB);
        try {
          const thumbUrl = watch.thumbnail.largeUrl || watch.thumbnail.url;
          await LocalFileHandler.downloadThumbnail(
            thumbUrl,
            thumbImagePath
          );
          LocalFileHandler.writeThumbInfoXml(thumbInfoPath, watch);
        } catch (e) {
          log.warn('thumb download failed (continuing):', e);
        }
        if (ac.signal.aborted) throw new Error('aborted');
      }

      // 動画ダウンロード (コメントのみモードでなければ)
      if (!item.isCommentOnly) {
        const ext = item.isAudioOnly ? 'm4a' : 'mp4';
        const outputPath = path.join(
          baseDir,
          `${baseName}.${ext}`
        );

        this.updateStatus(item, DownloadStatusType.VIDEO);
        // コメントの取得が長引くと、視聴情報に入っている配信用の鍵が切れている
        const videoWatch =
          Date.now() - watchFetchedAt > WATCH_KEY_REUSE_MS ? await WatchInfoHandler.fetchWatchInfoRaw(item.videoId, true) : watch;
        if (ac.signal.aborted) throw new Error('aborted');
        await this.downloadVideoWithFallback(item, videoWatch, outputPath, ac.signal);
        // ファイルが無いのに登録すると「DL済み」と表示され、自動DLの対象からも外れてしまう
        if (!fs.existsSync(outputPath)) {
          throw new Error(`ダウンロードした動画ファイルが見つかりません: ${outputPath}`);
        }

        // ライブラリに登録。再生の記録と登録日は、登録済みのものを引き継ぐ
        const existing = this.library.videoDao.getByKey(watch.videoId, true);
        if (
          existing &&
          !isCommentOnlyUri(existing.uri) &&
          mediaFilePriority(existing.uri) > mediaFilePriority(outputPath) &&
          fs.existsSync(existing.uri)
        ) {
          // 映像のあるファイルを、音声のみのファイルで置き換えない (1 つの動画につき 1 ファイルしか登録できない)
          log.info(`keep the registered video: ${existing.uri}`);
        } else {
          const now = new Date();
          const video: NNDDREVideo = {
            id: 0,
            uri: outputPath,
            videoName: `${baseName}.${ext}`,
            tagStrings: watch.tags,
            modificationDate: now,
            creationDate: existing?.creationDate ?? now,
            thumbUrl: findThumbImage(path.join(baseDir, baseName)) ?? thumbImagePath,
            playCount: existing?.playCount ?? 0,
            time: watch.duration,
            lastPlayDate: existing?.lastPlayDate ?? null,
            yetReading: existing?.yetReading ?? true,
            pubDate: watch.registeredAt ? new Date(watch.registeredAt) : null,
            isFavorite: existing?.isFavorite ?? false,
            description: watch.description ?? ''
          };
          this.library.videoDao.insertOrUpdate(video, this.library.videoDao.ensureFileDir(baseDir));
        }
      }

      // コメントのみ: 動画ファイルが無い動画をライブラリの「コメントのみ」タブに出すため、
      // コメントXMLを uri とした記録を登録・更新する (動画ファイルありの記録は触らない)
      if (item.isCommentOnly) {
        try {
          this.registerCommentOnly(
            watch,
            baseDir,
            baseName,
            commentXmlPath,
            thumbImagePath
          );
        } catch (e) {
          log.warn('comment-only library register failed (continuing):', e);
        }
      }

      // 付帯ファイルの検証: 不足ファイルがあれば補完キューに追加
      if (!item.isCommentOnly) {
        const missingSecondary: string[] = [];
        if (!skipComments) {
          if (downloadAllComments) {
            if (!fs.existsSync(commentXmlPath)) missingSecondary.push('コメントXML');
          }
          if (!fs.existsSync(nowCommentJsonPath)) missingSecondary.push('今コメJSON');
        }
        const commentsMissing = missingSecondary.length > 0;
        if (!fs.existsSync(thumbInfoPath)) missingSecondary.push('ThumbInfo');
        if (!fs.existsSync(thumbImagePath)) missingSecondary.push('サムネ');

        if (missingSecondary.length > 0) {
          log.warn(`DL後に不足ファイル検出 (${missingSecondary.join(', ')}) — commentOnly で再キュー`);
          this.enqueue({ videoId: watch.videoId, saveDir: baseDir, commentOnly: true, skipComments: !commentsMissing, source: 'internal' });
        }
      }

      item.progress = 1;
      item.endTime = new Date();
      if (item.warning) item.message = item.warning;
      this.updateStatus(item, DownloadStatusType.SUCCESS);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      item.errorMessage = msg;
      if (ac.signal.aborted) {
        if (this.pausingIds.delete(item.id)) {
          item.errorMessage = null;
          item.message = '';
          this.updateStatus(item, DownloadStatusType.PAUSED);
        } else if (this.resumingIds.delete(item.id)) {
          item.errorMessage = null;
          item.message = '';
          this.updateStatus(item, DownloadStatusType.WAIT);
        } else {
          this.updateStatus(item, DownloadStatusType.CANCELED);
        }
      } else if (item.hasUnsavedRecording) {
        log.error(`recording save failed ${item.videoId}:`, e);
        // 録画し直しても同じ内容は録れないので、自動では繰り返さず、録画データを残してユーザーの操作を待つ
        item.message = `録画を保存できませんでした。録画データは残っています。原因を取り除いてからリトライしてください (原因: ${toUserFriendlyErrorMessage(msg)})`;
        this.updateStatus(item, DownloadStatusType.FAIL);
      } else if (
        !isPermanentError(msg) &&
        item.retryCount < (getConfigStore().get('downloadRetryCount') ?? 3)
      ) {
        item.retryCount++;
        // 録画は待つ間の放送を録り逃すので、すぐにやり直す
        if (!item.isRecording) {
          const waitSec = RETRY_DELAYS_SEC[Math.min(item.retryCount, RETRY_DELAYS_SEC.length) - 1];
          this.retryAt.set(item.id, Date.now() + waitSec * 1000);
          item.message = `失敗したため、${waitSec}秒後にやり直します (${item.retryCount}回目)`;
        }
        log.warn(`download fail, retry ${item.retryCount}:`, msg);
        item.status = DownloadStatusType.WAIT;
        this.emit('change', item);
      } else {
        log.error(`download failed ${item.videoId}:`, e);
        this.updateStatus(item, DownloadStatusType.FAIL);
      }
    } finally {
      this.running.delete(item.id);
      this.pausingIds.delete(item.id);
      this.resumingIds.delete(item.id);
      if (item.status === DownloadStatusType.SUCCESS && !item.isRecording) {
        this.cooldownUntil = Date.now() + (getConfigStore().get('downloadCooldownMs') ?? 0);
      }
      this.tick();
    }
  }

  /**
   * 生放送 (タイムシフト) のダウンロード。動画・コメントXML・サムネ・動画情報を保存してライブラリに登録する。
   * 通常動画と取得経路が異なる (視聴WebSocket経由) ため、runItem から分岐して処理する。
   */
  private async runLiveItem(item: DownloadQueueItem, ac: AbortController): Promise<void> {
    const signal = ac.signal;
    // 失敗した項目をすぐリトライしたときなど、前回の後片付けと重ならないようにする
    await this.tempCleanups.get(item.id);
    const tempDir = this.liveTempDir(item.id);
    const record = item.isRecording ?? false;
    // 録画は終わっているが保存できていないもの。番組には接続せず、結合からやり直す
    const recover = record && isRecoverable(tempDir);
    const isWatching = (): boolean => LivePlayerManager.get().isWatching(item.videoId.toLowerCase());
    if (!record && isWatching()) {
      // 同じ番組を視聴していると、ダウンロード側の視聴開始で視聴ウィンドウが切断されるので、始めない。
      // 録画は放送を録り逃さないよう、失敗にせず LiveDownloader で視聴の終わりを待つ
      throw new Error('この番組を視聴ウィンドウで視聴しています。ウィンドウを閉じてからやり直してください。');
    }
    // コールバック内で更新するため、型の絞り込みで 'connect' に固定されないよう断言しておく
    let phase = 'connect' as LiveDownloadPhase;
    // 録画は先頭のタイムスタンプを揃える必要があるため常に mediabunny。タイムシフトは設定に従う
    const muxImpl = record ? 'mediabunny' : (getConfigStore().get('downloadMuxImplementation') ?? 'mediabunny');
    this.updateStatus(item, DownloadStatusType.WATCH);
    item.message = LIVE_PHASE_LABEL.connect;
    this.emit('change', item);
    const stop = new AbortController();
    if (record) this.recordStops.set(item.id, stop);
    let lastMergeEmit = 0;
    let keepTemp = false;
    let succeeded = false;
    let diskFull = false;
    const meter = new TransferMeter();
    const isFileIdTaken = (fileId: string): boolean => {
      const uri = this.library.videoDao.getByKey(fileId, true)?.uri;
      // フォルダごと見えないときは、ドライブが未接続なだけかもしれないので使用中とみなす
      return !!uri && (fs.existsSync(uri) || !fs.existsSync(path.dirname(uri)));
    };
    try {
      const callbacks: Pick<LiveDownloadOptions, 'isFileIdTaken' | 'onProgram' | 'onPhaseChange' | 'onMergeProgress'> = {
        isFileIdTaken,
        onProgram: (program) => {
          item.videoName = program.title;
          this.emit('change', item);
        },
        onPhaseChange: (p, detail) => {
          phase = p;
          meter.reset();
          item.message =
            p === 'merge' && muxImpl === 'mediabunny'
              ? 'mediabunnyで結合中'
              : detail
                ? `${LIVE_PHASE_LABEL[p]} (${detail})`
                : LIVE_PHASE_LABEL[p];
          const status = LIVE_PHASE_STATUS[p];
          if (status) this.updateStatus(item, status);
          else this.emit('change', item);
          if (p === 'merge') item.progress = 0.95;
        },
        onMergeProgress: (currentMs, totalMs) => {
          // 結合の進捗。呼ばれる回数が多いので、表示は一定間隔に間引く
          const now = Date.now();
          if (now - lastMergeEmit < 500) return;
          lastMergeEmit = now;
          const base = muxImpl === 'mediabunny' ? 'mediabunnyで結合中' : LIVE_PHASE_LABEL.merge;
          item.message = totalMs && totalMs > 0 ? `${base} ${Math.min(100, Math.floor((currentMs / totalMs) * 100))}%` : base;
          this.emit('change', item);
        }
      };
      const result = recover
        ? await LiveDownloader.recover({ tempDir, signal, ...callbacks })
        : await LiveDownloader.download(item.videoId.toLowerCase(), {
            ...callbacks,
            mode: record ? 'record' : 'timeshift',
            saveDir: item.saveDir,
            tempDir,
            signal,
            stopSignal: stop.signal,
            fromStart: item.recordFromStart ?? false,
            thumbnailUrl: item.liveThumbnailUrl,
            activateTimeshift: item.activateTimeshift ?? false,
            isWatching,
            onBlockedByViewer: () => this.emit('recordBlocked', item),
            onDiskFull: (full) => {
              diskFull = full;
              if (!full) return; // 録画が進めば、経過の表示に戻る
              item.message = `ドライブの空きが無いため、録画が止まっています。空きを増やしてください (${path.parse(tempDir).root})`;
              this.emit('change', item);
              this.emit('recordDiskFull', item, path.parse(tempDir).root);
            },
            onProgress: (done, total, bytes) => {
              if (total <= 0) return;
              const pct = done / total;
              // 映像→音声の順に 0〜0.45、0.45〜0.9 (結合・コメント・サムネは残り)
              item.progress = phase === 'audio_segments' ? 0.45 + pct * 0.45 : pct * 0.45;
              item.message = `${LIVE_PHASE_LABEL[phase]} ${(item.progress * 100).toFixed(1)}% (${done}/${total}) ${meter.add(bytes, total - done)}`.trimEnd();
              this.emit('change', item);
            },
            onRecordProgress: (p) => {
              // 停止要求後は「停止しています」、空きが無い間はその知らせの表示を上書きしない
              if (stop.signal.aborted || diskFull) return;
              // 長さの分からない処理なので進捗バーは動かさず、メッセージで経過を見せる
              item.message = `${LIVE_PHASE_LABEL.recording} ${formatElapsed(p.elapsedSec)} (${(p.bytes / 1024 / 1024).toFixed(0)} MB) コメント${p.comments}件`;
              this.emit('change', item);
            }
          });

      const durationSec = result.durationSec;
      const existing = this.library.videoDao.getByKey(result.fileId, true);
      const now = new Date();
      const video: NNDDREVideo = {
        id: 0,
        uri: result.videoPath,
        videoName: path.basename(result.videoPath),
        tagStrings: result.program.tags,
        modificationDate: now,
        creationDate: existing?.creationDate ?? now,
        thumbUrl: result.thumbPath,
        playCount: existing?.playCount ?? 0,
        time: durationSec,
        lastPlayDate: existing?.lastPlayDate ?? null,
        yetReading: existing?.yetReading ?? true,
        pubDate: result.program.beginTimeMs > 0 ? new Date(result.program.beginTimeMs) : null,
        isFavorite: existing?.isFavorite ?? false,
        description: result.program.description
      };
      this.library.videoDao.insertOrUpdate(video, this.library.videoDao.ensureFileDir(item.saveDir));
      succeeded = true;
      item.hasUnsavedRecording = false;
      const warnings: string[] = [];
      if (result.interruptedReason && !stop.signal.aborted) warnings.push(`途中までの録画です (${result.interruptedReason})`);
      if (result.commentsIncomplete) warnings.push('コメントを一部しか取得できませんでした');
      if (warnings.length > 0) {
        item.warning = warnings.join('。');
        item.message = item.warning;
      }
    } catch (e) {
      const recoverable = record && isRecoverable(tempDir);
      // 何も録れていないうちに停止した場合は、キャンセル扱いにする (失敗としてリトライすると録画が始まり直す)
      if (record && stop.signal.aborted && !recoverable) ac.abort();
      // 録画できた分が残っているなら、中間ファイルを消さずに保存し直せるようにする
      keepTemp = recoverable && !signal.aborted;
      item.hasUnsavedRecording = keepTemp;
      throw e;
    } finally {
      this.recordStops.delete(item.id);
      // 一時停止・アプリの終了・取得の失敗で止まったタイムシフトは、取得済みの分を残して続きから始める。結合の失敗は最初からやり直す
      const paused = this.pausingIds.has(item.id) || this.resumingIds.has(item.id);
      const fetchFailed = !signal.aborted && phase !== 'merge' && phase !== 'done' && !succeeded;
      if (!keepTemp && (record || (!paused && !fetchFailed))) await this.removeLiveTemp(item.id);
    }
  }

  /**
   * 動画本体のダウンロード。
   * useNativeVideoDownloader が有効ならまずネイティブHLS実装 (yt-dlp非依存) を試し、
   * 失敗時 (キャンセルを除く) は yt-dlp にフォールバックする。
   */
  private async downloadVideoWithFallback(
    item: DownloadQueueItem,
    watch: WatchPageInfo,
    outputPath: string,
    signal: AbortSignal
  ): Promise<void> {
    const useNative = getConfigStore().get('useNativeVideoDownloader') ?? true;

    const tempDir = this.videoTempDir(item.id);
    // キャンセルした項目をすぐリトライしたときなど、前回の後片付けと重ならないようにする
    await this.tempCleanups.get(item.id);
    const removeTemp = (): Promise<void> => this.removeVideoTemp(item.id);
    let phase = 'session' as VideoDownloadPhase;
    const meter = new TransferMeter();
    /** 一時停止・セグメントの取得失敗・保存先への置き換えの失敗では、取得済みのセグメントを残して続きから始める。結合の失敗などは最初からやり直す */
    const removeTempUnlessResumable = async (): Promise<void> => {
      const paused = this.pausingIds.has(item.id) || this.resumingIds.has(item.id);
      const segmentFailed = !signal.aborted && phase !== 'merge' && phase !== 'done';
      if (!paused && !segmentFailed) await removeTemp();
    };

    if (item.isAudioOnly) {
      if (!useNative) {
        throw new Error(
          '音声のみのダウンロードは yt-dlp ではできません。設定の「ネイティブHLSダウンロードを優先する」を有効にしてください。'
        );
      }
      try {
        await VideoDownloader.download(watch, {
          outputPath,
          tempDir,
          signal,
          audioOnly: true,
          onPhaseChange: (p) => {
            phase = p;
            meter.reset();
            item.message = phase === 'merge' ? '音声セグメント結合中' : NATIVE_PHASE_LABEL[phase];
            const status = NATIVE_PHASE_STATUS[phase];
            if (status) {
              this.updateStatus(item, status);
            } else {
              this.emit('change', item);
            }
            if (phase === 'merge') item.progress = 0.95;
          },
          onProgress: (done, total, bytes) => {
            if (total <= 0) return;
            const pct = done / total;
            item.progress = pct * 0.9;
            item.message = `${NATIVE_PHASE_LABEL['audio_segments']} ${(item.progress * 100).toFixed(1)}% (${done}/${total}) ${meter.add(bytes, total - done)}`.trimEnd();
            this.emit('change', item);
          }
        });
      } finally {
        await removeTempUnlessResumable();
      }
      return;
    }

    if (useNative) {
      const muxImpl = getConfigStore().get('downloadMuxImplementation') ?? 'mediabunny';
      try {
        await VideoDownloader.download(watch, {
          outputPath,
          tempDir,
          signal,
          onPhaseChange: (p) => {
            phase = p;
            meter.reset();
            item.message = phase === 'merge'
              ? (muxImpl === 'mediabunny' ? 'mediabunnyで結合中' : NATIVE_PHASE_LABEL[phase])
              : NATIVE_PHASE_LABEL[phase];
            const status = NATIVE_PHASE_STATUS[phase];
            if (status) {
              this.updateStatus(item, status);
            } else {
              this.emit('change', item);
            }
            if (phase === 'merge') item.progress = 0.95;
          },
          onProgress: (done, total, bytes) => {
            if (total <= 0) return;
            const pct = done / total;
            item.progress = phase === 'audio_segments' ? 0.5 + pct * 0.5 : pct * 0.5;
            item.message = `${NATIVE_PHASE_LABEL[phase]} ${(item.progress * 100).toFixed(1)}% (${done}/${total}) ${meter.add(bytes, total - done)}`.trimEnd();
            this.emit('change', item);
          }
        });
        return;
      } catch (e) {
        if (signal.aborted) throw e;
        if (phase === 'replace') throw e; // yt-dlp で取り直しても、同じ保存先に置けない
        if (muxImpl === 'mediabunny') {
          log.error(`native video download (mediabunny mux) failed for ${item.videoId}:`, e);
          throw e; // 動作検証中はyt-dlpフォールバックさせず原因を明示する
        }
        const msg = e instanceof Error ? e.message : String(e);
        log.warn(`native video download failed for ${item.videoId}, falling back to yt-dlp:`, msg);
        item.message = `内蔵の方法でダウンロードできなかったため、yt-dlp でやり直します (原因: ${toUserFriendlyErrorMessage(msg)})`;
        item.progress = 0;
        this.updateStatus(item, DownloadStatusType.VIDEO);
        await removeTemp();
      } finally {
        await removeTempUnlessResumable();
      }
    }

    try {
      await YtDlpDownloader.download(watch.videoId, {
        outputPath,
        tempDir,
        signal,
        onProgress: (percent, speed, eta) => {
          item.progress = percent / 100;
          item.message = speed ? `${percent.toFixed(1)}% ${speed}${eta ? ` 残り ${eta}` : ''}` : `${percent.toFixed(1)}%`;
          this.emit('change', item);
        }
      });
    } finally {
      await removeTemp();
    }
  }

  private updateStatus(
    item: DownloadQueueItem,
    status: DownloadStatusTypeValue
  ): void {
    item.status = status;
    if (status === DownloadStatusType.CANCELED) item.message = ''; // 途中経過の「45.0% (…)」などを残さない
    if (FINISHED_STATUSES.has(status)) this.forget(item);
    this.emit('change', item);
  }
}
