import { buildDefaultHeaders, NicoApi } from '@shared/constants';
import { CookieStore, type CookieSession } from './auth/CookieStore';
import { createLogger } from '../util/Logger';
import fs from 'node:fs';
import path from 'node:path';
import type { NicoApiErrorBody } from './apiTypes';
import { MaintenanceMonitor } from './MaintenanceMonitor';

const log = createLogger('NicoHttp');

/**
 * HTTPエラー時、bodyのJSONから読み取れた errorCode 等を保持する例外。
 * 動画の「非公開/削除済み/ログイン必要」等を呼び出し元で区別するために使う。
 */
export class NicoApiError extends Error {
  constructor(
    message: string,
    public readonly httpStatus: number,
    public readonly errorCode?: string,
    public readonly errorMessage?: string
  ) {
    super(message);
    this.name = 'NicoApiError';
  }
}

/** 429 (短時間に送りすぎ) か。時間を置けば通るので、登録数の上限とは区別する */
export function isRateLimitError(e: unknown): boolean {
  return e instanceof NicoApiError && e.httpStatus === 429;
}

/**
 * 登録数の上限に達したエラーか。実通信で確認できているのは NG の HTTP 409 / errorCode `MAX_SETTINGS` のみ。
 * ほかは未検証なので、errorCode に MAX / LIMIT を含むものを上限とみなす
 */
export function isLimitError(e: unknown): boolean {
  return e instanceof NicoApiError && !isRateLimitError(e) && /MAX|LIMIT/i.test(e.errorCode ?? '');
}

/** !res.ok 時、bodyをJSONとして読み取れれば errorCode 等を含む NicoApiError を返す */
async function buildApiError(url: string, res: Response, method = 'GET'): Promise<NicoApiError> {
  const text = await res.text().catch(() => '');
  let errorCode: string | undefined;
  let errorMessage: string | undefined;
  try {
    const body = JSON.parse(text) as NicoApiErrorBody;
    errorCode = body.meta?.errorCode;
    errorMessage = body.meta?.errorMessage;
  } catch {
    // bodyがJSONでない (HTMLエラーページ等) 場合はerrorCode無しで進める
  }
  log.warn(
    `${method} ${url} failed: HTTP ${res.status} errorCode=${errorCode ?? '(none)'} errorMessage=${errorMessage ?? '(none)'}`
  );
  return new NicoApiError(
    `${method} ${url} failed: HTTP ${res.status}${errorCode ? ` errorCode=${errorCode}` : ''}`,
    res.status,
    errorCode,
    errorMessage
  );
}

/** 応答が止まった API で、画面や定期処理が待ち続けないようにする既定のタイムアウト */
const DEFAULT_TIMEOUT_MS = 30_000;
/**
 * 動画セグメント・画像などの既定。データがこの時間届かなければ打ち切る。
 * 遅い回線で大きなファイルを受信しているときに打ち切らないよう、全体の時間では制限しない
 */
const BINARY_IDLE_TIMEOUT_MS = 60_000;

export interface NicoHttpOptions extends Omit<RequestInit, 'headers'> {
  headers?: Record<string, string>;
  /** このアカウントの Cookie で送る (CookieStore.current() の値)。未指定は今のアカウント */
  account?: CookieSession;
  /** Cookieを送らない場合 true */
  noCookie?: boolean;
  /** 自動的にレスポンスのSet-Cookieを取り込まない場合 true */
  noCookieReceive?: boolean;
  /** 本文の受信が終わるまでのタイムアウト (ms)。既定は DEFAULT_TIMEOUT_MS (getBinary は BINARY_IDLE_TIMEOUT_MS)。0 で無し (signal で管理する場合) */
  timeoutMs?: number;
  /** APIレスポンスをダンプするフォルダパス */
  debugDumpPath?: string;
  /** APIレスポンスのダンプ用ラベル */
  debugLabel?: string;
}

/**
 * ニコニコAPI向け HTTPクライアント。
 * 元: Niconicome-develop NicoHttp.cs
 *
 * - 必須ヘッダー (X-Frontend-Id 等) を常に付与
 * - CookieStore と連動し、リクエストCookie送信・レスポンスSet-Cookie取り込みを自動化
 */
export class NicoHttp {
  constructor(private readonly cookieStore: CookieStore) {}

  async fetch(url: string, opts: NicoHttpOptions = {}): Promise<Response> {
    // 応答を待つ間にアカウントが切り替わっても、応答の Cookie を送信時のアカウントへ保存する
    const session = this.cookieStore.resolve(opts.account);
    const headers: Record<string, string> = {
      ...buildDefaultHeaders(),
      ...(opts.headers ?? {})
    };

    if (!opts.noCookie) {
      const cookieHeader = await this.cookieStore.cookieHeader(url, session);
      if (cookieHeader) headers['Cookie'] = cookieHeader;
    }

    const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const signals = [opts.signal, timeoutMs > 0 ? AbortSignal.timeout(timeoutMs) : null].filter((s) => !!s);

    const res = await fetch(url, {
      ...opts,
      headers,
      // 本文の受信中も有効にするため、応答のヘッダーが届いても解除しない
      signal: signals.length > 0 ? AbortSignal.any(signals) : undefined,
      redirect: opts.redirect ?? 'follow'
    });

    if (!opts.noCookieReceive) {
      const setCookies = res.headers.getSetCookie?.() ?? [];
      if (setCookies.length > 0) {
        await this.cookieStore.receive(setCookies, url, session);
      }
    }

    await MaintenanceMonitor.observe(url, res);

    return res;
  }

