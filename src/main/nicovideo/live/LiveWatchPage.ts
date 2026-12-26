import type { LiveAkashicInfo, LiveProgramInfo, LiveSupplier } from '@shared/types';
import { NicoApi, NicoEndpoint, NicoHeaders } from '@shared/constants';
import type { CookieSession } from '../auth/CookieStore';
import { NicoContext } from '../NicoContext';
import { createLogger } from '../../util/Logger';
import { NicoApiError } from '../NicoHttp';
import type { NicoLiveSupplierNode } from '../apiTypes';

const log = createLogger('LiveWatchPage');

export const LIVE_ORIGIN = NicoApi.LIVE_BASE;

/** 生放送 watchページ解析結果 */
export interface LiveWatchPageInfo {
  program: LiveProgramInfo;
  /** 視聴WebSocketのURL。空なら視聴不可 (タイムシフト未予約・会員限定等) */
  webSocketUrl: string;
  isLoggedIn: boolean;
  /** 会員種別 (premium / standard 等、未ログインは non) */
  accountType: string;
  /** タイムシフト公開状態 (programTimeshift.publication.status: Before / Open 等)。無ければ空 */
  timeshiftPublication: string;
  /** ニコ生ゲーム (akashic) の実行に必要な情報 */
  akashic: LiveAkashicInfo;
}

/** タイムシフトの予約・視聴開始 (確認の上で実行する) が必要なことを示すエラーコード */
export const TIMESHIFT_ACTIVATION_REQUIRED = 'TIMESHIFT_ACTIVATION_REQUIRED';

/** 視聴できない理由を表すエラー (UI にそのまま表示できるメッセージを持つ) */
export class LiveUnavailableError extends Error {
  /**
   * @param code IPC 越しには message しか渡らないため、コードは message 先頭に `[CODE]` として埋め込む
   */
  constructor(message: string, code?: string) {
    super(code ? `[${code}] ${message}` : message);
    this.name = 'LiveUnavailableError';
  }
}

function decodeHtmlEntities(s: string): string {
  return s
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

/** live.nicovideo.jp の HTML から `#embedded-data` の data-props を取り出す。無ければ null */
export function parseEmbeddedData(html: string): Record<string, any> | null {
  const m = html.match(/id="embedded-data"\s+data-props="([^"]*)"/);
  return m ? (JSON.parse(decodeHtmlEntities(m[1])) as Record<string, any>) : null;
}

/** URL・番組ID文字列から lv/co/ch ID を取り出す (小文字にそろえる)。取れなければ null */
export function normalizeLiveId(input: string): string | null {
  const m = input.trim().match(/\b(lv\d+|co\d+|ch\d+)\b/i);
  return m ? m[1].toLowerCase() : null;
}

/** embedded-data の program.supplier → LiveSupplier */
function toSupplier(s: NicoLiveSupplierNode | null | undefined): LiveSupplier | null {
  if (!s || typeof s !== 'object' || !s.name) return null;
  return {
    type: String(s.supplierType ?? ''),
    id: String(s.programProviderId ?? ''),
    name: String(s.name),
    iconUrl: String(s.icons?.uri150x150 ?? s.icons?.uri50x50 ?? ''),
    pageUrl: String(s.pageUrl ?? ''),
    level: typeof s.level === 'number' ? s.level : undefined
  };
}

/** 秒 (unix) → ms。値が無ければ 0 */
const secToMs = (v: unknown): number => (typeof v === 'number' ? v * 1000 : 0);

/** 番組ページの取得の制限時間。応答が止まったときに、録画の開始や再接続が進まなくならないようにする */
const WATCH_PAGE_TIMEOUT_MS = 20_000;

async function getWatchHtml(id: string, account?: CookieSession): Promise<string> {
  return NicoContext.get().http.getText(`${LIVE_ORIGIN}/watch/${id}`, {
    account,
    signal: AbortSignal.timeout(WATCH_PAGE_TIMEOUT_MS),
    headers: { Referer: `${LIVE_ORIGIN}/` }
  });
}

/** チャンネルページで放送中の番組 */
export interface ChannelOnairProgram {
  /** lv + 数字 */
  id: string;
  title: string;
}

/** チャンネルページ (ch.nicovideo.jp/chN) から放送中の番組を探す (ページ上の並び順)。取得失敗・無しは空配列 */
export async function findChannelOnairPrograms(chId: string): Promise<ChannelOnairProgram[]> {
  try {
    const html = await NicoContext.get().http.getText(`https://ch.nicovideo.jp/${chId}`);
    const ids = [...new Set([...html.matchAll(/data-live_id="(\d+)"\s+data-live_status="onair"/g)].map((m) => m[1]))];
    return ids.map((n) => {
      const t = html.match(new RegExp(`g-live-lv${n}[\\s\\S]*?g-live-title">\\s*<a[^>]*>\\s*([^<]*?)\\s*</a>`));
      return { id: `lv${n}`, title: t ? decodeHtmlEntities(t[1]) : `lv${n}` };
    });
  } catch {
    return [];
  }
}

