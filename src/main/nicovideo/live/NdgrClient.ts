import { fromBinary, type DescMessage, type MessageShape } from '@bufbuild/protobuf';
import { sizeDelimitedDecodeStream } from '@bufbuild/protobuf/wire';
import { NicoHeaders } from '@shared/constants';
import { createLogger } from '../../util/Logger';
import {
  type ChunkedMessage,
  type PackedSegment,
  ChunkedEntrySchema,
  ChunkedMessageSchema,
  PackedSegmentSchema
} from './gen/dwango/nicolive/chat/service/edge/payload_pb';

const log = createLogger('NdgrClient');

/** 同一メッセージの重複配信を弾くため覚えておく meta.id の上限 */
const SEEN_ID_LIMIT = 5000;
/** 連続失敗がこの回数を超えたら onError を通知する (その後も再試行は続ける) */
const MAX_FAILURES = 5;
/** 再試行の間隔の上限 */
const RETRY_MAX_DELAY_MS = 30_000;
/** 失敗がこれだけ続いたら、再試行をやめる。中断した位置から受信を再開するのも、この時間以内のときだけ */
const MAX_OUTAGE_MS = 35 * 60_000;
/** 過去コメントの取得に失敗したときの再試行の回数 */
const FETCH_RETRIES = 5;
/** 受信中に何も届かない状態がこれだけ続いたら、切れたものとみなす (区間は十数秒ごとに切り替わる) */
const IDLE_TIMEOUT_MS = 90_000;
/** 過去コメント 1 ページの取得の制限時間 */
const PACKED_TIMEOUT_MS = 30_000;
/** 状態スナップショットが途切れたとき、あきらめて新しいコメントの受信へ進むまでの時間 */
const SNAPSHOT_IDLE_MS = 10_000;

class NdgrHttpError extends Error {
  constructor(
    readonly status: number,
    what: string
  ) {
    super(`NDGR ${what}HTTP ${status}`);
  }
}

/** もう一度試しても結果が変わらないエラーか (URL の期限切れなど) */
function isPermanent(e: unknown): boolean {
  return e instanceof NdgrHttpError && e.status >= 400 && e.status < 500 && e.status !== 408 && e.status !== 429;
}

/** 受信の続きから始めるための状態 */
export interface NdgrResumeState {
  /** unix 秒。まだ位置が分からなければ now */
  at: string;
  seenIds: ReadonlySet<string>;
}

export interface NdgrHandlers {
  /** fromSnapshot: 接続時点の状態スナップショットから読んだメッセージか (readSnapshot 指定時のみ true になりうる) */
  onMessage: (msg: ChunkedMessage, fromSnapshot?: boolean) => void;
  /** 失敗が続いている。1 回の障害につき 1 度だけ呼ぶ */
  onError: (err: unknown) => void;
}

export interface NdgrOptions {
  /**
   * view API が返す状態スナップショット (backward.snapshot) も読む。
   * 途中参加でも現在の状態 (ニコ生ゲームの進行など) を復元したいときに使う。
   * スナップショットを読み終えてから segment を開くので、onMessage にはスナップショット → segment の順で届く
   */
  readSnapshot?: boolean;
  /** 前の接続で受信した位置。渡すと、切れていた間のコメントも受け取る */
  resume?: NdgrResumeState | null;
}

/**
 * ニコニコ生放送のコメントサーバー (NDGR) クライアント。
 *
 * 流れ:
 *  1. view API `viewUri?at=now` → ChunkedEntry.next.at を得る
 *  2. `viewUri?at={at}` をストリーミング受信。segment (現在区間) / previous (直前区間) の URI と、
 *     次に読む next.at が順に流れてくる
 *  3. segment URI をストリーミング受信すると ChunkedMessage (コメント・状態変化等) が流れてくる
 *
 * レスポンスはいずれも varint 長さプレフィックス付き protobuf の連続。
 */
