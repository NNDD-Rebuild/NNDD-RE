import type {
  LiveCommentRange,
  LiveEvent,
  LiveNotice,
  LiveAkashicInfo,
  LiveProgramInfo,
  LiveSsngUpdate,
  LiveStartResult,
  LivePostCommentRequest,
  LivePostCommentResult,
  LiveStatistics,
  NgListItem,
  NNDDREComment
} from '@shared/types';
import { LIVE_COMMENT_MAX_LENGTH, NgListItemType } from '@shared/types';
import { NicoHeaders } from '@shared/constants';
import type { CookieSession } from '../auth/CookieStore';
import { NicoContext } from '../NicoContext';
import { createLogger } from '../../util/Logger';
import { NdgrClient } from './NdgrClient';
import { AkashicClient } from './AkashicClient';
import { chatToComment } from './LiveChatConverter';
import {
  LIVE_ORIGIN,
  describeUnavailable,
  unavailableError,
  fetchLiveWatchPage
} from './LiveWatchPage';
import type { ChunkedMessage } from './gen/dwango/nicolive/chat/service/edge/payload_pb';
import {
  CommentLock_Status,
  CommentMode_Layout,
  Enquete_Status,
  ProgramStatus_State,
  TrialPanel_Mode,
  TrialPanel_Panel
} from './gen/dwango/nicolive/chat/data/atoms_pb';
import type { NicoliveState } from './gen/dwango/nicolive/chat/data/state_pb';
import { ForwardedChat_ForwardingMode } from './gen/dwango/nicolive/chat/data/atoms/forwarded_pb';
import type { ForwardedChat } from './gen/dwango/nicolive/chat/data/atoms/forwarded_pb';
import {
  SSNGUpdated_SSNGOperation,
  SSNGUpdated_SSNGType
} from './gen/dwango/nicolive/chat/data/atoms/moderator_pb';
import type { SSNGUpdated } from './gen/dwango/nicolive/chat/data/atoms/moderator_pb';
import { toUserFriendlyErrorMessage } from '@shared/utils/errorMessage';

const log = createLogger('LiveSession');

/** 視聴WebSocketの stream.cookies (HLS 取得に必要な CloudFront 署名Cookie 等) */
export interface LiveStreamCookie {
  name: string;
  value: string;
  domain?: string;
  path?: string;
  secure?: boolean;
}

/** Cookie の domain/path が URL に合うか (RFC6265 の簡易版) */
export function cookieMatches(c: LiveStreamCookie, url: URL): boolean {
  if (c.secure && url.protocol !== 'https:') return false;
  if (c.domain) {
    const d = c.domain.replace(/^\./, '');
    if (url.hostname !== d && !url.hostname.endsWith(`.${d}`)) return false;
  }
  return !c.path || url.pathname.startsWith(c.path);
}

interface WsMessage {
  type: string;
  data?: any;
}

/** 切断時に再接続を試みる回数。間隔は 2 秒ずつ延びて 30 秒までなので、30 分ほど続ける (コメントの受信と同じくらい) */
const MAX_RECONNECTS = 65;
/** 時間切れにした投稿への応答が、遅れて届くのを待つ時間 */
const LATE_POST_RESULT_MS = 60_000;
/** 再接続の間隔の上限 */
const RECONNECT_MAX_DELAY_MS = 30_000;
/**
 * 切れていた時間がこれを超えたら、続き (reconnect: true) ではなく新しい視聴として接続する。
 * reconnect: true では stream / messageServer が送られてこず、切れる前の URL を使い続けることになるため
 */
const FRESH_CONNECT_AFTER_MS = 60_000;

/** タイムシフト視聴時は視聴WebSocketの URL が .../watch/{id}/timeshift になる */
function isTimeshiftUrl(wsUrl: string): boolean {
  return /\/timeshift(\?|$)/.test(wsUrl);
}

/** 投稿中に返る ws error の code → 利用者向けの理由。未掲載のコードはコードだけ表示する */
const LIVE_POST_ERROR_MESSAGES: Record<string, string> = {
  COMMENT_LOCKED: '放送者によりコメントが制限されています',
  COMMENT_POST_NOT_ALLOWED: 'この番組ではコメントを投稿できません (コミュニティ/チャンネル会員限定など)',
  INVALID_MESSAGE: 'コメントの形式が受け付けられませんでした',
  NOT_LOGIN: 'ログインが必要です'
};
const LIVE_WATCH_ERROR_MESSAGES: Record<string, string> = {
  NO_PERMISSION: 'この番組を見る権限がありません。会員限定などの番組の可能性があります。',
  NO_STREAM_AVAILABLE: '映像を受信できません。配信が止まっているか、見る権限がない可能性があります。'
};
/** これを超えるコメント数の番組は全件取得せず、再生位置の周辺だけ取得する */
const FULL_ARCHIVE_LIMIT = 10_000;
/** 周辺取得の範囲: 指定位置の何秒前から何秒後までを必ず取るか (renderer が必要とする範囲より少し広い) */
const AROUND_BEHIND_SEC = 60;
const AROUND_AHEAD_SEC = 90;
/** 上の範囲を取るときのページ数の上限 (1 ページは数百件) */
const AROUND_MAX_PAGES = 40;
/** コメントが少なければ、続けてここまで先読みする。先読みするのは、必ず取る範囲がこのページ数以内で済んだとき */
const AROUND_PREFETCH_SEC = 300;
const AROUND_PREFETCH_PAGES = 8;
/** コメントを renderer へまとめて送る間隔 (受信毎に IPC すると多コメ時に重い) */
const COMMENT_FLUSH_MS = 200;

/**
 * 転送コメント (クルーズ・コラボ元の番組から転送されてきたコメント) を変換する。
 * コラボ共有は画面にも流し、クルーズ由来はリストにだけ載せる。番組ごとにコメント番号が独立しているので、
 * thread に転送元の番組IDを入れて自番組のコメントと区別する
 */
