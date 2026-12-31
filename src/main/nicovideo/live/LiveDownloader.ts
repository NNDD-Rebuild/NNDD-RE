import fs from 'node:fs';
import path from 'node:path';
import type { LiveEvent, LiveProgramInfo, NNDDREComment } from '@shared/types';
import { VideoFileSuffix } from '@shared/constants/paths';
import { extractBracketedVideoId } from '@shared/utils/videoId';
import type { CookieSession } from '../auth/CookieStore';
import { NicoContext } from '../NicoContext';
import { NicoApiError } from '../NicoHttp';
import { NicoHeaders } from '@shared/constants';
import { createLogger } from '../../util/Logger';
import { M3U8Parser } from '../video/M3U8Parser';
import { VideoDownloader, type VideoDownloadPhase } from '../video/VideoDownloader';
import { MediabunnyMuxer } from '../video/MediabunnyMuxer';
import type { HlsFetcher } from '../video/HlsFetcher';
import { LocalFileHandler, LocalFileNaming } from '../video/LocalFileHandler';
import { LiveSession, cookieMatches, type LiveStreamCookie } from './LiveSession';
import { LiveRecorder, type RecordProgress, type RecordResult } from './LiveRecorder';
import {
  listRecordedSegments,
  readManifest,
  readRecordedComments,
  writeManifest,
  writeRecordedComments,
  type RecordedSegments
} from './RecordingStore';
import {
  LIVE_ORIGIN,
  LiveUnavailableError,
  TIMESHIFT_ACTIVATION_REQUIRED,
  activateTimeshift,
  describeUnavailable,
  fetchLiveWatchPage
} from './LiveWatchPage';

const log = createLogger('LiveDownloader');

/** 視聴WebSocketの stream メッセージが届くまで待つ上限 */
const STREAM_WAIT_MS = 30_000;
/** 同じ番組の前の録画が視聴をやめたか、確かめる間隔 */
const RELEASE_POLL_MS = 500;
/** 映像の取得後に過去コメントの取得完了を待つとき、この間 1 件も増えなければあきらめる (コメントが多い番組は時間がかかる) */
const COMMENT_STALL_MS = 3 * 60_000;
/** 動画の先頭よりこれ以内だけ前のコメントは、先頭に寄せて残す */
const COMMENT_LEAD_MS = 5000;
/** 動画の終わりよりこれ以内だけ後のコメントは残す */
const COMMENT_TRAIL_MS = 2000;
/** 録画の終了後、最後のコメントが届くのを待つ時間 */
const COMMENT_TAIL_MS = 2000;
/** 放送開始待ちで番組ページを確認する間隔 */
const START_WAIT_POLL_MS = 10_000;
/** 放送開始の予定時刻をこれだけ過ぎても始まらなければ、待つのをやめる */
const START_WAIT_GRACE_MS = 60 * 60_000;
/** 放送開始待ちの間、通信エラーがこれだけ続いたら待つのをやめる */
const START_WAIT_OUTAGE_MS = 30 * 60_000;
/** 録画の接続を始めるときの、通信エラーでのやり直し回数と間隔 */
const RECORD_CONNECT_RETRIES = 10;
const RECORD_CONNECT_RETRY_MS = 5000;
/** CDN からの取得の制限時間。通信が切れたときに応答待ちのまま止まらないようにする */
const PLAYLIST_TIMEOUT_MS = 15_000;
const SEGMENT_TIMEOUT_MS = 60_000;
/** 録画では、切断中の停止操作で長く待たせないよう短くする (放送に追いつける速度なら十分な時間) */
const RECORD_SEGMENT_TIMEOUT_MS = 20_000;
/** 録画中に取り込む過去コメントの上限 (録画の開始前後を埋める程度でよい) */
const RECORD_ARCHIVE_MAX_MESSAGES = 3000;
/** 録画中に、途中経過 (番組情報・開始時刻) とコメントを中間フォルダへ書き出す間隔 */
const MANIFEST_SAVE_MS = 10_000;
const COMMENTS_SAVE_MS = 60_000;

export type LiveDownloadPhase = VideoDownloadPhase | 'connect' | 'waiting' | 'recording' | 'comment' | 'thumb';

/**
 * timeshift: 終了済み番組のタイムシフトを保存する
 * record: 放送中の番組を録画する (番組の終了か停止まで)
 */
export type LiveDownloadMode = 'timeshift' | 'record';

