import fs from 'node:fs';
import path from 'node:path';
import type { HlsSegment } from '@shared/types';
import { createLogger } from '../../util/Logger';
import { M3U8Parser } from '../video/M3U8Parser';
import { SegmentDownloader } from '../video/SegmentDownloader';
import type { HlsFetcher } from '../video/HlsFetcher';
import { SegmentKeyLoader } from '../video/segmentKeys';

const log = createLogger('LiveRecorder');

/** プレイリストを取り直す間隔の範囲 (ms)。target duration の半分を基準にする */
const POLL_MIN_MS = 500;
const POLL_MAX_MS = 3000;
/** セグメントを同時に取得する数 */
const SEGMENT_CONCURRENCY = 4;
/** 通信が切れても、この時間までは回復を待って録画を続ける */
const MAX_OUTAGE_MS = 30 * 60_000;
/** 最初の取得に失敗しているとき、あきらめるまでの時間 */
const MAX_START_OUTAGE_MS = 2 * 60_000;
/** 失敗が続いている間の、取り直す間隔の上限 */
const FAILURE_RETRY_MAX_MS = 10_000;
/** この回数続けて失敗するたびに、映像・音声の URL を取り直す */
const REFRESH_URLS_EVERY_FAILURES = 5;
/** 番組終了を知ってから、ENDLIST が見えなくても取得をやめるまでの猶予 */
const ENDED_GRACE_MS = 20_000;
/** 番組終了後に取得の失敗が続いたとき、残りをあきらめるまでの時間 */
const ENDED_RETRY_MS = 2 * 60_000;
/** 最後に取得できたのが番組終了のこれ以上前なら、終わり際が欠けたとみなす */
const ENDED_GAP_MS = 10_000;
/** PROGRAM-DATE-TIME が無いとき、通し番号が戻ったままこれだけ続いたら、番号が振り直されたとみなす (古い応答が混ざっただけなら、すぐ追いつく) */
const SEQ_RESET_CONFIRM_MS = 15_000;

export interface RecordProgress {
  /** 録画できた映像の長さ (秒) */
  elapsedSec: number;
  /** 取得したバイト数 (映像+音声) */
  bytes: number;
}

export interface RecordContext {
  fetcher: HlsFetcher;
  /** 現在の master playlist の URL (再接続で変わることがある) */
  streamUri: () => string;
  /** master playlist の URL が変わったとき (再接続) に呼ばれる登録 */
  onStreamUriChange: (cb: () => void) => void;
  /** 番組の終了、または視聴セッションが切れたときに解決する (reject しない) */
  ended: Promise<string>;
  /** 中断 (録画を破棄する) */
  signal: AbortSignal;
  /** 停止 (ここまでの録画を保存する) */
  stopSignal: AbortSignal;
  /** セグメント保存用の中間ディレクトリ */
  tempDir: string;
  onProgress?: (p: RecordProgress) => void;
  /** 録画を書き込むドライブの空きが無くなったとき (true) と、書き込めるようになったとき (false) に呼ぶ */
  onDiskFull?: (full: boolean) => void;
  /** セグメントを保存するたびに、録画の先頭・終わりの時刻 (unix ms) と長さ (秒) を知らせる */
  onCheckpoint?: (p: { startTimeMs: number; endTimeMs: number; durationSec: number }) => void;
}

export interface RecordResult {
  videoInitPath: string;
  videoSegmentPaths: string[];
  audioInitPath: string;
  audioSegmentPaths: string[];
  /** 録画の先頭の時刻 (unix ms)。コメントの vpos をこの位置基準に引き直すために使う */
  startTimeMs: number;
  /** 録画の終わりの時刻 (unix ms)。取得できなかった区間があると、先頭 + 長さより後になる */
  endTimeMs: number;
  /** 録画できた映像の長さ (秒) */
  durationSec: number;
  stopReason: 'endlist' | 'program-ended' | 'stopped' | 'error';
}