/** 視聴 WebSocket の schedule の時刻 (ISO 文字列 / unix 秒 / unix ミリ秒) を unix ms にする。読めなければ 0 */
function parseScheduleTime(v: unknown): number {
  if (typeof v === 'number' && Number.isFinite(v)) return v < 1e11 ? v * 1000 : v;
  if (typeof v === 'string' && v) {
    if (/^\d+$/.test(v)) return parseScheduleTime(Number(v));
    const t = Date.parse(v);
    if (!Number.isNaN(t)) return t;
  }
  return 0;
}

function forwardedToComment(f: ForwardedChat, atMs: number): NNDDREComment {
  const collab = f.mode === ForwardedChat_ForwardingMode.COLLAB_SHARING;
  return {
    ...chatToComment(f.chat!, atMs, collab),
    thread: `forwarded-${f.sourceLiveId.toString()}`,
    fork: collab ? 'forwarded-collab' : 'forwarded-cruise',
    forwarded: collab ? 'collab' : 'cruise'
  };
}

/** 放送者NG (SSNG) の更新を LiveSsngUpdate に変換する。追加で種別・内容が分からないものは item なし */
function toSsngUpdate(u: SSNGUpdated): LiveSsngUpdate {
  const id = u.ssngId.toString();
  if (u.operation === SSNGUpdated_SSNGOperation.DELETE) return { operation: 'delete', id };
  let item: NgListItem | undefined;
  if (u.source) {
    const type =
      u.type === SSNGUpdated_SSNGType.USER
        ? NgListItemType.USER_ID
        : u.type === SSNGUpdated_SSNGType.COMMAND
          ? NgListItemType.COMMAND
          : u.type === SSNGUpdated_SSNGType.WORD
            ? NgListItemType.WORD
            : undefined;
    if (type) item = { type, value: u.source };
  }
  return { operation: 'add', id, item };
}

/**
 * 生放送1番組分の視聴セッション。
 *
 * - watchページ → 視聴WebSocket (startWatching / keepSeat / pong) を維持
 * - stream メッセージで HLS URL と署名Cookie を受け取る
 * - messageServer メッセージの viewUri で NdgrClient を起動しコメントを受信
 * - 受信内容は LiveEvent として emit する
 */
export class LiveSession {
  private ws: WebSocket | null = null;
  private ndgr: NdgrClient | null = null;
  /** ニコ生ゲーム (クルーズの行き先投票など) の進行を受ける */
  private akashic: AkashicClient | null = null;
  private keepSeatTimer: NodeJS.Timeout | null = null;
  private flushTimer: NodeJS.Timeout | null = null;
  private pendingComments: NNDDREComment[] = [];
  private stopped = false;
  private ended = false;
  /** 視聴を始めた番組 (lv ID)。始める前は null */
  private startedProgramId: string | null = null;
  /** 接続をあきらめた (もう自動ではつなぎ直さない) */
  private failed = false;
  private reconnects = 0;
  /** 視聴 WebSocket が切れた時刻。つながっている間は 0 */
  private disconnectedAt = 0;
  private quality = 'abr';
  /**
   * 視聴の開始や、画質・追っかけ再生の切り替えを頼み、まだ stream / messageServer を受け取っていない。
   * 受け取る前に切れたとき、続き (reconnect: true) としてつなぐとどちらも来ないので、新しい視聴として接続する
   */
  private streamRequested = false;
  private messageServerRequested = false;
  private program: LiveProgramInfo | null = null;
  private isTimeshift = false;
  /** 追っかけ再生 (放送中に過去へ巻き戻せる HLS) で視聴するか */
  private chasePlay = false;
  /** 追っかけ再生を要求できるか (放送中・プレミアム会員) */
  private chasePlayAvailable = false;
  private isLoggedIn = false;
  private accountType = '';
  /** postComment の応答待ち (postCommentResult / error が先着順に対応する) */
  /** 応答を待っている投稿 (送った順)。timedOut は、時間切れにしたあとも、遅れて届く応答を次の投稿のものと取り違えないために残しているもの */
  private pendingPosts: Array<{
    text: string;
    timedOut: boolean;
    resolve: (r: LivePostCommentResult) => void;
    reject: (e: Error) => void;
    timer: ReturnType<typeof setTimeout>;
  }> = [];
  /** 過去コメント取得用 (タイムシフト / 追っかけ再生)。再接続しても取り直さない */
  private archiveNdgr: NdgrClient | null = null;
  /** 周辺取得用 (commentFetchMode = seek) */
  private aroundNdgr: NdgrClient | null = null;
  private viewUri: string | null = null;
  private commentFetchMode: LiveStartResult['commentFetchMode'] = 'all';
  private akashicInfo: LiveAkashicInfo = { enabled: false, coeContentBaseUrl: '' };
  /** 最後に通知した統計。視聴 WebSocket とコメントサーバーで届く項目が違うので、合成して送る */
  private statistics: LiveStatistics = { viewers: 0, comments: 0 };
  /** 視聴に使うアカウント。途中で切り替えられても、再接続は始めたときのアカウントで行う */
  private readonly account: CookieSession;