export interface LiveDownloadOptions {
  mode: LiveDownloadMode;
  /** 保存先ディレクトリ */
  saveDir: string;
  /** セグメント保存用の中間ディレクトリ */
  tempDir: string;
  /** 中断 (保存せずに終わる) */
  signal: AbortSignal;
  /** 録画の停止要求 (ここまでの録画を保存して終わる)。record のみ */
  stopSignal?: AbortSignal;
  /**
   * 放送開始からの録画 (追っかけ再生。プレミアム会員のみ)。record のみ。
   * 使えなかった場合は今からの録画にせず、エラーで終わる
   */
  fromStart?: boolean;
  /** サムネイルの URL。番組情報から取れない (放送中でサムネ未設定など) ときの代わりに、一覧で見えていたものを渡す */
  thumbnailUrl?: string;
  /**
   * タイムシフトが未予約・未視聴のとき、予約と視聴開始を自動で行うか。
   * 視聴開始で視聴期限のカウントが始まり取り消せないため、ユーザーが了承した場合のみ true にする
   */
  activateTimeshift: boolean;
  onPhaseChange?: (phase: LiveDownloadPhase, detail?: string) => void;
  /** セグメントの進捗 (映像→音声の順に、それぞれ done/total が 0 から進む)。timeshift のみ */
  onProgress?: (done: number, total: number, bytes: number) => void;
  /** 結合 (mux) の進捗 (処理した位置 ms / 全体の長さ ms。分からなければ null) */
  onMergeProgress?: (currentMs: number, totalMs: number | null) => void;
  /** 録画の進捗。record のみ */
  onRecordProgress?: (p: RecordProgress & { comments: number }) => void;
  /** 番組情報が分かった時点 (タイトルを DL リストに出すため) */
  onProgram?: (program: LiveProgramInfo) => void;
  /** 保存用のID (lv123 / lv123-2) が、ライブラリの別のファイルで使われているか */
  isFileIdTaken: (fileId: string) => boolean;
  /** その番組を視聴ウィンドウで視聴中か。視聴中は録画を始めずに待つ。record のみ */
  isWatching?: () => boolean;
  /** 視聴中のため録画を始められず、待ち始めたとき (1 回だけ)。record のみ */
  onBlockedByViewer?: () => void;
  /** 録画を書き込むドライブの空きが無くなったとき (true) と、書き込めるようになったとき (false)。空きができるまで録画は進まない */
  onDiskFull?: (full: boolean) => void;
}

/** 録画の保存し直し (LiveDownloader.recover) に使う指定 */
export type LiveRecoverOptions = Pick<
  LiveDownloadOptions,
  'tempDir' | 'signal' | 'onPhaseChange' | 'onMergeProgress' | 'onProgram' | 'isFileIdTaken'
>;

export interface LiveDownloadResult {
  program: LiveProgramInfo;
  /** ファイル名に付けたID。同じ番組を保存済みなら枝番が付く (lv123-2) */
  fileId: string;
  baseName: string;
  videoPath: string;
  thumbPath: string;
  commentCount: number;
  /** 保存した動画の長さ (秒) */
  durationSec: number;
  /** 過去コメントを最後まで取得できなかった */
  commentsIncomplete?: boolean;
  /** 放送の終わりまで録画できなかったときの理由 */
  interruptedReason?: string;
}

/** 結合中の動画に付ける拡張子 */
const PART_SUFFIX = '.part';

/** これから保存する動画の名前 */
interface NewLiveFile {
  fileId: string;
  /** 拡張子を除いたパス */
  basePath: string;
  videoPath: string;
}

/** 待てば直る見込みのあるエラー (通信断・サーバー側の一時的なエラー) か */
function isTransientError(e: unknown): boolean {
  if (e instanceof LiveUnavailableError) return false;
  if (!(e instanceof NicoApiError)) return true;
  return e.httpStatus >= 500 || e.httpStatus === 408 || e.httpStatus === 429;
}

