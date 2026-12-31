import { EventEmitter } from 'node:events';
import { safeStorage, shell } from 'electron';
import { GitHubApi } from '@shared/constants';
import type { DeviceFlowEvent, DeviceFlowStartResult, GitHubStatus } from '@shared/types';
import { getConfigStore } from '../config/ConfigStore';
import { createLogger } from '../util/Logger';
import { DeviceFlowAuth } from './DeviceFlowAuth';
import { toUserFriendlyErrorMessage } from '@shared/utils/errorMessage';

const log = createLogger('GitHubAuthManager');

class GitHubAuthEvents extends EventEmitter {}

/**
 * GitHub OAuth Device Flow 認証の高レベルAPI。
 * 元: nicovideo/auth/AuthManager.ts と同様のパターン (safeStorage で暗号化してConfigStoreに永続化)。
 */
export class GitHubAuthManager {
  /** Device Flow の進捗を通知するイベントバス ('event' -> DeviceFlowEvent) */
  static readonly events: EventEmitter = new GitHubAuthEvents();

  private static pollTimer: NodeJS.Timeout | null = null;
  /** 開始・取り消しのたびに進める。控えた値と違えば、その待機は取り消されている */
  private static generation = 0;

  static async status(): Promise<GitHubStatus> {
    const cfg = getConfigStore().get('githubSync');
    if (!cfg.accessTokenEnc) return { loggedIn: false };
    return { loggedIn: true, username: cfg.username };
  }

  /** 復号済みアクセストークンを取得 (GistClient 用) */
  static getToken(): string | null {
    const cfg = getConfigStore().get('githubSync');
    if (!cfg.accessTokenEnc) return null;
    try {
      return safeStorage.decryptString(Buffer.from(cfg.accessTokenEnc, 'base64'));
    } catch (e) {
      log.warn('failed to decrypt access token:', e);
      return null;
    }
  }

  /** Device Flow を開始し、デバイスコード取得後に検証用ブラウザを開く。以降はバックグラウンドでポーリング。 */
  static async startDeviceFlow(): Promise<DeviceFlowStartResult | { error: string }> {
    if (!GitHubApi.CLIENT_ID) {
      return { error: 'この版の NNDD-RE では GitHub にログインできません (開発者による設定が必要です)' };
    }
    // 前回のポーリングが残っていればキャンセル
    this.cancelDeviceFlow();
    const generation = this.generation;

    let device;
    try {
      device = await DeviceFlowAuth.requestDeviceCode();
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      log.warn('requestDeviceCode failed:', message);
      return { error: toUserFriendlyErrorMessage(e) };
    }

    if (generation !== this.generation) return { error: 'ログインを取り消しました' };

    shell.openExternal(device.verificationUri).catch((e) => {
      log.warn('failed to open external browser:', e);
    });

    this.schedulePoll(generation, device.deviceCode, device.interval, Date.now() + device.expiresIn * 1000);

    return {
      userCode: device.userCode,
      verificationUri: device.verificationUri,
      expiresIn: device.expiresIn
    };
  }

  static cancelDeviceFlow(): void {
    this.generation++;
    if (this.pollTimer) {
      clearTimeout(this.pollTimer);
      this.pollTimer = null;
    }
  }

  private static schedulePoll(generation: number, deviceCode: string, intervalSec: number, deadline: number): void {
    let interval = intervalSec;
    const cancelled = (): boolean => generation !== this.generation;

    const tick = async (): Promise<void> => {
      if (cancelled()) return;
      if (Date.now() > deadline) {
        this.events.emit('event', {
          status: 'expired',
          message: '認証コードの有効期限が切れました'
        } satisfies DeviceFlowEvent);
        return;
      }

      let result;
      try {
        result = await DeviceFlowAuth.pollAccessToken(deviceCode);
      } catch (e) {
        if (cancelled()) return;
        // 一時的な通信エラー。コードの期限までは待ち続ける
        log.warn('poll failed, retrying:', e);
        this.pollTimer = setTimeout(tick, interval * 1000);
        return;
      }
      if (cancelled()) return;

      if (result.ok) {
        // 名前は表示に使うだけなので、取得できなくてもログインは完了させる
        const username = await DeviceFlowAuth.fetchUsername(result.accessToken).catch((e) => {
          log.warn('fetchUsername failed:', e);
          return undefined;
        });
        if (cancelled()) return;
        try {
          this.saveToken(result.accessToken, username);
        } catch (e) {
          this.events.emit('event', {
            status: 'error',
            message: toUserFriendlyErrorMessage(e)
          } satisfies DeviceFlowEvent);
          return;
        }
        this.events.emit('event', { status: 'success', username } satisfies DeviceFlowEvent);
        return;
      }

      switch (result.error) {
        case 'authorization_pending':
          this.pollTimer = setTimeout(tick, interval * 1000);
          return;
        case 'slow_down':
          interval += 5;
          this.pollTimer = setTimeout(tick, interval * 1000);
          return;
        case 'expired_token':
          this.events.emit('event', {
            status: 'expired',
            message: '認証コードの有効期限が切れました'
          } satisfies DeviceFlowEvent);
          return;
        case 'access_denied':
          this.events.emit('event', {
            status: 'denied',
            message: '認証がキャンセルされました'
          } satisfies DeviceFlowEvent);
          return;
        default:
          this.events.emit('event', {
            status: 'error',
            message: result.error
          } satisfies DeviceFlowEvent);
          return;
      }
    };

    this.pollTimer = setTimeout(tick, interval * 1000);
  }

  private static saveToken(accessToken: string, username: string | undefined): void {
    if (!safeStorage.isEncryptionAvailable()) {
      throw new Error('ログイン情報を暗号化する OS の機能を使えないため、GitHub のログインを保存できません');
    }
    const enc = safeStorage.encryptString(accessToken).toString('base64');
    const cfg = getConfigStore().get('githubSync');
    getConfigStore().set('githubSync', { ...cfg, accessTokenEnc: enc, username });
    log.debug('access token saved for:', username);
  }

  /** 認証が無効だと GitHub に断られたとき、ログインしていない状態に戻す。待っている間にログインし直していれば何もしない */
  static invalidate(token: string): void {
    if (this.getToken() !== token) return;
    log.warn('the access token was rejected by GitHub');
    this.logout();
    this.events.emit('event', {
      status: 'invalidated',
      message: 'GitHub の認証が無効になったため、ログアウトしました。もう一度ログインしてください'
    } satisfies DeviceFlowEvent);
  }

  static logout(): void {
    const cfg = getConfigStore().get('githubSync');
    getConfigStore().set('githubSync', {
      ...cfg,
      accessTokenEnc: undefined,
      username: undefined
    });
    log.debug('logged out');
  }
}