  constructor(
    private readonly programId: string,
    private readonly onEvent: (ev: LiveEvent) => void,
    private readonly onStreamCookies: (cookies: LiveStreamCookie[]) => void,
    private readonly options: {
      /** コメント数が多い番組でも過去コメントを全件取得する (ダウンロード用。再生用の周辺取得にはしない) */
      fetchAllComments?: boolean;
      /** 過去コメントの取得を、この件数に達したら打ち切る (録画の開始前後を埋める程度でよいとき)。未指定は全件 */
      archiveMaxMessages?: number;
      /** 追っかけ再生 (放送開始から巻き戻せる HLS) で始める。使えない会員・番組では通常の視聴で始まる (stream の chasePlay で分かる) */
      startWithChasePlay?: boolean;
      /** 番組IDが分かり、視聴を始める直前に呼ぶ。例外を投げると視聴を始めない */
      beforeConnect?: (programId: string) => void;
      /** 視聴に使うアカウント。未指定は今のアカウント */
      account?: CookieSession;
    } = {}
  ) {
    this.account = options.account ?? NicoContext.get().cookieStore.current();
  }

  /** 停止後に届いた分は送らない (次に開いた番組の表示を乱さないため) */
  private emit(ev: LiveEvent): void {
    if (!this.stopped) this.onEvent(ev);
  }

  /** watchページを解析して WebSocket 接続を始める */
  async start(): Promise<LiveStartResult> {
    const page = await fetchLiveWatchPage(this.programId, this.account);
    if (this.stopped) throw new Error('視聴の開始を中止しました');
    this.program = page.program;
    this.akashicInfo = page.akashic;
    if (!page.webSocketUrl) throw unavailableError(page);
    this.options.beforeConnect?.(page.program.programId);
    this.isTimeshift = isTimeshiftUrl(page.webSocketUrl);
    // 追っかけ再生はプレミアム会員限定。program.isChasePlayEnabled は会員種別に関係なく true になるため、
    // 一般会員・未ログインで chasePlay: true を送ると NO_PERMISSION / NO_STREAM_AVAILABLE で断られる
    this.isLoggedIn = page.isLoggedIn;
    this.accountType = page.accountType;
    this.chasePlayAvailable = !this.isTimeshift && page.program.chasePlayEnabled && page.accountType === 'premium';
    // 追っかけ再生の HLS は 6 秒セグメントの通常 HLS で、公式プレイヤーの低遅延 (LL-HLS: 0.5 秒 part) より 10 秒前後遅れる。
    // 公式プレイヤーと同じく通常は chasePlay: false で受け、巻き戻したいときだけ setChasePlay(true) で切り替える
    this.chasePlay = Boolean(this.options.startWithChasePlay) && this.chasePlayAvailable;
    log.info(
      `start ${this.programId}: status=${page.program.status} loggedIn=${page.isLoggedIn} account=${page.accountType} ` +
        `timeshift=${this.isTimeshift} chasePlayAvailable=${this.chasePlayAvailable}`
    );
    this.commentFetchMode =
      !this.options.fetchAllComments && page.program.commentCount > FULL_ARCHIVE_LIMIT ? 'seek' : 'all';
    this.emit({ type: 'state', state: 'connecting' });
    this.startedProgramId = page.program.programId;
    void this.connect(page.webSocketUrl, false);
    return {
      program: page.program,
      isTimeshift: this.isTimeshift,
      chasePlay: this.chasePlay,
      chasePlayAvailable: this.chasePlayAvailable,
      commentFetchMode: this.commentFetchMode,
      akashic: this.akashicInfo,
      selfUserId: this.akashicInfo.account?.id,
      isLoggedIn: this.isLoggedIn,
      accountType: this.accountType
    };
  }

  /** 視聴中 (再接続中を含む) の番組の lv ID。視聴の開始前・終了後・切断後は null */
  get watchingProgramId(): string | null {
    if (this.stopped || this.failed) return null;
    // タイムシフトは、放送の終了を示すコメントサーバーの通知を受け取っても、接続が続いている間は視聴中
    if (this.ended && !(this.isTimeshift && this.ws)) return null;
    return this.startedProgramId;
  }

  stop(): void {
    this.stopped = true;
    this.archiveNdgr?.stop();
    this.archiveNdgr = null;
    this.aroundNdgr?.stop();
    this.aroundNdgr = null;
    this.cleanupConnection();
    this.stopMessageClients();
    if (this.flushTimer) clearInterval(this.flushTimer);
    this.flushTimer = null;
    this.pendingComments = [];
    while (this.pendingPosts.length > 0) this.settlePost(new Error('視聴を終了したため、投稿の結果を確認できませんでした'));
  }

  changeQuality(quality: string): void {
    this.assertAlive();
    this.quality = quality;
    this.requestStream();
  }

  /** 追っかけ再生 (巻き戻し可能・高遅延) と通常のライブ視聴 (低遅延) を切り替える。新しい stream が届く */
  setChasePlay(enabled: boolean): void {
    const next = enabled && this.chasePlayAvailable;
    if (next === this.chasePlay) return;
    this.assertAlive();
    this.chasePlay = next;
    this.requestStream();
  }

  /** 接続が切れていて、再接続もしないときは例外にする (再接続中の変更は、つながったときに反映される) */
  private assertAlive(): void {
    if (this.ws?.readyState === WebSocket.OPEN) return;
    if (this.stopped || this.ended || this.failed) throw new Error('番組との接続が終わっているため、変更できません');
  }

  private requestStream(): void {
    this.streamRequested = true;
    this.send({ type: 'changeStream', data: this.streamRequest() });
  }

  /** アンケートに回答する。サーバーからの応答は無い (fire-and-forget)。index は選択肢の 0 始まり */
  answerEnquete(index: number): void {
    if (!Number.isInteger(index) || index < 0) return;
    if (this.ws?.readyState !== WebSocket.OPEN) throw new Error('番組に接続していないため送信できません');
    this.send({ type: 'answerEnquete', data: { answer: index } });
  }

