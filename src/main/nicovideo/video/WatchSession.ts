import type { WatchPageInfo, DomandStreamCandidate } from '@shared/types';
import { NicoApi, NicoEndpoint } from '@shared/constants';
import { describeAccessRestriction } from '@shared/utils/watchAccess';
import { NicoContext } from '../NicoContext';
import { createLogger } from '../../util/Logger';
import * as path from 'path';

const log = createLogger('WatchSession');

/**
 * セッション確立結果。
 */
export interface SessionResult {
  /** マスター m3u8 URL */
  contentUrl: string;
  /** DMS で配信されているか */
  isDMS: boolean;
  /** 失効までの予想時刻 (ms) */
  expireAt: number;
  /**
   * ゲスト(guestFetched)取得時、access-rights API が発行する `domand_bid` Cookie。
   * "name=value" 形式。CDN (delivery.domand.nicovideo.jp) への視聴許可トークンで、
   * Player ウィンドウの session に注入しないと variant m3u8 取得が 403 になる。
   * ログイン中Cookie送信時 (guestFetched=false) は null。
   */
  domandBidCookie: string | null;
}

/**
 * 視聴セッションを確立し、HLS マスタープレイリストURLを得る。
 *
 * 元: Niconicome-develop の Download/Video/V3/Session/WatchSession.cs
 *  (アドオン経由部分はここで直接実装)
 *
 * 配信は DMS (media.domand) のみ。POST /v1/watch/{id}/access-rights/hls で master.m3u8 URL を得る。
 * 旧方式の DMC (api.dmc.nico) はニコニコ側で停止済み。
 */
export class WatchSession {
  private session: SessionResult | null = null;
  private videoId: string;

  constructor(private readonly watch: WatchPageInfo) {
    this.videoId = watch.videoId;
  }

  /**
   * セッションを確立する。返り値の contentUrl で master.m3u8 を取得できる。
   */
  async ensure(audioOnly?: boolean, videoQualityId?: string): Promise<SessionResult> {
    if (this.session) return this.session;

    if (!this.watch.isDownloadable) {
      if (this.watch.accessRestriction) {
        throw new Error(describeAccessRestriction(this.watch.accessRestriction, this.watch.channel?.name));
      }
      throw new Error(
        this.watch.isEncrypted
          ? '動画が暗号化されているため、再生・ダウンロードできません'
          : 'この動画は再生・ダウンロードできません。会員限定か、削除された可能性があります'
      );
    }

    if (audioOnly) {
      if (!this.watch.domandAccessRightKey || this.watch.domandAudios.length === 0) {
        throw new Error('この動画は音声のみの再生に対応していません');
      }
      this.session = await this.ensureDMS(true);
      return this.session;
    }

    if (!this.watch.domandAccessRightKey || this.watch.domandVideos.length === 0) {
      throw new Error('再生できる映像が見つかりません。見る権限がない可能性があります');
    }
    try {
      this.session = await this.ensureDMS(false, videoQualityId);
    } catch (dmsErr) {
      throw new Error(`動画の配信を受けられませんでした: ${dmsErr instanceof Error ? dmsErr.message : String(dmsErr)}`);
    }

    return this.session;
  }

