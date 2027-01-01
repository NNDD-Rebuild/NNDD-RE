import { ipcMain, webContents } from 'electron';
import { toUserFriendlyErrorMessage } from '@shared/utils/errorMessage';
import { normalizeSchedule, validateSchedule } from '@shared/utils/schedule';
import { IpcChannel, DownloadStatusType, ScheduleTargetType } from '@shared/types';
import type { Schedule } from '@shared/types';
import type { EnqueueResponse } from '@shared/types/download';
import type { EnqueueOptions } from '../../downloader/DownloadManager';
import { getConfigStore } from '../../config/ConfigStore';
import { AccountManager } from '../../nicovideo/auth/AccountManager';
import { sendWebhookNotify } from '../../notification/WebhookNotifier';
import type { IpcHandlerContext } from './context';

/**
 * ダウンロードキュー (DOWNLOAD_*)・スケジュール (SCHEDULE_*)・マイリスト差分DL (MYLIST_AUTO_*)。
 * DownloadManager の進捗イベントを全レンダラーへ中継する。
 */
export function registerDownloadHandlers(ctx: IpcHandlerContext): void {
  const { library, trayManager, dlManager, autoDl } = ctx;

  // 全レンダラーに進捗イベントをブロードキャスト
  dlManager.on('change', (item) => {
    for (const wc of webContents.getAllWebContents()) {
      wc.send(IpcChannel.DOWNLOAD_PROGRESS_EVENT, item);
    }
    const doneText = (item.videoName || item.videoId) + (item.warning ? `\n${item.warning}` : '');
    // 完了通知
    if (item.status === DownloadStatusType.SUCCESS) {
      if (getConfigStore().store.downloadNotify) trayManager?.notify('ダウンロード完了', doneText);
      if (getConfigStore().store.webhookNotify.notifyOnDownloadComplete) {
        void sendWebhookNotify({
          title: 'ダウンロード完了',
          description: doneText,
          level: 'success',
          videoId: item.videoId
        });
      }
    } else if (item.status === DownloadStatusType.FAIL) {
      // DLリストと同じ文にする (保存できなかった録画は、データが残っていることを message で知らせる)
      const reason =
        item.hasUnsavedRecording && item.message ? item.message : toUserFriendlyErrorMessage(item.errorMessage ?? '');
      const failText = `${item.videoName || item.videoId}: ${reason}`;
      if (getConfigStore().store.downloadNotify) trayManager?.notify('ダウンロード失敗', failText);
      if (getConfigStore().store.webhookNotify.notifyOnDownloadFail) {
        void sendWebhookNotify({
          title: 'ダウンロード失敗',
          description: failText,
          level: 'error',
          videoId: item.videoId
        });
      }
    }
  });
  // 録画は視聴が終わるまで始まらないので、録り逃しに気付けるよう知らせる
  dlManager.on('recordBlocked', (item) => {
    trayManager?.notify(
      '視聴中のため録画を始められません',
      `${item.videoName || item.videoId}: 視聴ウィンドウを閉じると録画を始めます`
    );
  });
  dlManager.on('recordDiskFull', (item, drive) => {
    trayManager?.notify(
      'ドライブの空きが無いため、録画が止まっています',
      `${item.videoName || item.videoId}: ${drive} の空きを増やすと、続きから録画します。録れた分は残っています`
    );
  });
  dlManager.on('changeAll', (items) => {
    for (const wc of webContents.getAllWebContents()) {
      wc.send(IpcChannel.DOWNLOAD_PROGRESS_EVENT, items);
    }
  });

  ipcMain.handle(IpcChannel.DOWNLOAD_LIST, () => dlManager.list());
  ipcMain.handle(IpcChannel.DOWNLOAD_ENQUEUE, (_e, opts: EnqueueOptions): EnqueueResponse => {
    // 同じ内容が登録済みなら、新しい項目ではなく既にある項目が返る
    const before = new Set(dlManager.list().map((it) => it.id));
    const item = dlManager.enqueue({ ...opts, source: 'manual' });
    return { ...item, alreadyQueued: before.has(item.id) };
  });
  ipcMain.handle(IpcChannel.DOWNLOAD_CANCEL, (_e, id: string) =>
    dlManager.cancel(id)
  );
  ipcMain.handle(IpcChannel.DOWNLOAD_CANCEL_ALL, () => {
    dlManager.cancelAll();
    return true;
  });
  ipcMain.handle(IpcChannel.DOWNLOAD_PAUSE, (_e, id: string) =>
    dlManager.pause(id)
  );
  ipcMain.handle(IpcChannel.DOWNLOAD_RESUME, (_e, id: string) =>
    dlManager.resume(id)
  );
  ipcMain.handle(IpcChannel.DOWNLOAD_PAUSE_ALL, () => {
    dlManager.pauseAll();
    return true;
  });
  ipcMain.handle(IpcChannel.DOWNLOAD_RESUME_ALL, () => {
    dlManager.resumeAll();
    return true;
  });
  ipcMain.handle(IpcChannel.DOWNLOAD_REMOVE, (_e, id: string) =>
    dlManager.remove(id)
  );
  ipcMain.handle(IpcChannel.DOWNLOAD_RETRY, (_e, id: string) =>
    dlManager.retry(id)
  );
  ipcMain.handle(IpcChannel.DOWNLOAD_CLEAR_COMPLETED, () => {
    dlManager.clearCompleted();
    return true;
  });

  // --- スケジュール ---
  const checkedSchedule = (s: Schedule): Schedule => {
    const normalized = normalizeSchedule(s);
    const problem = validateSchedule(normalized);
    if (problem) throw new Error(problem);
    // 登録を消したマイリストは実行時に見つからない。無効にして残すことはできる
    if (
      normalized.enabled &&
      normalized.targetType === ScheduleTargetType.MYLIST &&
      !library.myListDao.list(AccountManager.key).some((m) => m.myListUrl === normalized.targetMyListUrl)
    ) {
      throw new Error('対象のマイリストが登録されていません。マイリストを選び直してください');
    }
    return normalized;
  };
  ipcMain.handle(IpcChannel.SCHEDULE_LIST, () => library.scheduleDao.list(AccountManager.key));
  ipcMain.handle(IpcChannel.SCHEDULE_ADD, (_e, s: Schedule) => {
    library.scheduleDao.upsert(AccountManager.key, checkedSchedule(s));
    return true;
  });
  ipcMain.handle(IpcChannel.SCHEDULE_UPDATE, (_e, s: Schedule) => {
    library.scheduleDao.upsert(AccountManager.key, checkedSchedule(s));
    return true;
  });
  ipcMain.handle(IpcChannel.SCHEDULE_REMOVE, (_e, id: string) => {
    library.scheduleDao.remove(AccountManager.key, id);
    return true;
  });

  // マイリスト一括更新: 一覧の再取得と未再生数の更新のみ (DL キューには追加しない)
  ipcMain.handle(IpcChannel.MYLIST_AUTO_DOWNLOAD_ALL, async () => {
    return autoDl.renewAll(false);
  });
}