  /**
   * コメントを投稿する (ログイン済み・放送中のみ)。視聴 WebSocket に postComment を送り、
   * postCommentResult (受理) か error (拒否) を待つ。実機で採取した形 (2026-11-04):
   *   送信 { type: 'postComment', data: { text, vpos, isAnonymous, color?, size?, position? } }
   *   応答 { type: 'postCommentResult', data: { chat: { content, mail, anonymity, restricted, modifier } } }
   * 一般会員のブラウザ版は、使えない位置 (ue / shita)・サイズ (big)・プレミアムカラーを送信前に落とす。
   */
  postComment(req: LivePostCommentRequest): Promise<LivePostCommentResult> {
    const text = req.text.trim();
    if (!text) return Promise.reject(new Error('コメントが空です'));
    if ([...text].length > LIVE_COMMENT_MAX_LENGTH) {
      return Promise.reject(new Error(`コメントは ${LIVE_COMMENT_MAX_LENGTH} 文字までです`));
    }
    if (!this.isLoggedIn) return Promise.reject(new Error('コメント投稿にはログインが必要です'));
    if (this.isTimeshift) return Promise.reject(new Error('タイムシフトではコメントを投稿できません'));
    if (this.program?.status !== 'ON_AIR') return Promise.reject(new Error('放送中の番組にだけコメントを投稿できます'));
    if (this.ws?.readyState !== WebSocket.OPEN) return Promise.reject(new Error('番組に接続していないため投稿できません'));
    const premium = this.accountType === 'premium';
    const data: Record<string, unknown> = {
      text,
      vpos: Math.max(0, Math.round(req.vpos)),
      isAnonymous: req.anonymous !== false
    };
    if (req.color && (premium || !/2$|^(niconicowhite|truered|passionorange|madyellow|elementalgreen|marineblue|noblevioletbound)$/.test(req.color))) data.color = req.color;
    if (req.size && (premium || req.size !== 'big')) data.size = req.size;
    if (req.position && (premium || req.position === 'naka')) data.position = req.position;
    log.info(`post comment: ${this.programId} account=${this.accountType} fields=${Object.keys(data).filter((k) => k !== 'text' && k !== 'vpos').join(',')}`);
    return new Promise<LivePostCommentResult>((resolve, reject) => {
      const entry = {
        text,
        timedOut: false,
        resolve,
        reject,
        timer: setTimeout(() => {
          entry.timedOut = true;
          entry.timer = setTimeout(() => {
            this.pendingPosts = this.pendingPosts.filter((p) => p !== entry);
          }, LATE_POST_RESULT_MS);
          reject(new Error('コメントサーバーから応答がありませんでした'));
        }, 10_000)
      };
      this.pendingPosts.push(entry);
      this.send({ type: 'postComment', data });
    });
  }

  private settlePost(result: LivePostCommentResult | Error): void {
    // 受理の応答には本文が入っているので、同じ本文の投稿のものとみなす。拒否の応答には入っていないので、送った順に対応させる
    const matched = result instanceof Error ? -1 : this.pendingPosts.findIndex((p) => p.text === result.content.trim());
    const [p] = this.pendingPosts.splice(Math.max(0, matched), 1);
    if (!p) return;
    clearTimeout(p.timer);
    if (p.timedOut) return;
    if (result instanceof Error) p.reject(result);
    else p.resolve(result);
  }

  private streamRequest(): Record<string, unknown> {
    return { quality: this.quality, protocol: 'hls', latency: 'low', chasePlay: this.chasePlay };
  }

  private async connect(wsUrl: string, reconnect: boolean): Promise<void> {
    const { cookieStore } = NicoContext.get();
    const cookie = await cookieStore.cookieHeader(`${LIVE_ORIGIN}/`, cookieStore.resolve(this.account));
    if (this.stopped) return;
    // Node (undici) の WebSocket は第2引数オブジェクトで headers を渡せる (ブラウザ非互換の拡張)
    const WS = WebSocket as unknown as new (
      url: string,
      init: { headers: Record<string, string> }
    ) => WebSocket;
    const ws = new WS(wsUrl, {
      headers: {
        'User-Agent': NicoHeaders.USER_AGENT,
        Origin: LIVE_ORIGIN,
        ...(cookie ? { Cookie: cookie } : {})
      }
    });
    this.ws = ws;

    ws.addEventListener('open', () => {
      const resume = reconnect && !this.streamRequested && !this.messageServerRequested && !this.ndgr?.gaveUp;
      if (!resume) {
        this.streamRequested = true;
        this.messageServerRequested = true;
      }
      log.info(`ws open (${this.programId}, reconnect=${resume})`);
      this.send({
        type: 'startWatching',
        data: {
          stream: this.streamRequest(),
          room: { protocol: 'webSocket', commentable: true },
          reconnect: resume
        }
      });
    });
    ws.addEventListener('message', (ev) => {
      if (this.stopped) return;
      try {
        this.onWsMessage(JSON.parse(String(ev.data)) as WsMessage);
      } catch (e) {
        log.warn('ws message parse failed:', e);
      }
    });
    ws.addEventListener('close', (ev) => {
      if (this.ws !== ws) return;
      log.info(`ws close code=${ev.code} reason=${ev.reason}`);
      this.cleanupConnection();
      if (this.stopped || this.ended) {
        this.stopMessageClients();
        return;
      }
      if (this.disconnectedAt === 0) this.disconnectedAt = Date.now();
      void this.reconnect();
    });
    ws.addEventListener('error', () => {
      log.warn('ws error');
    });
  }

  /** 追っかけ再生をやめて、通常のライブ視聴で接続し直す */
  private async retryWithoutChasePlay(): Promise<void> {
    log.info(`chasePlay unavailable, retry without chasePlay (${this.programId})`);
    this.chasePlay = false;
    this.chasePlayAvailable = false;
    this.emit({ type: 'chasePlayUnavailable' });
    // cleanupConnection で this.ws を外してから閉じるので、close ハンドラの自動再接続は走らない
    this.cleanupConnection();
    try {
      const page = await fetchLiveWatchPage(this.startedProgramId ?? this.programId, this.account);
      if (this.stopped) return;
      if (!page.webSocketUrl) throw unavailableError(page);
      await this.connect(page.webSocketUrl, false);
    } catch (e) {
      if (this.stopped) return;
      log.warn('retry without chasePlay failed:', e);
      this.failed = true;
      this.emit({ type: 'state', state: 'error', message: toUserFriendlyErrorMessage(e) });
    }
  }