export class NdgrClient {
  private readonly ac = new AbortController();
  private readonly openedSegments = new Set<string>();
  private readonly seenIds: Set<string> = new Set();
  private snapshotRead = false;
  /** 次に view API へ渡す位置 (unix 秒)。まだ受信していなければ now */
  private at = 'now';
  /** 失敗が続いたため、受信をやめたか */
  gaveUp = false;

  constructor(
    private readonly viewUri: string,
    private readonly handlers: NdgrHandlers,
    private readonly options: NdgrOptions = {}
  ) {
    const { resume } = options;
    if (!resume) return;
    // 今の位置から始める場合も直前の区間を読むので、受信済みのものを二重に出さないよう ID は必ず引き継ぐ
    this.seenIds = new Set(resume.seenIds);
    if (Number(resume.at) * 1000 > Date.now() - MAX_OUTAGE_MS) this.at = resume.at;
  }

  /** ここまで受信した位置と、受信済みのメッセージ */
  resumeState(): NdgrResumeState {
    return { at: this.at, seenIds: this.seenIds };
  }

  start(): void {
    void this.viewLoop();
  }

  stop(): void {
    this.ac.abort();
  }

  private get stopped(): boolean {
    return this.ac.signal.aborted;
  }

  /**
   * タイムシフト用: 番組の過去コメントを全件取得する。
   *
   * view API の backward (BackwardSegment.segment.uri) から Backward API を取得すると
   * PackedSegment (ChunkedMessage の配列、長さプレフィックス無しの単体メッセージ) が返る。
   * PackedSegment.next.uri を辿ると更に古い区間が取れる。
   * 1ページ毎に onBatch を呼ぶ (新しい区間 → 古い区間の順)。取得に失敗したページは再試行し、それでも駄目なら例外にする。
   * @param maxMessages この件数以上取得したら古い方へ遡るのをやめる (省略時は全件)
   */
  async fetchArchive(
    onBatch: (messages: ChunkedMessage[]) => void,
    maxMessages = Infinity
  ): Promise<void> {
    let uri: string | undefined = await this.retry(() => this.findBackwardUri('now'));
    if (!uri) throw new Error('NDGR: 過去コメントの取得先が見つかりませんでした');
    let count = 0;
    while (uri && !this.stopped && count < maxMessages) {
      const pageUri: string = uri;
      const packed: PackedSegment = await this.retry(() => this.fetchPacked(pageUri));
      onBatch(packed.messages);
      count += packed.messages.length;
      uri = packed.next?.uri;
    }
  }

  /**
   * 指定時刻より前のコメントを、untilSec に届くまで (最大 maxPages ページ) 取得する。
   * view API に過去の時刻を at で渡すと、その時点から遡る backward が返る
   * (コメント数が多い番組で、シーク位置の周辺だけ取得するのに使う)。
   * @returns oldest: 取得できた最も古いコメントの時刻 (unix 秒)。1件も無ければ null / pages: 取得したページ数 /
   *   reached: untilSec か番組の先頭まで届いたか
   */
  async fetchBackwardAround(
    atSec: number,
    untilSec: number,
    onBatch: (messages: ChunkedMessage[]) => void,
    maxPages: number
  ): Promise<{ oldest: number | null; pages: number; reached: boolean }> {
    let uri = await this.findBackwardUri(String(Math.floor(atSec)));
    let oldest: number | null = null;
    let pages = 0;
    while (uri && pages < maxPages && !this.stopped) {
      const packed = await this.fetchPacked(uri);
      pages++;
      onBatch(packed.messages);
      for (const m of packed.messages) {
        const t = m.meta?.at ? Number(m.meta.at.seconds) : null;
        if (t !== null && (oldest === null || t < oldest)) oldest = t;
      }
      if (oldest !== null && oldest <= untilSec) return { oldest, pages, reached: true };
      uri = packed.next?.uri;
    }
    return { oldest, pages, reached: !uri };
  }