/** 映像 1 本 or 音声 1 本の録画状態 */
class TrackRecorder {
  readonly files: string[] = [];
  initPath: string | null = null;
  /** 取得済みの最大のメディアシーケンス番号 */
  private lastSeq = -1;
  /** ファイル名に使う番号 = メディアシーケンス番号 + これ。番号が振り直されても、ファイル名の順を録画の順に保つ */
  private fileNoOffset = 0;
  /** 通し番号が戻った状態を最初に見た時刻。戻っていなければ 0 */
  private rewoundAt = 0;
  private mapUrl = '';
  /** 最後に保存したセグメントの終わりの時刻 (unix ms)。PROGRAM-DATE-TIME が無ければ undefined */
  endTimeMs: number | undefined;
  firstProgramDateTimeMs: number | undefined;
  /** 最初に取得したときの壁時計の時刻と、そのとき手に入れた分の長さ (PROGRAM-DATE-TIME が無いときの推定用) */
  firstFetchWallMs = 0;
  firstWindowSec = 0;
  durationSec = 0;
  bytes = 0;
  private readonly keys: SegmentKeyLoader;

  constructor(
    readonly name: 'video' | 'audio',
    private readonly dir: string,
    private readonly fetcher: HlsFetcher,
    private readonly getUrl: () => string,
    private readonly signal: AbortSignal
  ) {
    this.keys = new SegmentKeyLoader(fetcher, signal);
    fs.mkdirSync(dir, { recursive: true });
  }

  /**
   * プレイリストを 1 回取得し、まだ持っていないセグメントを保存する。
   * 追っかけ再生で最初から録るときは窓が番組の長さ分あるので、並列で取得する
   * @param shouldStop true を返したら、取得済みの分まで保存して戻る
   */
  async poll(
    shouldStop: () => boolean,
    onProgress: () => void
  ): Promise<{ endList: boolean; targetDuration: number }> {
    const url = this.getUrl();
    const text = await this.fetcher.getText(url, this.signal);
    const v = M3U8Parser.parseVariant(text, url);
    if (this.firstFetchWallMs === 0) {
      this.firstFetchWallMs = Date.now();
      this.firstWindowSec = v.segments.reduce((sum, s) => sum + s.duration, 0);
      log.info(
        `${this.name}: first playlist segments=${v.segments.length} window=${this.firstWindowSec.toFixed(0)}s ` +
          `seq=${v.mediaSequence} firstPdt=${v.segments[0]?.programDateTimeMs ? new Date(v.segments[0].programDateTimeMs).toISOString() : '-'}`
      );
    }

    if (!this.initPath && v.mapUrl) {
      const initPath = path.join(this.dir, 'init.mp4');
      const buf = await this.fetcher.getBinary(v.mapUrl, this.signal);
      fs.writeFileSync(initPath, buf);
      this.initPath = initPath;
      this.mapUrl = v.mapUrl;
      this.bytes += buf.length;
    } else if (this.initPath && v.mapUrl && v.mapUrl !== this.mapUrl) {
      await this.checkInitChange(this.initPath, v.mapUrl);
    }
    this.detectRenumbering(v.segments, v.mediaSequence);

    const todo: Array<{ seq: number; seg: HlsSegment }> = [];
    v.segments.forEach((seg, i) => {
      const seq = v.mediaSequence + i;
      if (seq > this.lastSeq) todo.push({ seq, seg });
    });
    for (let i = 0; i < todo.length; i += SEGMENT_CONCURRENCY) {
      if (shouldStop()) break;
      const chunk = todo.slice(i, i + SEGMENT_CONCURRENCY);
      if (this.lastSeq >= 0 && chunk[0].seq > this.lastSeq + 1) {
        log.warn(`${this.name}: segments missing (${this.lastSeq + 1}..${chunk[0].seq - 1})`);
      }
      await Promise.all(chunk.map(({ seq, seg }) => this.downloadSegment(seq, seg)));
      for (const { seq, seg } of chunk) {
        const file = path.join(this.dir, segmentFileName(seq + this.fileNoOffset));
        this.lastSeq = seq;
        this.files.push(file);
        this.durationSec += seg.duration;
        this.bytes += fs.statSync(file).size;
        if (this.firstProgramDateTimeMs === undefined && seg.programDateTimeMs !== undefined) {
          this.firstProgramDateTimeMs = seg.programDateTimeMs;
        }
        const startMs = seg.programDateTimeMs ?? this.endTimeMs;
        if (startMs !== undefined) this.endTimeMs = startMs + seg.duration * 1000;
      }
      onProgress();
    }
    return { endList: v.endList, targetDuration: v.targetDuration };
  }