/**
 * `live.nicovideo.jp/watch/{id}` を取得し、`#embedded-data` の data-props を解析する。
 * co/ch ID を渡した場合は現在の放送にリダイレクトされる。
 * @param account 取得に使うアカウント (CookieStore.current() の値)。未指定は今のアカウント
 */
export async function fetchLiveWatchPage(id: string, account?: CookieSession): Promise<LiveWatchPageInfo> {
  let html: string;
  try {
    html = await getWatchHtml(id, account);
  } catch (e) {
    // ch/co の URL は、放送中または直近の番組が無い (公式番組の ch 等も含む) と 404 になる
    if (e instanceof NicoApiError && e.httpStatus === 404 && /^(?:ch|co)\d+$/i.test(id)) {
      // チャンネルは /watch/chN が 404 でも、チャンネルページに放送中の番組があることがある
      const lv = /^ch\d+$/i.test(id) ? ((await findChannelOnairPrograms(id))[0]?.id ?? null) : null;
      if (lv) {
        html = await getWatchHtml(lv, account);
      } else {
        throw new LiveUnavailableError(
          `${id} の放送中・視聴可能な番組が見つかりません (放送前、または番組ID/URLで開く必要があります)`
        );
      }
    } else {
      throw e;
    }
  }
  // embedded-data は外部データなので必要なフィールドだけ防御的に読む
  const props = parseEmbeddedData(html);
  if (!props) throw new Error('生放送ページの解析に失敗しました (embedded-data が見つかりません)');
  const program = props.program ?? {};
  const socialGroup = props.socialGroup ?? {};

  const info: LiveProgramInfo = {
    programId: String(program.nicoliveProgramId ?? id),
    title: String(program.title ?? ''),
    status: String(program.status ?? ''),
    providerType: String(program.providerType ?? ''),
    supplierName: String(program.supplier?.name ?? socialGroup.name ?? ''),
    beginTimeMs: secToMs(program.beginTime),
    endTimeMs: secToMs(program.endTime),
    vposBaseTimeMs: secToMs(program.vposBaseTime),
    thumbnailUrl: String(
      program.thumbnail?.huge?.s640x360 ??
        program.thumbnail?.small ??
        program.listingThumbnail ??
        socialGroup.thumbnailImageUrl ??
        ''
    ),
    chasePlayEnabled: Boolean(program.isChasePlayEnabled),
    commentCount: typeof program.statistics?.commentCount === 'number' ? program.statistics.commentCount : 0,
    description: String(program.description ?? ''),
    tags: Array.isArray(program.tag?.list)
      ? program.tag.list.map((t: any) => String(t?.text ?? '')).filter(Boolean)
      : [],
    supplier: toSupplier(program.supplier),
    timeshiftReservationCount:
      typeof program.statistics?.timeshiftReservationCount === 'number'
        ? program.statistics.timeshiftReservationCount
        : undefined
  };

  return {
    program: info,
    webSocketUrl: String(props.site?.relive?.webSocketUrl ?? ''),
    isLoggedIn: Boolean(props.user?.isLoggedIn),
    accountType: String(props.user?.accountType ?? ''),
    timeshiftPublication: String(props.programTimeshift?.publication?.status ?? ''),
    akashic: {
      enabled: Boolean(props.akashic?.enabled),
      coeContentBaseUrl: String(props.site?.coe?.coeContentBaseUrl ?? ''),
      account:
        props.user?.isLoggedIn && props.user.id != null
          ? {
              id: String(props.user.id),
              name: String(props.user.nickname ?? ''),
              premium: Boolean(props.user.isPremium)
            }
          : undefined
    }
  };
}

/** webSocketUrl が空のとき、ユーザーに見せる理由を推定したエラーを作る */
export function unavailableError(page: LiveWatchPageInfo): LiveUnavailableError {
  if (page.isLoggedIn && page.program.status === 'ENDED' && page.timeshiftPublication === 'Open') {
    return new LiveUnavailableError(
      'タイムシフトを視聴するには、予約と視聴開始の操作が必要です。',
      TIMESHIFT_ACTIVATION_REQUIRED
    );
  }
  return new LiveUnavailableError(describeUnavailable(page));
}

/** webSocketUrl が空のとき、ユーザーに見せる理由を推定する */
export function describeUnavailable(page: LiveWatchPageInfo): string {
  const { status } = page.program;
  if (!page.isLoggedIn) return 'ログインしていないため視聴できません。';
  if (status === 'ENDED') return 'この番組は終了しています (タイムシフト未予約、または公開期間外の可能性があります)。';
  if (status === 'RELEASED') return 'この番組はまだ開始していません。';
  return 'この番組は視聴できません (会員限定・視聴権が必要な番組の可能性があります)。';
}