  async getText(url: string, opts: NicoHttpOptions = {}): Promise<string> {
    const res = await this.fetch(url, opts);
    if (!res.ok) {
      throw await buildApiError(url, res);
    }
    return res.text();
  }

  async getJson<T = unknown>(
    url: string,
    opts: NicoHttpOptions = {}
  ): Promise<T> {
    // ニコニコの watch v3 等は Apache の Content Negotiation で
    // Accept: application/json 単体を送ると 406 を返す ("Available variants: v3.php")。
    // 必ず */* を含めてリクエストする。
    const res = await this.fetch(url, {
      ...opts,
      headers: { Accept: 'application/json, */*;q=0.8', ...(opts.headers ?? {}) }
    });
    if (!res.ok) {
      throw await buildApiError(url, res);
    }
    const data = (await res.json()) as T;

    // debugDumpPath が指定されている場合、レスポンスを保存
    if (opts.debugDumpPath) {
      this.dumpResponse(opts.debugDumpPath, opts.debugLabel || 'api', url, data);
    }

    return data;
  }

  async postJson<T = unknown>(
    url: string,
    body: unknown,
    opts: NicoHttpOptions = {}
  ): Promise<T> {
    const res = await this.fetch(url, {
      ...opts,
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, */*;q=0.8',
        ...(opts.headers ?? {})
      },
      body: JSON.stringify(body)
    });
    if (!res.ok) {
      throw await buildApiError(url, res, 'POST');
    }
    const data = (await res.json()) as T;

    // debugDumpPath が指定されている場合、リクエスト＋レスポンスを保存
    if (opts.debugDumpPath) {
      this.dumpResponse(opts.debugDumpPath, opts.debugLabel || 'api', url, data, body);
    }
    
    return data;
  }

  /**
   * nvapi の書き込み系 (POST/PUT/DELETE) 共通。Web 版と同じく Origin / X-Request-With を付ける。
   * - form: application/x-www-form-urlencoded で送る (マイリスト作成・更新、NG 追加など)
   * - json: application/json で送る (NG 削除など)
   * - どちらも無ければボディなし (項目追加・削除などクエリだけで済むもの)
   * 成功時のレスポンスが空 (201 + meta のみ等) でも例外にしない。
   */
  async send<T = unknown>(
    method: 'POST' | 'PUT' | 'DELETE',
    url: string,
    opts: NicoHttpOptions & { form?: Record<string, string>; json?: unknown } = {}
  ): Promise<T> {
    const { form, json, ...rest } = opts;
    const headers: Record<string, string> = {
      Accept: 'application/json;charset=utf-8',
      Origin: NicoApi.WWW_BASE,
      'X-Request-With': NicoApi.WWW_BASE,
      ...(rest.headers ?? {})
    };
    let body: string | undefined;
    if (form) {
      headers['Content-Type'] = 'application/x-www-form-urlencoded';
      body = new URLSearchParams(form).toString();
    } else if (json !== undefined) {
      headers['Content-Type'] = 'application/json';
      body = JSON.stringify(json);
    }
    const res = await this.fetch(url, { ...rest, method, headers, body });
    if (!res.ok) {
      throw await buildApiError(url, res, method);
    }
    const text = await res.text();
    if (!text) return undefined as T;
    try {
      return JSON.parse(text) as T;
    } catch {
      return undefined as T;
    }
  }

  /**
   * APIレスポンスをJSONファイルに保存する
   */
  private dumpResponse(
    dumpDir: string,
    label: string,
    url: string,
    responseData: unknown,
    requestBody?: unknown
  ): void {
    try {
      if (!fs.existsSync(dumpDir)) {
        fs.mkdirSync(dumpDir, { recursive: true });
      }

      const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
      const filename = `${label}-${timestamp}.json`;
      const filepath = path.join(dumpDir, filename);

      const dump = {
        timestamp: new Date().toISOString(),
        url,
        request: requestBody ? { body: requestBody } : undefined,
        response: responseData
      };

      fs.writeFileSync(filepath, JSON.stringify(dump, null, 2), 'utf-8');
      log.debug(`API dump saved: ${filename}`);
    } catch (e) {
      log.warn('Failed to dump API response:', e);
    }
  }

  async getBinary(url: string, opts: NicoHttpOptions = {}): Promise<Buffer> {
    if (opts.timeoutMs !== undefined) return this.receiveBinary(url, opts);
    const idle = new AbortController();
    const abort = (): void =>
      idle.abort(new DOMException(`GET ${url}: ${BINARY_IDLE_TIMEOUT_MS / 1000}秒間データが届きませんでした`, 'TimeoutError'));
    let timer = setTimeout(abort, BINARY_IDLE_TIMEOUT_MS);
    try {
      return await this.receiveBinary(
        url,
        { ...opts, timeoutMs: 0, signal: opts.signal ? AbortSignal.any([opts.signal, idle.signal]) : idle.signal },
        () => {
          clearTimeout(timer);
          timer = setTimeout(abort, BINARY_IDLE_TIMEOUT_MS);
        }
      );
    } finally {
      clearTimeout(timer);
    }
  }

  /** @param onData データが届くたびに呼ぶ */
  private async receiveBinary(url: string, opts: NicoHttpOptions, onData?: () => void): Promise<Buffer> {
    const res = await this.fetch(url, opts);
    if (!res.ok) {
      throw new Error(`GET ${url} failed: HTTP ${res.status}`);
    }
    onData?.();
    if (!res.body) return Buffer.alloc(0);
    const chunks: Uint8Array[] = [];
    const reader = res.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return Buffer.concat(chunks);
      onData?.();
      chunks.push(value);
    }
  }
}