/** ms 待つ。中断・停止で早く戻る */
function waitOrStop(ms: number, opts: Pick<LiveDownloadOptions, 'signal' | 'stopSignal'>): Promise<void> {
  return new Promise<void>((resolve) => {
    const signals = [opts.signal, ...(opts.stopSignal ? [opts.stopSignal] : [])];
    if (signals.some((sg) => sg.aborted)) return resolve();
    const done = (): void => {
      clearTimeout(timer);
      for (const sg of signals) sg.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    for (const sg of signals) sg.addEventListener('abort', done);
  });
}

/** unix ms → M/D HH:MM */
function formatClock(ms: number): string {
  const d = new Date(ms);
  const pad = (n: number): string => String(n).padStart(2, '0');
  return `${d.getMonth() + 1}/${d.getDate()} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/**
 * 生放送を動画ファイルとコメントXMLに保存する (終了済みのタイムシフト、または放送中の録画)。
 *
 * 視聴WebSocket (LiveSession) で HLS の URL と署名Cookieを受け取り、
 * タイムシフトは通常の動画DLと同じセグメント取得・結合 (VideoDownloader) を使う。
 * 放送中の録画は LiveRecorder でプレイリストを追いかけて保存し、終了後に結合する。
 * 視聴セッション (keepSeat) は取得が終わるまで維持する。
 */
export class LiveDownloader {
  /** 保存中のファイルが使っている保存用ID (同じ番組を同時に保存しても、同じ名前にしないため) */
  private static readonly reservedFileIds = new Set<string>();

  /** 視聴セッションを使っている番組 (録画・タイムシフトの取得中)。同じ番組は同時に1つしか視聴できない */
  private static readonly activePrograms = new Map<string, symbol>();

  /** その番組を録画・ダウンロード中か (放送開始待ちは含まない) */
  static isActive(programId: string): boolean {
    return this.activePrograms.has(programId);
  }

  static async download(programId: string, opts: LiveDownloadOptions): Promise<LiveDownloadResult> {
    // 待機中や録画中にアカウントを切り替えられても、始めたときのアカウントのまま続ける
    const account = NicoContext.get().cookieStore.current();
    // 予約録画などで放送開始前に呼ばれることがあるので、始まるまで待つ
    if (opts.mode === 'record') await this.waitForOnAir(programId, opts, account);
    // 録画を停止してすぐ録り直すときや、視聴ウィンドウで視聴中のときは、視聴が終わるまで待つ
    if (opts.mode === 'record') await this.waitForRelease(programId, opts);
    if (this.activePrograms.has(programId)) throw new Error('この番組はすでに録画・ダウンロード中です');
    const token = Symbol(programId);
    this.activePrograms.set(programId, token);
    // 結合中に同じ番組の次の録画が始まっていることがあるので、自分の分だけを消す
    const release = (): void => {
      if (this.activePrograms.get(programId) === token) this.activePrograms.delete(programId);
    };
    try {
      return await this.downloadProgram(programId, opts, account, release);
    } finally {
      release();
    }
  }

  private static async downloadProgram(
    programId: string,
    opts: LiveDownloadOptions,
    account: CookieSession,
    /** 視聴をやめたら呼ぶ (同じ番組をまた視聴できるようになる) */
    release: () => void
  ): Promise<LiveDownloadResult> {
    const { signal } = opts;
    const record = opts.mode === 'record';
    opts.onPhaseChange?.('connect');

    const comments = new Map<string, NNDDREComment>();
    let cookies: LiveStreamCookie[] = [];
    // クロージャ内で差し替えるため、型の絞り込みが効くローカル変数ではなくオブジェクトに持つ
    const live: { session: LiveSession | null; streamUri: string } = { session: null, streamUri: '' };
    const streamChangeListeners: Array<() => void> = [];

    let onStream: (uri: string) => void = () => {};
    let onFatal: (e: Error) => void = () => {};
    let onArchiveDone: (complete: boolean) => void = () => {};
    let onEnded: (reason: string) => void = () => {};
    const streamPromise = new Promise<string>((resolve, reject) => {
      onStream = resolve;
      onFatal = reject;
    });
    const archivePromise = new Promise<boolean>((resolve) => {
      onArchiveDone = resolve;
    });
    const endedPromise = new Promise<string>((resolve) => {
      onEnded = resolve;
    });
    // streamPromise を待つ前に reject されても未処理扱いにならないようにする
    streamPromise.catch(() => {});

    let gotStream = false;
    /** 録画中に視聴セッションが切れた理由 (番組の終了を除く) */
    let sessionError: string | undefined;
    const addComments = (list: NNDDREComment[]): void => {
      for (const c of list) {
        // 転送コメントは保存しない。番号が転送元の番組のもので、この番組のコメントと重なる
        if (c.forwarded) continue;
        const key = c.no > 0 ? String(c.no) : `${c.date}/${c.vposMs}/${c.userId}/${c.text}`;
        if (!comments.has(key)) comments.set(key, c);
      }
    };
    const handleEvent = (ev: LiveEvent): void => {
      switch (ev.type) {
        case 'stream':
          live.streamUri = ev.uri;
          if (!gotStream && ev.uri) {
            if (record && opts.fromStart && !ev.chasePlay) {
              onFatal(new Error('追っかけ再生を利用できないため、最初からの録画はできませんでした (プレミアム会員のみ)'));
              break;
            }
            gotStream = true;
            onStream(ev.uri);
          } else if (gotStream) {
            for (const cb of streamChangeListeners) cb();
          }
          break;
        case 'archiveComments':
          addComments(ev.comments);
          if (ev.done) onArchiveDone(!ev.incomplete);
          break;
        case 'comments':
          addComments(ev.comments);
          break;
        case 'accessRestricted':
          if (gotStream) onEnded(ev.message);
          else onFatal(new Error(ev.message));
          break;
        case 'state':
          if (ev.state === 'error' || ev.state === 'ended') {
            if (gotStream && ev.temporary) {
              // 視聴の接続は続いている。本当に映像が途切れたときは、取得の失敗が続くことで分かる
              log.warn(`server error while downloading (continuing): ${ev.message}`);
            } else if (gotStream) {
              if (ev.state === 'error') sessionError ??= ev.message || '視聴セッションが切れました';
              onEnded(ev.message || ev.state);
            } else onFatal(new Error(ev.message || '視聴セッションを開始できませんでした'));
          }
          break;
        default:
          break;
      }
    };

    const openSession = async (): Promise<Awaited<ReturnType<LiveSession['start']>>> => {
      const session = new LiveSession(
        programId,
        handleEvent,
        (c) => {
          cookies = c;
        },
        record
          ? {
              account,
              fetchAllComments: true,
              // 最初から録画するときは、開始以降のコメントが全部要る
              archiveMaxMessages: opts.fromStart ? undefined : RECORD_ARCHIVE_MAX_MESSAGES,
              startWithChasePlay: opts.fromStart
            }
          : { account, fetchAllComments: true }
      );
      live.session = session;
      try {
        return await session.start();
      } catch (e) {
        session.stop();
        live.session = null;
        throw e;
      }
    };

    try {
      let started;
      try {
        started = record ? await this.retryConnect(openSession, opts) : await openSession();
      } catch (e) {
        const message = e instanceof Error ? e.message : String(e);
        // 録画は放送中の番組が対象なので、タイムシフトの予約は関係しない
        if (record || !message.includes(`[${TIMESHIFT_ACTIVATION_REQUIRED}]`)) throw e;
        if (!opts.activateTimeshift) {
          throw new Error('タイムシフトの予約と視聴開始が必要です。生放送タブから視聴開始するか、確認の上でダウンロードしてください。');
        }
        log.info(`activate timeshift: ${programId}`);
        await activateTimeshift(programId, account);
        started = await openSession();
      }
      if (record && started.isTimeshift) {
        throw new Error('この番組は放送が終了しているため録画できません (タイムシフトとしてダウンロードしてください)');
      }
      if (!record && !started.isTimeshift) {
        throw new Error('放送中の番組はタイムシフトとしてダウンロードできません (録画してください)');
      }
      const program = started.program;
      opts.onProgram?.(program);
      log.info(`start ${opts.mode} ${programId}: ${program.title}`);

      // 録画の停止が押されたら、接続の途中でも待たずに終わる
      const waitSignal = record && opts.stopSignal ? AbortSignal.any([signal, opts.stopSignal]) : signal;
      const streamUri = await this.waitFor(streamPromise, STREAM_WAIT_MS, waitSignal, 'ストリームの取得がタイムアウトしました');
      const fetcher = this.createFetcher(() => cookies, record ? RECORD_SEGMENT_TIMEOUT_MS : SEGMENT_TIMEOUT_MS);
      // 保存先を使えないときは、録画・取得を始める前に失敗させる
      fs.mkdirSync(opts.saveDir, { recursive: true });
      // 番組情報のサムネは、放送中でサムネ未設定だとコミュニティアイコン (404 のことがある) になるので、一覧で見えていたものを優先する
      const thumbnailUrl = opts.thumbnailUrl || program.thumbnailUrl;

      if (record) {
        const rec = await this.recordOnAir({
          opts,
          programId,
          program,
          thumbnailUrl,
          streamUri,
          fetcher,
          live,
          streamChangeListeners,
          endedPromise,
          comments
        });
        const stoppedAt = Date.now();
        // 最後のコメントを受け取ったら視聴をやめる。結合を待つと、その間は同じ番組を録画できない
        const commentsComplete = await this.waitForLastComments(opts, stoppedAt, archivePromise, comments);
        live.session?.stop();
        live.session = null;
        release();
        await writeRecordedComments(opts.tempDir, [...comments.values()]).catch((e) =>
          log.warn('recording checkpoint failed (continuing):', e)
        );
        const result = await this.saveRecording({
          opts,
          saveDir: opts.saveDir,
          programId,
          program,
          thumbnailUrl,
          segments: rec,
          startTimeMs: rec.startTimeMs,
          endTimeMs: rec.endTimeMs,
          durationSec: rec.durationSec,
          loadComments: async () => [...comments.values()]
        });
        result.commentsIncomplete = !commentsComplete;
        if (rec.stopReason === 'error') result.interruptedReason = '通信エラーが続いたため';
        else if (rec.stopReason === 'program-ended') result.interruptedReason = sessionError;
        return result;
      }

      const masterText = await fetcher.getText(streamUri, signal);
      const master = M3U8Parser.parseMaster(masterText, streamUri);
      log.info(`master playlist: streams=${master.streams.length} audios=${master.audios.length}`);
      if (master.streams.length === 0) {
        log.warn(`master playlist (head): ${masterText.slice(0, 500)}`);
        throw new Error('受信した映像の形式が想定と異なるため、保存できません');
      }
      return await this.withNewFile(programId, program, opts.saveDir, opts.isFileIdTaken, async (file) => {
        const info = await VideoDownloader.downloadFromMaster(master, {
          outputPath: file.videoPath,
          tempDir: opts.tempDir,
          signal,
          fetcher,
          onPhaseChange: (phase, detail) => opts.onPhaseChange?.(phase, detail),
          onProgress: opts.onProgress,
          onMergeProgress: opts.onMergeProgress
        });
        // 予定の時刻は実際の映像の長さと合わないことがある (公式番組など) ので、映像の長さを使う
        const durationSec =
          Math.round(info.durationSec) ||
          (program.endTimeMs > program.beginTimeMs ? Math.round((program.endTimeMs - program.beginTimeMs) / 1000) : 0);

        // 過去コメント (視聴セッションが取得を進めている)
        opts.onPhaseChange?.('comment');
        const commentsComplete = await this.waitForArchive(archivePromise, comments, signal);
        live.session?.stop();
        live.session = null;
        // コメントの位置は番組の基準時刻からなので、映像の先頭の時刻が分かれば、そこからの位置に引き直す
        // (公式番組は、基準時刻が映像の先頭より前のことがある)
        const commentList = info.startTimeMs
          ? this.toRecordedComments([...comments.values()], program, info.startTimeMs)
          : [...comments.values()];
        const result = await this.saveSideFiles({ opts, file, programId, program, thumbnailUrl, commentList, durationSec });
        return { ...result, commentsIncomplete: !commentsComplete };
      });
    } finally {
      live.session?.stop();
    }
  }

  /**
   * 結合できずに残った録画 (結合の失敗・録画中のアプリ終了) を、中間フォルダの内容から保存し直す。
   * ニコニコへの接続は使わない (サムネイルの取得だけ試みる)
   */
  static async recover(opts: LiveRecoverOptions): Promise<LiveDownloadResult> {
    const manifest = readManifest(opts.tempDir);
    const segments = listRecordedSegments(opts.tempDir);
    if (!manifest || !segments) throw new Error('保存し直せる録画データが残っていません');
    log.info(
      `recover recording ${manifest.programId}: video=${segments.videoSegmentPaths.length} audio=${segments.audioSegmentPaths.length}`
    );
    opts.onProgram?.(manifest.program);
    return this.saveRecording({
      opts,
      saveDir: manifest.saveDir,
      programId: manifest.programId,
      program: manifest.program,
      thumbnailUrl: manifest.thumbnailUrl,
      segments,
      startTimeMs: manifest.startTimeMs,
      endTimeMs: manifest.endTimeMs,
      durationSec: manifest.durationSec,
      loadComments: async () => readRecordedComments(opts.tempDir)
    });
  }

  /** 録画したセグメントを結合し、コメント・サムネイルと一緒に保存する */
  private static async saveRecording(args: {
    opts: LiveRecoverOptions;
    saveDir: string;
    programId: string;
    program: LiveProgramInfo;
    thumbnailUrl: string;
    segments: RecordedSegments;
    startTimeMs: number;
    endTimeMs: number | undefined;
    durationSec: number;
    loadComments: () => Promise<NNDDREComment[]>;
  }): Promise<LiveDownloadResult> {
    const { opts, programId, program, segments } = args;
    opts.onPhaseChange?.('merge');
    fs.mkdirSync(args.saveDir, { recursive: true });
    return this.withNewFile(programId, program, args.saveDir, opts.isFileIdTaken, async (file) => {
      // 結合中にアプリが終了しても壊れた動画が残らないよう、別の拡張子で書いてから名前を変える
      const partPath = `${file.videoPath}${PART_SUFFIX}`;
      // 録画は先頭のタイムスタンプが番組開始からの経過時間なので、0 に揃えて結合する (mediabunny のみ対応)
      await MediabunnyMuxer.merge({
        ...segments,
        outputPath: partPath,
        tempDir: opts.tempDir,
        normalizeStart: true,
        signal: opts.signal,
        onProgress: opts.onMergeProgress
      });
      await fs.promises.rename(partPath, file.videoPath);
      // 録画の先頭からの位置に引き直し、録画の範囲外 (停止してから結合が終わるまでの分など) のコメントは落とす
      const commentList = this.toRecordedComments(
        await args.loadComments(),
        program,
        args.startTimeMs,
        args.endTimeMs ?? args.startTimeMs + args.durationSec * 1000
      );
      return this.saveSideFiles({
        opts,
        file,
        programId,
        program,
        thumbnailUrl: args.thumbnailUrl,
        commentList,
        durationSec: Math.round(args.durationSec)
      });
    });
  }

  /** コメントXML・サムネイル・動画情報を動画の隣に保存する */
  private static async saveSideFiles(args: {
    opts: Pick<LiveDownloadOptions, 'onPhaseChange'>;
    file: NewLiveFile;
    programId: string;
    program: LiveProgramInfo;
    thumbnailUrl: string;
    commentList: NNDDREComment[];
    durationSec: number;
  }): Promise<LiveDownloadResult> {
    const { opts, file, programId, program, thumbnailUrl, commentList, durationSec } = args;
    commentList.sort((a, b) => a.vposMs - b.vposMs || a.no - b.no);
    LocalFileHandler.writeCommentXml(
      `${file.basePath}${VideoFileSuffix.COMMENT_XML}`,
      commentList,
      programId,
      programId,
      'main'
    );
    log.info(`comments saved: ${commentList.length}`);

    opts.onPhaseChange?.('thumb');
    const thumbPath = `${file.basePath}${VideoFileSuffix.THUMB_IMAGE}`;
    log.info(`thumbnail: ${thumbnailUrl}`);
    try {
      await LocalFileHandler.downloadThumbnail(thumbnailUrl, thumbPath);
      LocalFileHandler.writeLiveThumbInfoXml(
        `${file.basePath}${VideoFileSuffix.THUMB_INFO_XML}`,
        { ...program, thumbnailUrl },
        commentList.length,
        durationSec
      );
    } catch (e) {
      log.warn('live thumb save failed (continuing):', e);
    }

    return {
      program,
      fileId: file.fileId,
      baseName: path.basename(file.basePath),
      videoPath: file.videoPath,
      thumbPath,
      commentCount: commentList.length,
      durationSec
    };
  }

  /**
   * まだ使われていない保存名を決めて fn を実行する。同じ番組を保存済みなら、上書きせずに枝番を付ける
   * (録画を途中から始め直した場合など、前の録画にしか無い部分が失われるため)。
   * fn が失敗したら、作りかけのファイルを消す (必ず新しい名前なので、既存のファイルは消えない)
   */
  private static async withNewFile<T>(
    programId: string,
    program: LiveProgramInfo,
    saveDir: string,
    isTaken: (fileId: string) => boolean,
    fn: (file: NewLiveFile) => Promise<T>
  ): Promise<T> {
    const usedIds = new Set(
      fs
        .readdirSync(saveDir)
        .filter((name) => !name.endsWith(PART_SUFFIX))
        .map((name) => extractBracketedVideoId(name))
    );
    let fileId = programId;
    for (let n = 2; usedIds.has(fileId) || this.reservedFileIds.has(fileId) || isTaken(fileId); n++) {
      fileId = `${programId}-${n}`;
    }
    this.reservedFileIds.add(fileId);
    const basePath = path.join(saveDir, LocalFileNaming.baseName(program.title, fileId));
    const videoPath = `${basePath}.mp4`;
    try {
      return await fn({ fileId, basePath, videoPath });
    } catch (e) {
      for (const suffix of [
        '.mp4',
        `.mp4${PART_SUFFIX}`,
        VideoFileSuffix.COMMENT_XML,
        VideoFileSuffix.THUMB_IMAGE,
        VideoFileSuffix.THUMB_INFO_XML
      ]) {
        await fs.promises.rm(`${basePath}${suffix}`, { force: true }).catch((err) => {
          log.warn('incomplete file cleanup failed:', err);
        });
      }
      throw e;
    } finally {
      this.reservedFileIds.delete(fileId);
    }
  }

  /**
   * 同じ番組の視聴 (前の録画・視聴ウィンドウ) が終わるまで待つ。
   * 視聴中に録画を始めると、視聴ウィンドウが切断される。失敗にすると、視聴を終えても録画が始まらない
   */
  private static async waitForRelease(programId: string, opts: LiveDownloadOptions): Promise<void> {
    let blocker: 'recording' | 'viewer' | null = null;
    let notified = false;
    while (true) {
      const next = this.activePrograms.has(programId) ? 'recording' : opts.isWatching?.() ? 'viewer' : null;
      if (!next) return;
      if (next !== blocker) {
        blocker = next;
        if (next === 'recording') opts.onPhaseChange?.('waiting', '前の録画が終わるのを待っています');
        else opts.onPhaseChange?.('connect', '視聴中のため待っています。視聴ウィンドウを閉じると録画を始めます');
      }
      if (next === 'viewer' && !notified) {
        notified = true;
        log.info(`record is waiting for the viewer to close: ${programId}`);
        opts.onBlockedByViewer?.();
      }
      await waitOrStop(RELEASE_POLL_MS, opts);
      if (opts.signal.aborted) throw new Error('aborted');
      if (opts.stopSignal?.aborted) throw new Error('接続前に録画を中止しました');
    }
  }

  /** 録画の視聴セッションを始める。通信エラーなら少し待ってやり直す (一瞬の切断で録画の機会を逃さないため) */
  private static async retryConnect<T>(connect: () => Promise<T>, opts: LiveDownloadOptions): Promise<T> {
    for (let attempt = 1; ; attempt++) {
      try {
        return await connect();
      } catch (e) {
        if (!isTransientError(e) || attempt > RECORD_CONNECT_RETRIES) throw e;
        log.warn(`record connect failed (${attempt}/${RECORD_CONNECT_RETRIES}), retrying:`, e);
        await waitOrStop(RECORD_CONNECT_RETRY_MS, opts);
        if (opts.signal.aborted) throw new Error('aborted');
        if (opts.stopSignal?.aborted) throw new Error('接続前に録画を中止しました');
      }
    }
  }

  /**
   * 放送が始まるまで待つ (番組ページに視聴 WebSocket の URL が出るまで)。
   * 録画の停止が押されたら、まだ何も録っていないのでエラーで終わる
   */
  private static async waitForOnAir(programId: string, opts: LiveDownloadOptions, account: CookieSession): Promise<void> {
    const stopSignal = opts.stopSignal;
    let announced = false;
    let failingSince = 0;
    while (true) {
      if (opts.signal.aborted) throw new Error('aborted');
      let page: Awaited<ReturnType<typeof fetchLiveWatchPage>>;
      try {
        page = await fetchLiveWatchPage(programId, account);
        failingSince = 0;
      } catch (e) {
        // 長時間待つ間の一時的な通信エラーでは、待つのをやめない
        if (failingSince === 0) failingSince = Date.now();
        if (!isTransientError(e) || Date.now() - failingSince > START_WAIT_OUTAGE_MS) throw e;
        log.warn('waiting for on air: page fetch failed, retrying:', e);
        opts.onPhaseChange?.('waiting', '通信エラーのため再試行中');
        await waitOrStop(START_WAIT_POLL_MS, opts);
        if (stopSignal?.aborted) throw new Error('放送の開始前に録画を中止しました');
        continue;
      }
      if (page.webSocketUrl) return;
      if (page.program.status !== 'RELEASED') throw new Error(describeUnavailable(page));
      const begin = page.program.beginTimeMs;
      if (begin > 0 && Date.now() > begin + START_WAIT_GRACE_MS) {
        throw new Error('放送の開始予定時刻を過ぎても番組が始まりませんでした');
      }
      if (!announced) {
        announced = true;
        opts.onProgram?.(page.program);
        log.info(`wait for on air: ${programId} (begin=${begin > 0 ? new Date(begin).toISOString() : '?'})`);
      }
      opts.onPhaseChange?.('waiting', begin > 0 ? `${formatClock(begin)} 開始予定` : undefined);
      await waitOrStop(START_WAIT_POLL_MS, opts);
      if (stopSignal?.aborted) throw new Error('放送の開始前に録画を中止しました');
    }
  }

  /** 放送中の番組を録画する (結合はしない)。コメントは視聴セッションが集めている */
  private static async recordOnAir(args: {
    opts: LiveDownloadOptions;
    programId: string;
    program: LiveProgramInfo;
    thumbnailUrl: string;
    streamUri: string;
    fetcher: HlsFetcher;
    live: { session: LiveSession | null; streamUri: string };
    streamChangeListeners: Array<() => void>;
    endedPromise: Promise<string>;
    comments: Map<string, NNDDREComment>;
  }): Promise<RecordResult> {
    const { opts, fetcher, live, comments } = args;
    const stopSignal = opts.stopSignal ?? new AbortController().signal;

    // アプリが終了しても次回起動時に保存できるよう、途中経過を書き出しておく。失敗しても録画は続ける
    const saveManifest = (p: { startTimeMs: number; endTimeMs: number; durationSec: number }): Promise<void> =>
      writeManifest(opts.tempDir, {
        program: args.program,
        programId: args.programId,
        saveDir: opts.saveDir,
        thumbnailUrl: args.thumbnailUrl,
        startTimeMs: p.startTimeMs,
        endTimeMs: p.endTimeMs,
        durationSec: p.durationSec
      });
    let lastManifestAt = 0;
    let lastCommentsAt = 0;
    let saving: Promise<void> | null = null;
    const checkpoint = (p: { startTimeMs: number; endTimeMs: number; durationSec: number }): void => {
      const now = Date.now();
      if (saving || now - lastManifestAt < MANIFEST_SAVE_MS) return;
      lastManifestAt = now;
      const withComments = now - lastCommentsAt >= COMMENTS_SAVE_MS;
      if (withComments) lastCommentsAt = now;
      saving = (async () => {
        await saveManifest(p);
        if (withComments) await writeRecordedComments(opts.tempDir, [...comments.values()]);
      })()
        .catch((e) => log.warn('recording checkpoint failed (continuing):', e))
        .finally(() => {
          saving = null;
        });
    };

    opts.onPhaseChange?.('recording');
    const rec = await LiveRecorder.record({
      fetcher,
      streamUri: () => live.streamUri || args.streamUri,
      onStreamUriChange: (cb) => args.streamChangeListeners.push(cb),
      ended: args.endedPromise,
      signal: opts.signal,
      stopSignal,
      tempDir: opts.tempDir,
      onProgress: (p) => opts.onRecordProgress?.({ ...p, comments: comments.size }),
      onDiskFull: opts.onDiskFull,
      onCheckpoint: checkpoint
    });
    log.info(
      `recording stopped (${rec.stopReason}) fromStart=${opts.fromStart ?? false} ` +
        `startOffsetFromProgramBegin=${args.program.beginTimeMs > 0 ? Math.round((rec.startTimeMs - args.program.beginTimeMs) / 1000) : '?'}s`
    );
    // 結合に失敗しても保存し直せるよう、最終の状態を書いておく
    await saving;
    try {
      await saveManifest(rec);
      await writeRecordedComments(opts.tempDir, [...comments.values()]);
    } catch (e) {
      log.warn('recording checkpoint failed (continuing):', e);
    }
    return rec;
  }

  /**
   * 過去コメントの取得が終わるのを待つ。コメントが増えている間は待ち続け、止まったらあきらめる
   * @returns 全件取得できたか
   */
  private static async waitForArchive(
    archivePromise: Promise<boolean>,
    comments: ReadonlyMap<string, NNDDREComment>,
    signal: AbortSignal
  ): Promise<boolean> {
    while (true) {
      const before = comments.size;
      try {
        return await this.waitFor(archivePromise, COMMENT_STALL_MS, signal, '');
      } catch (e) {
        if (signal.aborted) throw e;
        if (comments.size > before) continue;
        log.warn(`comment archive wait ended without completion (${comments.size} comments):`, e);
        return false;
      }
    }
  }

  /**
   * 録画の停止後、最後のコメントが届くのを待つ
   * @returns 必要な過去コメントを取得できたか
   */
  private static async waitForLastComments(
    opts: LiveDownloadOptions,
    stoppedAt: number,
    archivePromise: Promise<boolean>,
    comments: Map<string, NNDDREComment>
  ): Promise<boolean> {
    opts.onPhaseChange?.('comment');
    const tailMs = COMMENT_TAIL_MS - (Date.now() - stoppedAt);
    if (tailMs > 0) await new Promise<void>((resolve) => setTimeout(resolve, tailMs));
    if (!opts.fromStart) return true;
    // 最初から録画したときは、録画の開始以降の過去コメントを取り切るまで待つ
    return this.waitForArchive(archivePromise, comments, opts.signal);
  }

  /** コメントを、動画の先頭を 0 とする位置に引き直す。転送コメントと、動画の範囲外のコメントは除く */
  private static toRecordedComments(
    comments: NNDDREComment[],
    program: LiveProgramInfo,
    startTimeMs: number,
    endTimeMs = Infinity
  ): NNDDREComment[] {
    const base = program.vposBaseTimeMs;
    const out: NNDDREComment[] = [];
    for (const c of comments) {
      if (c.forwarded) continue;
      // vpos は番組の基準時刻からの位置。基準時刻が不明なら投稿時刻で代用する
      const absMs = base > 0 ? base + c.vposMs : c.date * 1000;
      const rel = absMs - startTimeMs;
      if (rel < -COMMENT_LEAD_MS || absMs > endTimeMs + COMMENT_TRAIL_MS) continue;
      out.push({ ...c, vposMs: Math.max(0, rel) });
    }
    return out;
  }

  /** 署名Cookie (パス別) を付けて CDN から取得する */
  private static createFetcher(getCookies: () => LiveStreamCookie[], segmentTimeoutMs: number): HlsFetcher {
    const request = async (url: string, timeoutMs: number, signal?: AbortSignal): Promise<Response> => {
      const timeout = AbortSignal.timeout(timeoutMs);
      const target = new URL(url);
      const cookie = getCookies()
        .filter((c) => cookieMatches(c, target))
        .map((c) => `${c.name}=${c.value}`)
        .join('; ');
      const res = await NicoContext.get().http.fetch(url, {
        headers: {
          'User-Agent': NicoHeaders.USER_AGENT,
          Origin: LIVE_ORIGIN,
          Referer: `${LIVE_ORIGIN}/`,
          ...(cookie ? { Cookie: cookie } : {})
        },
        noCookie: true,
        noCookieReceive: true,
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
        timeoutMs: 0
      });
      if (!res.ok) throw new Error(`GET ${url} failed: HTTP ${res.status}`);
      return res;
    };
    return {
      getText: async (url, signal) => (await request(url, PLAYLIST_TIMEOUT_MS, signal)).text(),
      getBinary: async (url, signal) => Buffer.from(await (await request(url, segmentTimeoutMs, signal)).arrayBuffer())
    };
  }

  private static waitFor<T>(p: Promise<T>, timeoutMs: number, signal: AbortSignal, timeoutMessage: string): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => finish(() => reject(new Error(timeoutMessage || 'timeout'))), timeoutMs);
      const onAbort = (): void => finish(() => reject(new Error('aborted')));
      const finish = (fn: () => void): void => {
        clearTimeout(timer);
        signal.removeEventListener('abort', onAbort);
        fn();
      };
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener('abort', onAbort);
      p.then(
        (v) => finish(() => resolve(v)),
        (e) => finish(() => reject(e))
      );
    });
  }
}