  /** view API を at から辿り、backward (過去コメントの起点 URI) を探す */
  private async findBackwardUri(startAt: string): Promise<string | undefined> {
    const sep = this.viewUri.includes('?') ? '&' : '?';
    let at = startAt;
    // at=now は next.at だけ返すので、次の at で backward が流れてくるまで辿る
    for (let i = 0; i < 3 && !this.stopped; i++) {
      let next: string | null = null;
      for await (const entry of this.streamProto(`${this.viewUri}${sep}at=${at}`, ChunkedEntrySchema)) {
        const e = entry.entry;
        if (e.case === 'backward') return e.value.segment?.uri;
        if (e.case === 'next') {
          next = e.value.at.toString();
          break;
        }
      }
      if (!next) return undefined;
      at = next;
    }
    return undefined;
  }

  private async fetchPacked(uri: string): Promise<PackedSegment> {
    const res = await fetch(uri, {
      headers: { 'User-Agent': NicoHeaders.USER_AGENT },
      signal: AbortSignal.any([this.ac.signal, AbortSignal.timeout(PACKED_TIMEOUT_MS)])
    });
    if (!res.ok) throw new NdgrHttpError(res.status, 'backward ');
    return fromBinary(PackedSegmentSchema, new Uint8Array(await res.arrayBuffer()));
  }

  /** 一時的なエラーなら、間隔を空けて再試行する。回数か、失敗が続いた時間が上限に達したら例外にする */
  private async retry<T>(fn: () => Promise<T>, maxRetries = FETCH_RETRIES): Promise<T> {
    const startedAt = Date.now();
    for (let attempt = 1; ; attempt++) {
      try {
        return await fn();
      } catch (e) {
        if (this.stopped || attempt > maxRetries || isPermanent(e) || Date.now() - startedAt > MAX_OUTAGE_MS) throw e;
        log.warn(`fetch failed (${attempt}), retrying:`, e);
        await this.sleep(Math.min(RETRY_MAX_DELAY_MS, 1000 * 2 ** (attempt - 1)));
        if (this.stopped) throw e;
      }
    }
  }

  private async viewLoop(): Promise<void> {
    /** 直前の区間も読むか (接続直後と、受信が途切れたあと) */
    let readPrevious = true;
    let failures = 0;
    let failingSince = 0;
    while (!this.stopped) {
      const at = this.at;
      try {
        let next: string | null = null;
        // スナップショットを先に流したいときだけ、それが読み終わるまで segment の購読を遅らせる
        const deferred: string[] = [];
        const openOrDefer = (uri: string): void => {
          if (this.options.readSnapshot && !this.snapshotRead) deferred.push(uri);
          else this.openSegment(uri);
        };
        const sep = this.viewUri.includes('?') ? '&' : '?';
        for await (const entry of this.streamProto(`${this.viewUri}${sep}at=${at}`, ChunkedEntrySchema)) {
          const e = entry.entry;
          if (e.case === 'segment') {
            openOrDefer(e.value.uri);
          } else if (e.case === 'previous' && readPrevious && at !== 'now') {
            // コメントリストを空で始めないよう、また途切れた間のコメントを取りこぼさないよう、直前区間も読む
            openOrDefer(e.value.uri);
          } else if (e.case === 'backward' && this.options.readSnapshot && !this.snapshotRead) {
            const uri = e.value.snapshot?.uri;
            if (uri) {
              // 応答はセグメントの区切りまで開いたままなので、終わりを待たずここで読む
              this.snapshotRead = true;
              await this.readSnapshotMessages(uri);
              for (const d of deferred.splice(0)) this.openSegment(d);
            }
          } else if (e.case === 'next') {
            next = e.value.at.toString();
          }
        }
        // スナップショットが無かった場合 (backward が来なかった) も、溜めた segment は開く
        for (const d of deferred.splice(0)) this.openSegment(d);
        // スナップショットを待つのは接続直後の 1 往復だけ (以降の往復で segment の購読を遅らせない)
        if (at !== 'now') this.snapshotRead = true;
        if (!next) throw new Error('NDGR view: next.at が返りませんでした');
        if (at !== 'now') readPrevious = false;
        this.at = next;
        failures = 0;
      } catch (e) {
        if (this.stopped) return;
        failures++;
        if (failures === 1) failingSince = Date.now();
        log.warn(`view failed (${failures}):`, e);
        if (failures === MAX_FAILURES + 1) this.handlers.onError(e);
        if (Date.now() - failingSince > MAX_OUTAGE_MS) {
          this.gaveUp = true;
          return;
        }
        readPrevious = true;
        // 位置が古すぎるなどで断られたら、今の位置から受信し直す
        if (isPermanent(e)) this.at = 'now';
        await this.sleep(Math.min(RETRY_MAX_DELAY_MS, 1000 * 2 ** failures));
      }
    }
  }

