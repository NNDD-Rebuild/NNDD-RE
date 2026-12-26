import { RssType } from '@shared/types';
import { extractMylistLikeId } from '@shared/utils/parseMylistUrl';
import { LibraryManager } from '../db/LibraryManager';
import { ChannelClient } from '../nicovideo/channel/ChannelClient';
import { AccountManager } from '../nicovideo/auth/AccountManager';
import { TrayManager } from '../tray/TrayManager';
import { getConfigStore } from '../config/ConfigStore';
import { createLogger } from '../util/Logger';
import { sendWebhookNotify } from '../notification/WebhookNotifier';

const log = createLogger('ChannelWatcher');

const MIN_INTERVAL_MIN = 5;
/** 1日。長すぎると setInterval の上限を超えて連続実行になる */
const MAX_INTERVAL_MIN = 24 * 60;

/**
 * 登録済みチャンネル (RssType.CHANNEL) の新着動画を定期ポーリングし、
 * 新しい動画を検知したら OS 通知 (トレイ) + Webhook 通知を行う。
 *
 * DLキューへの投入は行わない (通知のみ)。DLしたい場合は既存の
 * 「一括更新」(差分DL) やスケジュール自動DL機能を利用する。
 */
export class ChannelWatcher {
  private intervalId: NodeJS.Timeout | null = null;
  /** アカウント + マイリストURL → これまでに見た動画ID (アプリ起動中のみ保持。アカウントごとに別々の基準) */
  private seenVideoIds = new Map<string, Set<string>>();

  constructor(
    private readonly library: LibraryManager,
    private readonly trayManager: TrayManager | null | undefined
  ) {}

  start(): void {
    this.stop();
    const cfg = getConfigStore().get('channelWatch');
    if (!cfg?.enabled) return;
    const intervalMin = Math.min(MAX_INTERVAL_MIN, Math.max(MIN_INTERVAL_MIN, cfg.intervalMin || 30));
    const intervalMs = intervalMin * 60_000;
    log.info(`channel watcher started (interval=${intervalMin}min)`);
    this.intervalId = setInterval(() => this.tick(), intervalMs);
    // 起動直後にベースライン確立のため1回実行 (この回は通知しない)
    this.tick();
  }

  stop(): void {
    if (this.intervalId !== null) {
      clearInterval(this.intervalId);
      this.intervalId = null;
    }
  }

  private async tick(): Promise<void> {
    const cfg = getConfigStore().get('channelWatch');
    if (!cfg?.enabled) return;

    // 監視するのは今のアカウントに登録したチャンネルだけ
    const account = AccountManager.key;
    const channels = this.library.myListDao
      .list(account)
      .filter((ml) => ml.type === RssType.CHANNEL);

    for (const ch of channels) {
      try {
        const channelId = extractMylistLikeId(ch.myListUrl, RssType.CHANNEL);
        if (!channelId) continue;
        const id = `${account}\n${ch.myListUrl}`;
        const { items } = await ChannelClient.fetchChannelVideos(channelId, 1);
        const top = items[0];
        if (!top) continue;

        const seen = this.seenVideoIds.get(id);
        this.seenVideoIds.set(id, new Set([...(seen ?? []), ...items.map((it) => it.videoId)]));

        // 初回チェック時 (ベースライン確立) は通知しない
        if (!seen) continue;
        // 一覧は新しい順。見たことのある動画より上にあるものだけを新着とする
        // (先頭の動画が削除されて、古い動画が繰り上がっただけのときは通知しない)
        const known = items.findIndex((it) => seen.has(it.videoId));
        const newCount = known < 0 ? items.length : known;
        if (newCount === 0) continue;

        const title = `チャンネル新着: ${ch.myListName}`;
        const body = newCount > 1 ? `${top.title} ほか${newCount - 1}件` : top.title;
        log.info(`new video detected: ${ch.myListName} → ${top.videoId} ${body}`);
        this.trayManager?.notify(title, body);
        if (getConfigStore().store.webhookNotify.enabled) {
          void sendWebhookNotify({
            title,
            description: body,
            level: 'success',
            videoId: top.videoId
          });
        }
      } catch (e) {
        log.warn(`channel watch failed: ${ch.myListName}`, e);
      }
    }
  }
}