  /**
   * 切断時: watchページから新しいトークン付きURLを取り直して再接続する。
   * チャンネルの URL (ch/co) で開いたときも、視聴していた番組につなぐ (次の番組が始まっていることがある)
   */
  private async reconnect(): Promise<void> {
    if (this.reconnects >= MAX_RECONNECTS) {
      this.failed = true;
      this.stopMessageClients();
      this.emit({ type: 'state', state: 'error', message: 'サーバーとの接続が切れました。通信の状態を確認して、接続し直してください。' });
      return;
    }
    this.reconnects++;
    this.emit({ type: 'state', state: 'reconnecting' });
    await new Promise((r) => setTimeout(r, Math.min(2000 * this.reconnects, RECONNECT_MAX_DELAY_MS)));
    if (this.stopped) return;
    try {
      const page = await fetchLiveWatchPage(this.startedProgramId ?? this.programId, this.account);
      if (this.stopped) return;
      if (!page.webSocketUrl) {
        this.ended = true;
        this.stopMessageClients();
        this.emit({ type: 'state', state: 'ended', message: describeUnavailable(page) });
        return;
      }
      if (!this.isTimeshift && isTimeshiftUrl(page.webSocketUrl)) {
        // 切れている間に放送が終わった。放送の続きとしてタイムシフトにつながないようにする
        this.ended = true;
        this.stopMessageClients();
        this.emit({ type: 'state', state: 'ended', message: '番組が終了しました。' });
        return;
      }
      await this.connect(page.webSocketUrl, Date.now() - this.disconnectedAt < FRESH_CONNECT_AFTER_MS);
    } catch (e) {
      if (this.stopped) return;
      log.warn('reconnect failed:', e);
      void this.reconnect();
    }
  }

  /** コメントとゲームの受信を止める */
  private stopMessageClients(): void {
    this.ndgr?.stop();
    this.ndgr = null;
    this.akashic?.stop();
    this.akashic = null;
  }

  /**
   * 視聴 WebSocket を片付ける。コメントとゲームの受信は別の通信なので止めない
   * (短い切断からの再接続では messageServer が送られてこないため、止めると再開できない)
   */
  private cleanupConnection(): void {
    if (this.keepSeatTimer) clearInterval(this.keepSeatTimer);
    this.keepSeatTimer = null;
    const ws = this.ws;
    this.ws = null;
    if (ws && ws.readyState <= WebSocket.OPEN) ws.close();
  }

  private restrictedMessage(): string {
    return this.program?.providerType === 'channel'
      ? 'この後はチャンネル会員限定です。視聴するにはチャンネルへの加入が必要です。'
      : 'この後は会員限定です。視聴するには視聴権限が必要です。';
  }

