import { Client } from '@xhayper/discord-rpc';
import { createLogger } from '../util/Logger';
import { getConfigStore } from '../config/ConfigStore';
import { liveWatchUrl, watchUrl } from '@shared/utils/nicoUrl';
import { isVideoId } from '@shared/utils/videoId';
import type { DiscordActivityInfo } from '@shared/types';

const log = createLogger('DiscordRpc');
/** Discord Developer Portal で発行したNNDD-RE用アプリのClient ID (公開情報。RPC接続のみでClient Secretは使わない) */
const DISCORD_CLIENT_ID = '1529880212769214575';
const GITHUB_REPO_URL = 'https://github.com/NNDD-Rebuild/NNDD-RE';
const LIVE_ID_PATTERN = /^lv\d+$/;

/**
 * Discord Rich Presence 連携。
 * ローカルのDiscordクライアント (IPCソケット) に接続してPresenceを更新する。
 * Discordが起動していない場合は接続に失敗するが、致命的エラーとはせず警告ログのみ出す。
 */
class DiscordRpcManagerImpl {
  private client: Client | null = null;
  private connectedClientId = '';
  private connecting: Promise<boolean> | null = null;
  /** プレイヤーウィンドウ (webContents.id) ごとの再生中の情報。最後に更新されたものが末尾で、それを表示する */
  private readonly activities = new Map<number, DiscordActivityInfo>();
  private syncing: Promise<void> | null = null;
  private dirty = false;

  private async ensureConnected(clientId: string): Promise<boolean> {
    if (this.client?.isConnected && this.connectedClientId === clientId) {
      return true;
    }
    if (this.connectedClientId !== clientId) {
      await this.disconnect();
    }
    if (this.connecting) return this.connecting;

    this.connecting = (async (): Promise<boolean> => {
      try {
        const client = new Client({ clientId });
        await client.login();
        this.client = client;
        this.connectedClientId = clientId;
        log.info('connected');
        return true;
      } catch (e) {
        log.warn('connect failed (Discordが起動していない可能性があります):', e);
        this.client = null;
        this.connectedClientId = '';
        return false;
      } finally {
        this.connecting = null;
      }
    })();
    return this.connecting;
  }

  async disconnect(): Promise<void> {
    const client = this.client;
    this.client = null;
    this.connectedClientId = '';
    if (client) {
      try {
        await client.destroy();
      } catch (e) {
        log.warn('disconnect error:', e);
      }
    }
  }

  setActivity(info: DiscordActivityInfo, ownerId: number): Promise<void> {
    this.activities.delete(ownerId);
    this.activities.set(ownerId, info);
    return this.sync();
  }

  /** ownerId のウィンドウの表示をやめる。ほかに再生中のウィンドウがあれば、その表示に戻す */
  clearActivity(ownerId: number): Promise<void> {
    if (!this.activities.delete(ownerId)) return Promise.resolve();
    return this.sync();
  }

  /** 設定変更時に呼ぶ。無効化された場合は切断し、それ以外は再生中のPresenceを新しい設定で送り直す */
  onConfigChanged(): Promise<void> {
    return this.sync();
  }

  /**
   * 今の状態を Discord へ反映する。接続や送信を待つ間に状態が変わったら、終わった後にもう一度反映する
   * (並行して送ると、接続を待つ間に閉じたウィンドウの表示が後から出て残る)
   */
  private sync(): Promise<void> {
    this.dirty = true;
    this.syncing ??= (async () => {
      try {
        while (this.dirty) {
          this.dirty = false;
          await this.applyLatest();
        }
      } finally {
        this.syncing = null;
      }
    })();
    return this.syncing;
  }

  private async applyLatest(): Promise<void> {
    if (!getConfigStore().store.discordRpc.enabled) {
      await this.disconnect();
      return;
    }
    if (this.activities.size === 0) {
      if (!this.client?.isConnected) return;
      try {
        await this.client.user?.clearActivity();
      } catch (e) {
        log.warn('clearActivity failed:', e);
      }
      return;
    }
    const ok = await this.ensureConnected(DISCORD_CLIENT_ID);
    // 接続を待つ間に変わっていたら、古い内容は送らず sync の次の周回に任せる
    if (!ok || !this.client || this.dirty) return;
    const info = [...this.activities.values()][this.activities.size - 1];
    const cfg = getConfigStore().store.discordRpc;

    const endTimestamp = info.durationSec
      ? info.startedAtMs + info.durationSec * 1000
      : undefined;

    const isLive = info.kind === 'live' || info.kind === 'timeshift';
    const stateText =
      info.kind === 'live' ? 'NNDD-REで生放送を視聴中' : info.kind === 'timeshift' ? 'NNDD-REでタイムシフトを視聴中' : 'NNDD-REで視聴中';

    const buttons: { label: string; url: string }[] = [];
    if (isLive) {
      if (LIVE_ID_PATTERN.test(info.videoId)) {
        buttons.push({ label: '生放送を見る', url: liveWatchUrl(info.videoId) });
      }
    } else if (isVideoId(info.videoId)) {
      // ローカル専用ファイル (LANライブラリ等) は動画IDが取れないため、ボタンを出さない
      buttons.push({ label: '動画を見る', url: watchUrl(info.videoId) });
    }
    if (cfg.showGithubButton) {
      buttons.push({ label: 'GitHub', url: GITHUB_REPO_URL });
    }

    try {
      await this.client.user?.setActivity({
        details: cfg.showTitle ? info.title.slice(0, 128) : stateText,
        state: stateText,
        startTimestamp: info.startedAtMs,
        endTimestamp,
        largeImageKey: cfg.showThumbnail ? info.thumbnailUrl : undefined,
        largeImageText: cfg.showThumbnail && cfg.showTitle ? info.title.slice(0, 128) : undefined,
        buttons: buttons.length > 0 ? buttons : undefined,
        instance: false
      });
    } catch (e) {
      log.warn('setActivity failed:', e);
    }
  }

  status(): { connected: boolean } {
    return { connected: Boolean(this.client?.isConnected) };
  }
}

let instance: DiscordRpcManagerImpl | null = null;

export function getDiscordRpcManager(): DiscordRpcManagerImpl {
  if (!instance) instance = new DiscordRpcManagerImpl();
  return instance;
}