  /**
   * DMS API でセッションを確立する。
   *
   * POST https://nvapi.nicovideo.jp/v1/watch/{videoId}/access-rights/hls?actionTrackId=...
   * Headers: X-Access-Right-Key: {accessRightKey}
   * Body:    { outputs: [["video-id", "audio-id"]] }
   *
   * Response:
   *   { data: { contentUrl: "https://...master.m3u8", createTime, expireTime } }
   */
  private async ensureDMS(audioOnly?: boolean, videoQualityId?: string): Promise<SessionResult> {
    const ctx = NicoContext.get();
    const accessRightKey = this.watch.domandAccessRightKey!;

    const audio = this.pickBestStream(this.watch.domandAudios);
    if (!audio) {
      throw new Error('再生できる音声が見つかりません。見る権限がない可能性があります');
    }

    const videoCandidates = this.watch.domandVideos;
    const video = audioOnly ? null
      : (videoQualityId
          ? (videoCandidates.find(c => c.id === videoQualityId && c.isAvailable) ?? this.pickBestStream(videoCandidates))
          : this.pickBestStream(videoCandidates));
    if (!audioOnly && !video) {
      throw new Error('再生できる映像が見つかりません。見る権限がない可能性があります');
    }

    // accessRightKey (JWT) の payload.uid には watch API 取得時の actionTrackId が
    // 埋め込まれる (ゲスト取得時) ため、ここで新規生成せず同じ値を使い回す必要がある。
    // 別の actionTrackId を使うと uid 不一致で HTTP 400 INVALID_PARAMETER になる。
    const actionTrackId = this.watch.actionTrackId ?? this.generateActionTrackId();
    const url = NicoEndpoint.watchAccessRightsHls(this.videoId, actionTrackId);

    log.info('DMS session ensure:', url, audioOnly ? 'audioOnly' : `video=${video!.id}`, 'audio=', audio.id);

    interface AccessRightsResponse {
      data?: {
        contentUrl?: string;
        createTime?: string;
        expireTime?: string;
      };
      meta?: { status: number };
    }

    // debugDumpPath の設定 (設定画面から有効化)
    let debugDumpPath: string | undefined;
    const configStore = (await import('../../config/ConfigStore')).getConfigStore();
    const developerEnabled = configStore.get('developer.enabled') ?? false;
    const developerTargets = configStore.get('developer.apiDumpTargets') ?? [];

    if (developerEnabled && developerTargets.includes('session')) {
      debugDumpPath = configStore.get('developer.apiDumpPath') || path.join(process.cwd(), 'apitest');
      log.info(`Session API dump enabled: ${debugDumpPath}`);
    }

    const outputs = audioOnly ? [[audio.id]] : [[video!.id, audio.id]];
    // ゲスト取得 (v3_guest or Cookie無し) の場合、accessRightKey はゲストJWT。
    // ここで Cookie を送るとログイン済ユーザーIDと JWT payload.uid の不整合で
    // HTTP 400 INVALID_PARAMETER になるため、guestFetched に合わせて noCookie を切り替える。
    const guest = this.watch.guestFetched;
    // 受信側 (noCookieReceive) は常に false にする。
    // access-rights のレスポンスは domand_bid Cookie を発行しており、これが
    // CDN (delivery.domand.nicovideo.jp) への視聴許可トークンになっている。
    // guest時にこれを捨てると、署名付きURL自体はあっても variant m3u8 取得が 403 になる。
    const res = await ctx.http.postJson<AccessRightsResponse>(
      url,
      { outputs },
      {
        headers: {
          'X-Access-Right-Key': accessRightKey,
          'X-Request-With': NicoApi.WWW_BASE
        },
        noCookie: guest,
        noCookieReceive: false,
        debugDumpPath,
        debugLabel: 'session-dms'
      }
    );

    const contentUrl = res?.data?.contentUrl;
    if (!contentUrl) {
      throw new Error('ニコニコから動画の配信先を受け取れませんでした');
    }

    // expireTime はISO文字列で来る
    let expireAt = Date.now() + 1000 * 60 * 60; // フォールバック 1時間
    if (res.data?.expireTime) {
      const t = Date.parse(res.data.expireTime);
      if (!isNaN(t)) expireAt = t;
    }

    let domandBidCookie: string | null = null;
    if (guest) {
      const cookies = await ctx.cookieStore.rawJar.getCookies(url);
      const bid = cookies.find((c) => c.key === 'domand_bid');
      if (bid) domandBidCookie = `${bid.key}=${bid.value}`;
    }

    return {
      contentUrl,
      isDMS: true,
      expireAt,
      domandBidCookie
    };
  }

  dispose(): void {
    this.session = null;
  }

  private pickBestStream(
    candidates: DomandStreamCandidate[]
  ): DomandStreamCandidate | null {
    const available = candidates.filter((c) => c.isAvailable);
    if (available.length === 0) return null;
    available.sort((a, b) => b.qualityLevel - a.qualityLevel);
    return available[0];
  }

  private generateActionTrackId(): string {
    // 12文字のランダムID + アンダースコア + ms単位タイムスタンプ
    const chars =
      'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
    let r = '';
    for (let i = 0; i < 10; i++) {
      r += chars[Math.floor(Math.random() * chars.length)];
    }
    return `${r}_${Date.now()}`;
  }
}