/**
 * タイムシフトの予約 → 視聴開始 を行う。
 * 視聴開始 (PATCH) で視聴期限のカウントが始まり取り消せないため、必ずユーザー確認後に呼ぶこと。
 */
export async function activateTimeshift(programId: string, account?: CookieSession): Promise<void> {
  const url = NicoEndpoint.liveTimeshiftReservation(programId);
  const headers = { 'X-Frontend-Id': NicoHeaders.LIVE_FRONTEND_ID, Origin: LIVE_ORIGIN, Referer: `${LIVE_ORIGIN}/` };
  const http = NicoContext.get().http;

  // 予約 (既に予約済みなら errorCode=DUPLICATED が返るので無視する)
  const reserve = await http.fetch(url, { method: 'POST', headers, account });
  if (!reserve.ok) {
    const body = (await reserve.json().catch(() => ({}))) as { meta?: { errorCode?: string } };
    if (body.meta?.errorCode !== 'DUPLICATED') {
      throw new Error(`タイムシフトの予約に失敗しました (HTTP ${reserve.status} ${body.meta?.errorCode ?? ''})`.trim());
    }
  }
  // 視聴開始
  const use = await http.fetch(url, { method: 'PATCH', headers, account });
  if (!use.ok) {
    const body = (await use.json().catch(() => ({}))) as { meta?: { errorCode?: string } };
    throw new Error(`タイムシフトの視聴開始に失敗しました (HTTP ${use.status} ${body.meta?.errorCode ?? ''})`.trim());
  }
}

const TIMESHIFT_ERROR_MESSAGES: Record<string, string> = {
  PROGRAM_NOT_FOUND: '番組が見つかりません (削除された可能性があります)',
  EXPIRED_GENERAL: 'タイムシフトの公開期間が終了しています',
  DUPLICATED: '既に予約済みです',
  UNAUTHORIZED: 'ログインが必要です',
  FORBIDDEN: 'この番組は予約できません'
};

/** タイムシフト API のエラー応答から、利用者向けの文面を作る (未知のコードはそのまま添える) */
async function timeshiftErrorText(res: Response, action: string): Promise<string> {
  const body = ((await res.json().catch(() => null)) ?? {}) as { meta?: { errorCode?: string; errorMessage?: string } };
  const code = body.meta?.errorCode ?? '';
  log.warn(`timeshift ${action} failed: HTTP ${res.status} ${JSON.stringify(body)}`);
  const known = TIMESHIFT_ERROR_MESSAGES[code];
  if (known) return `${action}に失敗しました: ${known}`;
  return `${action}に失敗しました (HTTP ${res.status}${code ? ` ${code}` : ''})`;
}

/**
 * タイムシフトを予約する (視聴開始はしない。視聴期限のカウントは始まらない)。
 * 既に予約済み (DUPLICATED) はエラーにしない
 */
export async function reserveTimeshift(programId: string): Promise<void> {
  const url = NicoEndpoint.liveTimeshiftReservation(programId);
  const headers = { 'X-Frontend-Id': NicoHeaders.LIVE_FRONTEND_ID, Origin: LIVE_ORIGIN, Referer: `${LIVE_ORIGIN}/` };
  const res = await NicoContext.get().http.fetch(url, { method: 'POST', headers });
  if (res.ok) return;
  const cloned = res.clone();
  const body = (await cloned.json().catch(() => ({}))) as { meta?: { errorCode?: string } };
  if (body.meta?.errorCode === 'DUPLICATED') return;
  throw new Error(await timeshiftErrorText(res, 'タイムシフトの予約'));
}

/** タイムシフトの予約を解除する (複数指定可) */
export async function cancelTimeshiftReservations(programIds: string[]): Promise<void> {
  const ids = programIds.map((id) => id.toLowerCase()).filter((id) => /^lv\d+$/.test(id));
  if (ids.length === 0) throw new Error('解除する番組IDが指定されていません');
  const url = NicoEndpoint.liveTimeshiftReservations(ids);
  const headers = { 'X-Frontend-Id': NicoHeaders.LIVE_FRONTEND_ID, Origin: LIVE_ORIGIN, Referer: `${LIVE_ORIGIN}/` };
  const res = await NicoContext.get().http.fetch(url, { method: 'DELETE', headers });
  // 応答の形式は未確認なので、成功時も内容をログに残す
  if (res.ok) {
    log.info(`timeshift cancel ok: ${ids.join(',')} -> ${(await res.text().catch(() => '')).slice(0, 500)}`);
    return;
  }
  throw new Error(await timeshiftErrorText(res, 'タイムシフト予約の解除'));
}