  /** 初期化セグメントの URL が変わったとき、中身も変わっていればログに残す (結合には最初のものを使う) */
  private async checkInitChange(initPath: string, mapUrl: string): Promise<void> {
    const buf = await this.fetcher.getBinary(mapUrl, this.signal);
    this.mapUrl = mapUrl;
    if (buf.equals(fs.readFileSync(initPath))) return;
    log.warn(`${this.name}: init segment changed after seq=${this.lastSeq} (映像の設定が変わった可能性があります)`);
    // 結合した動画がここから乱れたときに調べられるよう、残しておく
    fs.writeFileSync(path.join(this.dir, `init-after-${this.lastSeq + this.fileNoOffset}.mp4`), buf);
  }

  /** 配信側の都合で通し番号が小さい値から振り直されたら、続きとして保存できるようにする (しないと、元の番号に追いつくまで録画が止まる) */
  private detectRenumbering(segments: HlsSegment[], mediaSequence: number): void {
    if (segments.length === 0 || this.lastSeq < 0) return;
    if (mediaSequence + segments.length - 1 >= this.lastSeq) {
      this.rewoundAt = 0;
      return;
    }
    if (this.rewoundAt === 0) this.rewoundAt = Date.now();
    // 時刻が分かれば、保存済みの続きにあたるセグメントから録る。0.5 秒は時刻の丸めの分
    const end = this.endTimeMs;
    let first = 0;
    if (end !== undefined && segments[0].programDateTimeMs !== undefined) {
      let t = segments[0].programDateTimeMs;
      first = segments.findIndex((s) => {
        const start = s.programDateTimeMs ?? t;
        t = start + s.duration * 1000;
        return start >= end - 500;
      });
      if (first < 0) return;
    } else if (Date.now() - this.rewoundAt < SEQ_RESET_CONFIRM_MS) {
      return;
    }
    const nextSeq = mediaSequence + first;
    log.warn(`${this.name}: media sequence was renumbered (${this.lastSeq} -> ${nextSeq})`);
    this.fileNoOffset += this.lastSeq + 1 - nextSeq;
    this.lastSeq = nextSeq - 1;
    this.rewoundAt = 0;
  }

  private async downloadSegment(seq: number, seg: HlsSegment): Promise<void> {
    const { key, iv } = await this.keys.load(seg, seq);
    await SegmentDownloader.downloadOne(
      { ...seg, filename: segmentFileName(seq + this.fileNoOffset) },
      { outputDir: this.dir, key, iv, fetcher: this.fetcher, signal: this.signal, maxRetries: 2, retryWaitMs: 500 }
    );
  }
}

/** 書き込み先のドライブの空きが無いことによる失敗か */
function isDiskFullError(e: unknown): boolean {
  for (let cur = e; cur instanceof Error; cur = cur.cause) {
    const { code } = cur as NodeJS.ErrnoException;
    if (code === 'ENOSPC' || code === 'EDQUOT') return true;
  }
  return false;
}

function segmentFileName(seq: number): string {
  return `${String(seq).padStart(8, '0')}.m4s`;
}