  /** 状態スナップショット (ChunkedMessage の連続) を読み切る。失敗しても segment の購読は続ける */
  private async readSnapshotMessages(uri: string): Promise<void> {
    try {
      for await (const msg of this.streamProto(uri, ChunkedMessageSchema, SNAPSHOT_IDLE_MS)) {
        if (this.rememberId(msg)) this.handlers.onMessage(msg, true);
      }
    } catch (e) {
      if (!this.stopped) log.warn('snapshot failed:', e);
    }
  }

  /** 初めて見る meta.id なら true (重複配信の除外)。meta.id が無いメッセージは常に true */
  private rememberId(msg: ChunkedMessage): boolean {
    const id = msg.meta?.id;
    if (!id) return true;
    if (this.seenIds.has(id)) return false;
    this.seenIds.add(id);
    if (this.seenIds.size > SEEN_ID_LIMIT) {
      // Set は挿入順なので先頭から古いものを捨てる
      const oldest = this.seenIds.values().next().value;
      if (oldest !== undefined) this.seenIds.delete(oldest);
    }
    return true;
  }

  private openSegment(uri: string): void {
    if (this.openedSegments.has(uri)) return;
    this.openedSegments.add(uri);
    void (async () => {
      try {
        // 途中で切れたら、区間の先頭から読み直す (受信済みの分は rememberId で除かれる)
        await this.retry(async () => {
          for await (const msg of this.streamProto(uri, ChunkedMessageSchema)) {
            if (this.rememberId(msg)) this.handlers.onMessage(msg);
          }
        }, Infinity);
      } catch (e) {
        if (!this.stopped) log.warn('segment failed:', e);
      } finally {
        // 区間の URI は再利用されないため、受信済み集合が際限なく育たないよう消しておく
        setTimeout(() => this.openedSegments.delete(uri), 60_000);
      }
    })();
  }

  private async *streamProto<Desc extends DescMessage>(
    url: string,
    schema: Desc,
    idleMs = IDLE_TIMEOUT_MS
  ): AsyncGenerator<MessageShape<Desc>> {
    const idle = new AbortController();
    const onIdle = (): void => idle.abort(new Error('NDGR: 受信が途切れました'));
    let timer = setTimeout(onIdle, idleMs);
    try {
      const res = await fetch(url, {
        headers: { 'User-Agent': NicoHeaders.USER_AGENT },
        signal: AbortSignal.any([this.ac.signal, idle.signal])
      });
      if (!res.ok || !res.body) throw new NdgrHttpError(res.status, '');
      const body = res.body as unknown as AsyncIterable<Uint8Array>;
      const watched = async function* (): AsyncGenerator<Uint8Array> {
        for await (const chunk of body) {
          clearTimeout(timer);
          timer = setTimeout(onIdle, idleMs);
          yield chunk;
        }
      };
      yield* sizeDelimitedDecodeStream(schema, watched());
    } finally {
      clearTimeout(timer);
    }
  }

  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const done = (): void => {
        clearTimeout(t);
        this.ac.signal.removeEventListener('abort', done);
        resolve();
      };
      const t = setTimeout(done, ms);
      this.ac.signal.addEventListener('abort', done);
    });
  }
}
