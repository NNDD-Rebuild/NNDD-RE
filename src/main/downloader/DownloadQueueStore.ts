import fs from 'node:fs';
import path from 'node:path';
import { app } from 'electron';
import type { DownloadQueueItem, DownloadStatusTypeValue } from '@shared/types';
import { DownloadStatusType } from '@shared/types';
import { writeFileAtomicSync } from '../util/atomicFile';
import { createLogger } from '../util/Logger';

const log = createLogger('DownloadQueueStore');

/** 次回の起動時に戻す項目。途中経過 (進捗・メッセージ・時刻) は残さない */
export type SavedQueueItem = Pick<
  DownloadQueueItem,
  | 'id'
  | 'videoId'
  | 'videoName'
  | 'saveDir'
  | 'isCommentOnly'
  | 'isCommentDiff'
  | 'isVideoOnly'
  | 'skipComments'
  | 'keepFileName'
  | 'isAudioOnly'
  | 'isLive'
  | 'activateTimeshift'
  | 'liveThumbnailUrl'
  | 'errorMessage'
> & {
  status: DownloadStatusTypeValue;
  /** コメントは保存し終えているか (取り直さない) */
  commentsDone: boolean;
};

export interface SavedQueue {
  /** 「全て一時停止」されていたか */
  globalPaused: boolean;
  items: SavedQueueItem[];
}

const queueFile = (): string => path.join(app.getPath('userData'), 'download-queue.json');

const RESTORABLE_STATUSES = new Set<unknown>([DownloadStatusType.WAIT, DownloadStatusType.PAUSED, DownloadStatusType.FAIL]);
/** ID は一時フォルダの名前になるので、別の場所を指す値を受け付けない */
const ITEM_ID_RE = /^[0-9a-f-]{36}$/i;

function parseItem(v: unknown): SavedQueueItem | null {
  if (typeof v !== 'object' || v === null) return null;
  const o = v as Record<string, unknown>;
  if (typeof o.id !== 'string' || !ITEM_ID_RE.test(o.id)) return null;
  if (typeof o.videoId !== 'string' || !o.videoId) return null;
  if (typeof o.saveDir !== 'string' || !o.saveDir) return null;
  if (!RESTORABLE_STATUSES.has(o.status)) return null;
  return {
    id: o.id,
    videoId: o.videoId,
    videoName: typeof o.videoName === 'string' && o.videoName ? o.videoName : o.videoId,
    saveDir: o.saveDir,
    status: o.status as DownloadStatusTypeValue,
    isCommentOnly: o.isCommentOnly === true,
    isCommentDiff: o.isCommentDiff === true,
    isVideoOnly: o.isVideoOnly === true,
    skipComments: o.skipComments === true,
    keepFileName: o.keepFileName === true,
    isAudioOnly: o.isAudioOnly === true,
    isLive: o.isLive === true,
    activateTimeshift: o.activateTimeshift === true,
    liveThumbnailUrl: typeof o.liveThumbnailUrl === 'string' ? o.liveThumbnailUrl : undefined,
    errorMessage: typeof o.errorMessage === 'string' ? o.errorMessage : null,
    commentsDone: o.commentsDone === true
  };
}

/** DL リストの未完了の項目を保存し、次回の起動時に戻す (元: 本家の downloadList.xml) */
export class DownloadQueueStore {
  /** 最後に書いた内容。進捗が動いただけのときに書き直さないため */
  private lastText: string | null = null;

  load(): SavedQueue {
    const empty: SavedQueue = { globalPaused: false, items: [] };
    let text: string;
    try {
      text = fs.readFileSync(queueFile(), 'utf-8');
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') log.warn('download queue load failed:', e);
      return empty;
    }
    try {
      const data = JSON.parse(text) as { globalPaused?: unknown; items?: unknown };
      if (!Array.isArray(data?.items)) throw new Error('items がありません');
      const seen = new Set<string>();
      const items = data.items.map(parseItem).filter((it): it is SavedQueueItem => {
        if (!it || seen.has(it.id)) return false;
        seen.add(it.id);
        return true;
      });
      if (items.length < data.items.length) log.warn(`skipped ${data.items.length - items.length} broken queue items`);
      return { globalPaused: data.globalPaused === true, items };
    } catch (e) {
      log.warn('download queue is broken, starting with an empty list:', e);
      return empty;
    }
  }

  save(queue: SavedQueue): void {
    const text = JSON.stringify(queue);
    if (text === this.lastText) return;
    try {
      writeFileAtomicSync(queueFile(), text);
      this.lastText = text;
    } catch (e) {
      log.warn('download queue save failed:', e);
    }
  }
}