/**
 * 放送中の番組を HLS から録画する。
 *
 * master playlist から最高画質の映像・音声を選び、それぞれの playlist を繰り返し取得して
 * 新しいセグメントを保存していく。ENDLIST、番組の終了、または停止要求で終わる。
 * 結合 (mp4 化) は呼び出し側で行う。
 */
export class LiveRecorder {
  static async record(ctx: RecordContext): Promise<RecordResult> {
    const urls = { video: '', audio: '' };
    const refreshUrls = async (): Promise<void> => {
      const masterUri = ctx.streamUri();
      const text = await ctx.fetcher.getText(masterUri, ctx.signal);
      const master = M3U8Parser.parseMaster(text, masterUri);
      if (master.streams.length === 0) {
        log.warn(`master playlist (head): ${text.slice(0, 500)}`);
        throw new Error('受信した映像の形式が想定と異なるため、保存できません');
      }
      const video = [...master.streams].sort((a, b) => b.bandwidth - a.bandwidth)[0];
      const audio = master.audios.find((a) => a.groupId === video.audioGroupId) ?? master.audios[0];
      if (!audio) throw new Error('音声ストリームが見つかりません');
      urls.video = video.url;
      urls.audio = audio.url;
      log.info(`record variants: bandwidth=${video.bandwidth} resolution=${video.resolution}`);
    };
    // 録画を始めた直後の短い通信エラーで、録画全体を失敗にしない
    const startedAt = Date.now();
    for (let failures = 1; ; failures++) {
      try {
        await refreshUrls();
        break;
      } catch (e) {
        if (ctx.signal.aborted || ctx.stopSignal.aborted || Date.now() - startedAt >= MAX_START_OUTAGE_MS) throw e;
        log.warn(`first playlist failed (${failures}):`, e);
        await sleep(Math.min(FAILURE_RETRY_MAX_MS, failures * 1000), ctx.signal, ctx.stopSignal);
      }
    }
    // 再接続で stream が送り直されたら、新しい URL に差し替える (失敗しても今の URL で続ける)
    ctx.onStreamUriChange(() => {
      refreshUrls().catch((e) => log.warn('refresh variant urls failed:', e));
    });

    const video = new TrackRecorder('video', path.join(ctx.tempDir, 'video'), ctx.fetcher, () => urls.video, ctx.signal);
    const audio = new TrackRecorder('audio', path.join(ctx.tempDir, 'audio'), ctx.fetcher, () => urls.audio, ctx.signal);

    let programEndedAt = 0;
    void ctx.ended.then((reason) => {
      programEndedAt = Date.now();
      log.info(`program ended: ${reason}`);
    });

    // 映像・音声のうち早い方の先頭が、結合後の先頭 (mediabunny で 0 に揃える) になる
    const firstPdts = (): number[] =>
      [video.firstProgramDateTimeMs, audio.firstProgramDateTimeMs].filter((t): t is number => t !== undefined);
    const startTime = (): number => {
      const pdts = firstPdts();
      return pdts.length > 0 ? Math.min(...pdts) : Math.round(video.firstFetchWallMs - video.firstWindowSec * 1000);
    };

    const endTime = (): number => {
      const ends = [video.endTimeMs, audio.endTimeMs].filter((t): t is number => t !== undefined);
      return ends.length > 0 ? Math.max(...ends) : startTime() + video.durationSec * 1000;
    };

    const reportProgress = (): void => {
      ctx.onProgress?.({ elapsedSec: video.durationSec, bytes: video.bytes + audio.bytes });
      if (video.files.length > 0 && audio.files.length > 0) {
        ctx.onCheckpoint?.({ startTimeMs: startTime(), endTimeMs: endTime(), durationSec: video.durationSec });
      }
    };

    let diskFull = false;
    const setDiskFull = (full: boolean): void => {
      if (diskFull === full) return;
      diskFull = full;
      ctx.onDiskFull?.(full);
    };

    const runTrack = async (t: TrackRecorder): Promise<RecordResult['stopReason']> => {
      let failures = 0;
      let failingSince = 0;
      /** 最後に成功したプレイリスト取得を始めた時刻。ここまでに配信された分は保存できている */
      let fetchedAt = 0;
      while (true) {
        if (ctx.signal.aborted) throw new Error('aborted');
        if (ctx.stopSignal.aborted) return 'stopped';
        let intervalMs = POLL_MIN_MS * 2;
        const pollAt = Date.now();
        const bytesBefore = t.bytes;
        try {
          const r = await t.poll(() => ctx.stopSignal.aborted, reportProgress);
          if (t.bytes > bytesBefore) setDiskFull(false);
          failures = 0;
          fetchedAt = pollAt;
          reportProgress();
          if (r.endList) return 'endlist';
          // 1 回の取得に何分もかかることがある (最初から録画するとき)。終了後のプレイリストを読むまでは終わらない
          if (programEndedAt > 0 && pollAt - programEndedAt > ENDED_GRACE_MS) return 'program-ended';
          intervalMs = Math.min(POLL_MAX_MS, Math.max(POLL_MIN_MS, r.targetDuration * 500));
        } catch (e) {
          if (ctx.signal.aborted) throw e;
          failures++;
          if (failures === 1) failingSince = Date.now();
          const outageMs = Date.now() - failingSince;
          log.warn(`${t.name} poll failed (${failures}, ${Math.round(outageMs / 1000)}s):`, e);
          if (isDiskFullError(e)) setDiskFull(true);
          if (outageMs >= MAX_OUTAGE_MS) return 'error';
          intervalMs = Math.min(FAILURE_RETRY_MAX_MS, failures * 1000);
          if (failures % REFRESH_URLS_EVERY_FAILURES === 0) {
            await refreshUrls().catch((err) => log.warn('refresh variant urls failed:', err));
          }
        }
        if (failures > 0 && programEndedAt > 0 && Date.now() - Math.max(programEndedAt, failingSince) > ENDED_RETRY_MS) {
          return fetchedAt > programEndedAt - ENDED_GAP_MS ? 'program-ended' : 'error';
        }
        await sleep(intervalMs, ctx.signal, ctx.stopSignal);
      }
    };

    const [videoReason, audioReason] = await Promise.all([runTrack(video), runTrack(audio)]);
    const stopReason = videoReason === 'error' || audioReason === 'error' ? 'error' : videoReason;

    if (!video.initPath || !audio.initPath || video.files.length === 0 || audio.files.length === 0) {
      throw new Error('録画できた映像・音声がありません');
    }

    const startTimeMs = startTime();
    if (firstPdts().length === 0) {
      log.warn('PROGRAM-DATE-TIME が無いため、録画の開始時刻を取得時刻から推定します');
    }
    log.info(
      `record finished (${stopReason}): video=${video.files.length} audio=${audio.files.length} ` +
        `duration=${video.durationSec.toFixed(1)}s start=${new Date(startTimeMs).toISOString()}`
    );
    return {
      videoInitPath: video.initPath,
      videoSegmentPaths: video.files,
      audioInitPath: audio.initPath,
      audioSegmentPaths: audio.files,
      startTimeMs,
      endTimeMs: endTime(),
      durationSec: video.durationSec,
      stopReason
    };
  }
}

/** ms 待つ。中断・停止で早く戻る (中断は呼び出し側が次のループで検出する) */
function sleep(ms: number, ...signals: AbortSignal[]): Promise<void> {
  return new Promise((resolve) => {
    if (signals.some((s) => s.aborted)) {
      resolve();
      return;
    }
    const done = (): void => {
      clearTimeout(timer);
      for (const s of signals) s.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    for (const s of signals) s.addEventListener('abort', done);
  });
}