  private send(msg: WsMessage): void {
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(msg));
  }

  private onWsMessage(msg: WsMessage): void {
    const d = msg.data ?? {};
    switch (msg.type) {
      case 'ping':
        this.send({ type: 'pong' });
        this.send({ type: 'keepSeat' });
        break;
      case 'seat': {
        const sec = Number(d.keepIntervalSec) || 30;
        if (this.keepSeatTimer) clearInterval(this.keepSeatTimer);
        this.keepSeatTimer = setInterval(() => this.send({ type: 'keepSeat' }), sec * 1000);
        this.reconnects = 0;
        this.disconnectedAt = 0;
        this.emit({ type: 'state', state: 'watching' });
        break;
      }
      case 'stream':
        this.streamRequested = false;
        this.onStreamCookies((d.cookies as LiveStreamCookie[] | undefined) ?? []);
        this.emit({
          type: 'stream',
          uri: String(d.uri ?? ''),
          quality: String(d.quality ?? this.quality),
          chasePlay: this.chasePlay,
          availableQualities: Array.isArray(d.availableQualities) ? d.availableQualities.map(String) : []
        });
        break;
      case 'messageServer':
        this.messageServerRequested = false;
        if (!d.viewUri) break;
        if (this.ndgr && !this.ndgr.gaveUp && this.viewUri === String(d.viewUri)) break;
        this.viewUri = String(d.viewUri);
        if (this.isTimeshift) {
          if (!this.archiveNdgr && this.commentFetchMode === 'all') this.startArchive(String(d.viewUri), this.options.archiveMaxMessages);
        } else {
          // 開いた時点より前のコメントも全件取得する (コメントリストの表示と、追っかけ再生で巻き戻した位置で流す分)
          if (!this.archiveNdgr && this.commentFetchMode === 'all') this.startArchive(String(d.viewUri), this.options.archiveMaxMessages);
          // 接続し直して URL が変わったときは、受信した位置の続きから受け取る
          const resume = this.ndgr?.resumeState();
          this.ndgr?.stop();
          this.ndgr = new NdgrClient(String(d.viewUri), {
            onMessage: (m, fromSnapshot) => (fromSnapshot ? this.onNdgrSnapshot(m) : this.onNdgrMessage(m)),
            onError: () =>
              this.emit({ type: 'notice', notice: { kind: 'notification', text: 'コメントサーバーとの接続に失敗しました', at: Date.now() } })
          }, { resume, readSnapshot: true });
          this.ndgr.start();
          this.startFlushTimer();
        }
        break;
      case 'akashicMessageServer':
        // ニコ生ゲーム (クルーズの行き先投票など)。タイムシフトでは進行を再現できないので受けない
        if (d.viewUri && this.akashicInfo.enabled && !this.isTimeshift) {
          this.akashic?.stop();
          this.akashic = new AkashicClient(
            String(d.viewUri),
            (batch) => this.emit({ type: 'akashic', batch }),
            (e) => log.warn('akashic stream failed:', e)
          );
          this.akashic.start();
        }
        break;
      case 'statistics':
        this.updateStatistics({
          viewers: Number(d.viewers) || 0,
          comments: Number(d.comments) || 0,
          adPoints: Number(d.adPoints) || 0,
          giftPoints: Number(d.giftPoints) || 0
        });
        break;
      case 'schedule': {
        // 実際の形式は未確認 (ISO 文字列 / 秒 / ミリ秒のいずれでも受けられるようにし、届いた生データをログに残す)
        log.info(`schedule: ${JSON.stringify(d)}`);
        const beginMs = parseScheduleTime(d.begin);
        const endMs = parseScheduleTime(d.end);
        if (endMs > 0) {
          if (this.program) this.program = { ...this.program, endTimeMs: endMs, ...(beginMs > 0 ? { beginTimeMs: beginMs } : {}) };
          this.emit({ type: 'schedule', schedule: { beginMs, endMs } });
        }
        break;
      }
      case 'disconnect': {
        const reason = String(d.reason ?? '');
        log.info(`disconnect: ${reason}`);
        if (reason === 'END_PROGRAM') {
          this.ended = true;
          this.emit({ type: 'state', state: 'ended', message: '番組が終了しました。' });
        } else if (reason === 'NO_PERMISSION') {
          // 無料プレビュー終了後の会員限定部分など、視聴権限が無い
          this.ended = true;
          this.emit({ type: 'accessRestricted', message: this.restrictedMessage() });
          this.emit({ type: 'state', state: 'ended', message: 'この番組はここから先は視聴できません。' });
        } else if (reason === 'TAKEOVER') {
          // 同じアカウントで別の場所から視聴された
          this.ended = true;
          this.emit({ type: 'state', state: 'error', message: '別の場所で視聴が開始されたため切断されました。' });
        }
        break;
      }
      case 'postCommentResult': {
        const chat = (d.chat ?? {}) as { content?: unknown; mail?: unknown; anonymity?: unknown };
        this.settlePost({ content: String(chat.content ?? ''), mail: String(chat.mail ?? ''), anonymity: Number(chat.anonymity) === 1 });
        break;
      }
      case 'error':
        // コード (固定の列挙値) だけは調査用に平文で残す。本文は LogMask が伏せる
        log.warn(`ws error code=${String(d.code ?? 'unknown')} pendingPosts=${this.pendingPosts.length}`);
        log.warn('ws error message:', JSON.stringify(d));
        if (this.pendingPosts.length > 0 && d.code !== 'NO_PERMISSION' && d.code !== 'NO_STREAM_AVAILABLE') {
          const code = String(d.code ?? 'unknown');
          const reason = LIVE_POST_ERROR_MESSAGES[code];
          this.settlePost(new Error(reason ? `コメントを投稿できませんでした: ${reason} (${code})` : `コメントを投稿できませんでした (${code})`));
          break;
        }
        if ((d.code === 'NO_STREAM_AVAILABLE' || d.code === 'NO_PERMISSION') && this.chasePlay) {
          // 追っかけ再生を断られた (プレミアム会員でない場合、公式番組は NO_PERMISSION、
          // チャンネル・ユーザー番組は NO_STREAM_AVAILABLE になる)。通常のライブ視聴でつなぎ直す
          void this.retryWithoutChasePlay();
          break;
        }
        if (d.code === 'NO_PERMISSION') {
          this.ended = true;
          this.emit({ type: 'accessRestricted', message: this.restrictedMessage() });
        }
        this.emit({
          type: 'state',
          state: 'error',
          message: `${LIVE_WATCH_ERROR_MESSAGES[String(d.code)] ?? 'ニコニコ生放送のサーバーでエラーが発生しました。'} (${String(d.code ?? '不明')})`,
          temporary: d.code !== 'NO_PERMISSION'
        });
        break;
      default:
        log.debug(`unhandled ws message: ${msg.type} ${JSON.stringify(d).slice(0, 300)}`);
        break;
    }
  }

  /**
   * 指定した再生位置の周辺 (AROUND_BEHIND_SEC 前〜AROUND_AHEAD_SEC 後。少なければ AROUND_PREFETCH_SEC 後まで) のコメントを取得し、
   * archiveComments で送る。commentFetchMode = seek の番組で、シーク時や取得範囲の端に近づいたときに呼ばれる。
   * @returns 取得できた範囲。コメントサーバー未接続などで取得できなければ null
   */
  async fetchCommentsAround(vposMs: number): Promise<LiveCommentRange | null> {
    const base = this.program?.vposBaseTimeMs ?? 0;
    if (!this.viewUri || !base || this.stopped) return null;
    if (!this.aroundNdgr) this.aroundNdgr = new NdgrClient(this.viewUri, { onMessage: () => {}, onError: () => {} });
    const ndgr = this.aroundNdgr;
    const onBatch = (messages: ChunkedMessage[]): void => {
      const comments = this.toComments(messages);
      if (comments.length > 0) this.emit({ type: 'archiveComments', comments, done: false });
    };
    const posSec = (base + vposMs) / 1000;
    const nowSec = Date.now() / 1000;
    // 新しい方から遡って届くので、先読みの分まで一度に取ると、コメントの多い番組で再生位置まで届かない
    let atSec = Math.min(posSec + AROUND_AHEAD_SEC, nowSec);
    const untilSec = posSec - AROUND_BEHIND_SEC;
    const { oldest, pages, reached } = await ndgr.fetchBackwardAround(atSec, untilSec, onBatch, AROUND_MAX_PAGES);
    // コメントが 1 件も無い区間や番組の先頭まで届いたときは、そこまで取得済みとみなす
    const fromSec = reached || oldest === null ? untilSec : Math.max(oldest, untilSec);
    const prefetchAtSec = Math.min(posSec + AROUND_PREFETCH_SEC, nowSec);
    if (pages <= AROUND_PREFETCH_PAGES && prefetchAtSec > atSec) {
      const ahead = await ndgr.fetchBackwardAround(prefetchAtSec, atSec, onBatch, AROUND_PREFETCH_PAGES);
      if (ahead.reached) atSec = prefetchAtSec;
    }
    return {
      fromVposMs: fromSec * 1000 - base,
      toVposMs: atSec * 1000 - base
    };
  }

  /** お試し視聴パネルの状態変化 (表示中かつ未加入ユーザーが制限される間は restricted) */
  private emitTrialPanel(tp: { panel: TrialPanel_Panel; unqualifiedUser: TrialPanel_Mode }, atMs: number): void {
    if (!atMs) return;
    const restricted = tp.panel === TrialPanel_Panel.Display && tp.unqualifiedUser !== TrialPanel_Mode.Allowed;
    log.info(`trialPanel: panel=${tp.panel} unqualifiedUser=${tp.unqualifiedUser} at=${new Date(atMs).toISOString()} restricted=${restricted}`);
    this.emit({ type: 'trialPanel', atMs, restricted });
  }

  /** PackedSegment の中身からコメント (chat / overflowed_chat) だけ取り出す */
  private toComments(messages: ChunkedMessage[]): NNDDREComment[] {
    const comments: NNDDREComment[] = [];
    for (const m of messages) {
      if (m.payload.case !== 'message') continue;
      const data = m.payload.value.data;
      const at = m.meta?.at ? Number(m.meta.at.seconds) * 1000 : 0;
      if (data.case === 'chat') comments.push(chatToComment(data.value, at));
      else if (data.case === 'overflowedChat') comments.push(chatToComment(data.value, at, false));
      else if (data.case === 'forwardedChat') comments.push(forwardedToComment(data.value, at));
    }
    for (const m of messages) {
      if (m.payload.case === 'state' && m.payload.value.trialPanel) {
        this.emitTrialPanel(m.payload.value.trialPanel, m.meta?.at ? Number(m.meta.at.seconds) * 1000 : 0);
      }
    }
    return comments;
  }

  /** タイムシフト・追っかけ再生: 過去コメントを全件取得して archiveComments で送る */
  private startArchive(viewUri: string, maxMessages = Infinity): void {
    const ndgr = new NdgrClient(viewUri, { onMessage: () => {}, onError: () => {} });
    this.archiveNdgr = ndgr;
    let total = 0;
    void ndgr
      .fetchArchive((messages) => {
        const comments = this.toComments(messages);
        total += comments.length;
        this.emit({ type: 'archiveComments', comments, done: false });
      }, maxMessages)
      .then(() => {
        log.info(`archive comments loaded: ${total}`);
        this.emit({ type: 'archiveComments', comments: [], done: true });
      })
      .catch((e) => {
        if (this.stopped) return;
        log.warn('archive fetch failed:', e);
        this.emit({ type: 'notice', notice: { kind: 'notification', text: '過去コメントの取得に失敗しました', at: Date.now() } });
        this.emit({ type: 'archiveComments', comments: [], done: true, incomplete: true });
      });
  }

  private startFlushTimer(): void {
    if (this.flushTimer) return;
    this.flushTimer = setInterval(() => {
      if (this.pendingComments.length === 0) return;
      const comments = this.pendingComments;
      this.pendingComments = [];
      this.emit({ type: 'comments', comments });
    }, COMMENT_FLUSH_MS);
  }

  /**
   * 接続した時点の状態 (表示中の運営コメント・アンケート・投稿制限など) を反映する。
   * 過去の出来事なので、お知らせの一覧への追加・番組の移動・終了の処理はしない
   */
  private onNdgrSnapshot(msg: ChunkedMessage): void {
    if (msg.payload.case !== 'state') return;
    const s = msg.payload.value;
    const atMs = msg.meta?.at ? Number(msg.meta.at.seconds) * 1000 : 0;
    if (s.trialPanel) this.emitTrialPanel(s.trialPanel, atMs);
    if (s.marquee) {
      const d = s.marquee.display;
      const durationMs = d?.duration ? Number(d.duration.seconds) * 1000 : 0;
      const expired = atMs > 0 && durationMs > 0 && atMs + durationMs < Date.now();
      const op = expired ? undefined : d?.operatorComment;
      this.emit({
        type: 'operatorComment',
        notice: op ? { kind: 'operator', text: op.content, link: op.link, at: atMs || Date.now() } : null
      });
    }
    this.applyState(s);
  }

  private onNdgrMessage(msg: ChunkedMessage): void {
    const atMs = msg.meta?.at ? Number(msg.meta.at.seconds) * 1000 + Math.floor(msg.meta.at.nanos / 1e6) : Date.now();
    const p = msg.payload;
    if (p.case === 'message') {
      const data = p.value.data;
      switch (data.case) {
        case 'chat':
          this.pendingComments.push(chatToComment(data.value, atMs));
          break;
        case 'overflowedChat':
          // 流量制限で画面に流れなかったコメント。リストにだけ載せる
          this.pendingComments.push(chatToComment(data.value, atMs, false));
          break;
        case 'simpleNotification': {
          const text = data.value.message.value;
          if (text) this.notice('notification', text, atMs);
          break;
        }
        case 'simpleNotificationV2':
          if (data.value.showInList && data.value.message) this.notice('notification', data.value.message, atMs);
          break;
        case 'gift': {
          const g = data.value;
          this.notice('gift', `${g.advertiserName} さんが「${g.itemName}」を贈りました (${g.point.toString()}pt) ${g.message}`.trim(), atMs);
          break;
        }
        case 'nicoad':
          if (data.value.versions.case === 'v1') this.notice('nicoad', data.value.versions.value.message, atMs);
          break;
        case 'forwardedChat':
          this.pendingComments.push(forwardedToComment(data.value, atMs));
          break;
        case 'ssngUpdated': {
          const u = toSsngUpdate(data.value);
          log.info(`ssngUpdated: ${JSON.stringify({ ...u, raw: data.value.source })}`);
          if (u) this.emit({ type: 'ssng', update: u });
          break;
        }
        case 'tagUpdated':
          // 全件が届くので差し替える
          this.emit({ type: 'tags', tags: data.value.tags.map((t) => t.text).filter(Boolean) });
          break;
        default:
          break;
      }
    } else if (p.case === 'state') {
      const s = p.value;
      if (s.trialPanel) this.emitTrialPanel(s.trialPanel, atMs);
      this.applyState(s);
      if (s.marquee) {
        const op = s.marquee.display?.operatorComment;
        const notice: LiveNotice | null = op
          ? { kind: 'operator', text: op.content, link: op.link, at: atMs }
          : null;
        this.emit({ type: 'operatorComment', notice });
        if (notice) this.emit({ type: 'notice', notice });
      }
      if (s.enquete) {
        const e = s.enquete;
        if (e.status === Enquete_Status.Poll) this.notice('notification', `アンケート: ${e.question}`, atMs);
        else if (e.status === Enquete_Status.Result) {
          const lines = e.choices.map((c, i) => `${i + 1}. ${c.description} ${((c.perMille ?? 0) / 10).toFixed(1)}%`);
          this.notice('notification', `アンケート結果: ${e.question} / ${lines.join(' / ')}`, atMs);
        }
      }
      if (s.moveOrder) {
        const to = s.moveOrder.to;
        log.info(`moveOrder: ${to.case} ${JSON.stringify(to.value, (_k, v) => (typeof v === 'bigint' ? v.toString() : v))}`);
        if (to.case === 'jump' || to.case === 'redirect') {
          const wait = to.value.wait;
          this.emit({
            type: 'moveOrder',
            order: {
              kind: to.case,
              target: to.case === 'jump' ? to.value.content : to.value.uri,
              message: to.value.message,
              waitMs: wait ? Number(wait.seconds) * 1000 + Math.floor(wait.nanos / 1e6) : 0
            }
          });
        }
      }
      if (s.programStatus?.state === ProgramStatus_State.Ended) {
        this.ended = true;
        this.emit({ type: 'state', state: 'ended', message: '番組が終了しました。' });
      }
    }
  }

  /** 番組の状態のうち、最新の値を表示に反映するだけのもの */
  private applyState(s: NicoliveState): void {
    if (s.statistics) {
      // 届いた項目だけ更新する (state は変更があった項目しか含まない)
      const st = s.statistics;
      const patch: Partial<LiveStatistics> = {};
      if (st.viewers !== undefined) patch.viewers = Number(st.viewers);
      if (st.comments !== undefined) patch.comments = Number(st.comments);
      if (st.adPoints !== undefined) patch.adPoints = Number(st.adPoints);
      if (st.giftPoints !== undefined) patch.giftPoints = Number(st.giftPoints);
      if (st.timeshiftReservations !== undefined) patch.timeshiftReservations = Number(st.timeshiftReservations);
      this.updateStatistics(patch);
    }
    if (s.enquete) {
      const e = s.enquete;
      // Closed で消す。Poll = 投票中、Result = 結果 (得票率つき)
      this.emit({
        type: 'enquete',
        enquete:
          e.status === Enquete_Status.Closed
            ? null
            : {
                question: e.question,
                choices: e.choices.map((c) => ({ description: c.description, perMille: c.perMille })),
                status: e.status === Enquete_Status.Result ? 'result' : 'poll'
              }
      });
    }
    if (s.commentMode) {
      const layout = s.commentMode.layout;
      this.emit({
        type: 'commentLayout',
        layout:
          layout === CommentMode_Layout.SplitTop
            ? 'splitTop'
            : layout === CommentMode_Layout.Background
              ? 'background'
              : 'normal'
      });
    }
    if (s.commentLock) {
      const l = s.commentLock;
      const dur = l.followRestriction?.minimumFollowDuration;
      this.emit({
        type: 'commentLock',
        lock: {
          status:
            l.status === CommentLock_Status.Locked
              ? 'locked'
              : l.status === CommentLock_Status.Restricted
                ? 'restricted'
                : 'unrestricted',
          minimumFollowSec: dur ? Number(dur.seconds) : undefined
        }
      });
    }
    if (s.creatorSupportGoalStatus) {
      const c = s.creatorSupportGoalStatus;
      const g = c.goalStatus;
      this.emit({
        type: 'creatorSupport',
        support:
          c.display && g
            ? {
                rewardName: g.rewardName,
                rewardDisplayName: g.rewardDisplayName,
                progressRatio: g.progressRatio,
                currentPoint: Number(g.currentPoint),
                lowerPoint: Number(g.lowerPoint),
                upperPoint: Number(g.upperPoint),
                isAchieved: g.isAchieved
              }
            : null
      });
    }
  }

  /** 統計の一部を更新して、合成した値を通知する */
  private updateStatistics(patch: Partial<LiveStatistics>): void {
    this.statistics = { ...this.statistics, ...patch };
    this.emit({ type: 'statistics', statistics: this.statistics });
  }

  private notice(kind: LiveNotice['kind'], text: string, at: number): void {
    this.emit({ type: 'notice', notice: { kind, text, at } });
  }
}
