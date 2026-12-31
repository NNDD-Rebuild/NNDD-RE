import { autoUpdater } from 'electron-updater';
import {
  app,
  dialog,
  webContents,
  Notification,
  type BrowserWindow,
  type MessageBoxOptions
} from 'electron';
import { IpcChannel } from '@shared/types';
import { createLogger } from '../util/Logger';
import { getConfigStore } from '../config/ConfigStore';
import { toUserFriendlyErrorMessage } from '@shared/utils/errorMessage';

const log = createLogger('Update');

/**
 * 自動更新管理。
 * `electron-updater` を使い GitHub Releases から更新を取得。
 *
 * 元: src/org/mineap/nndd/versionCheck/VersionChecker.as
 *      + libs/NativeApplicationUpdater
 */
export class UpdateManager {
  private initialized = false;
  private updateReady = false;
  /** 画面から「再起動してインストール」を選んだか (終了時の自動適用と違い、インストーラーの画面を出す) */
  private installRequested = false;

  initialize(): void {
    if (this.initialized) return;
    this.initialized = true;

    autoUpdater.autoDownload = false;
    // electron-updater の autoInstallOnAppQuit は終了時に install(true, false) を
    // 固定引数で呼ぶため isForceRunAfter が効かず、インストール後にアプリが
    // 自動起動しない。main.ts の終了処理の最後に installOnQuit() を
    // 呼ぶことで代替する。
    autoUpdater.autoInstallOnAppQuit = false;

    autoUpdater.on('checking-for-update', () =>
      this.broadcast({ event: 'checking' })
    );
    autoUpdater.on('update-available', (info) =>
      this.broadcast({ event: 'available', info })
    );
    autoUpdater.on('update-not-available', (info) =>
      this.broadcast({ event: 'not-available', info })
    );
    autoUpdater.on('error', (err) => {
      log.warn('autoUpdater error:', err);
      this.broadcast({ event: 'error', message: toUserFriendlyErrorMessage(err) });
    });
    autoUpdater.on('download-progress', (p) =>
      this.broadcast({ event: 'progress', percent: p.percent })
    );
    autoUpdater.on('update-downloaded', (info) => {
      this.updateReady = true;
      this.broadcast({ event: 'downloaded', info });
    });
  }

  /**
   * ConfigStore の update.channel を都度読み込み autoUpdater に反映する。
   * initialize() は一度きりしか呼ばれないため、チェックの都度呼ぶことで
   * チャンネル設定の変更を次回チェック時から反映させる。
   *
   * channel セッターは一度非nullをセットすると null を再代入できないため
   * (electron-updater 側の仕様)、安定版でも 'latest' (デフォルトチャンネル名)
   * を明示セットする。
   */
  private applyChannelConfig(): void {
    const channel = getConfigStore().get('update').channel;
    if (channel === 'beta') {
      autoUpdater.allowPrerelease = true;
      autoUpdater.channel = 'beta';
    } else {
      autoUpdater.allowPrerelease = false;
      autoUpdater.channel = 'latest';
    }
    // channel を代入すると allowDowngrade が true になり、ベータ版の利用中に古い安定版への「更新」が出てしまう
    autoUpdater.allowDowngrade = false;
  }

  async check(): Promise<unknown> {
    if (!app.isPackaged) return null;
    this.initialize();
    this.applyChannelConfig();
    try {
      return await autoUpdater.checkForUpdates();
    } catch (e) {
      log.warn('checkForUpdates failed:', e);
      throw e;
    }
  }

  async download(): Promise<unknown> {
    this.initialize();
    return autoUpdater.downloadUpdate();
  }

  /**
   * 再起動して更新を適用する。録画の保存や終了時の処理を飛ばさないよう通常の終了手順を通り、
   * その最後に installOnQuit() がインストーラーを起動する
   */
  install(): void {
    if (!this.updateReady) {
      log.warn('install requested, but no update is downloaded');
      this.broadcast({ event: 'error', message: '更新がまだダウンロードされていません' });
      return;
    }
    this.installRequested = true;
    app.quit();
  }

  /** 終了が取りやめになったとき、「再起動してインストール」の指定も取り消す (次の終了時には自動適用される) */
  cancelInstallRequest(): void {
    this.installRequested = false;
  }

  /** 終了処理の最後に呼ぶ。ダウンロード済みの更新があればインストーラーを起動する (アプリの終了は呼び出し側で行う)。起動したら true */
  installOnQuit(): boolean {
    if (!this.updateReady) return false;
    this.updateReady = false;
    autoUpdater.quitAndInstall(!this.installRequested, true);
    return true;
  }

  /**
   * 起動時の自動更新確認。
   *   - 'ask':    更新があればダイアログで確認 → 承諾でダウンロード → 完了後に再度確認して再起動インストール
   *   - 'silent': 更新があれば即ダウンロード → 完了を通知のみ (次回終了時に自動インストール)
   */
  async checkOnStartup(
    getWindow: () => BrowserWindow | null,
    mode: 'ask' | 'silent'
  ): Promise<void> {
    if (!app.isPackaged) return;
    this.initialize();
    this.applyChannelConfig();

    const onAvailable = (info: { version?: string }): void => {
      autoUpdater.off('update-available', onAvailable);
      if (mode === 'silent') {
        void this.silentDownload(info.version);
      } else {
        void this.promptDownload(getWindow, info.version);
      }
    };
    autoUpdater.on('update-available', onAvailable);

    try {
      await autoUpdater.checkForUpdates();
    } catch (e) {
      log.warn('checkForUpdates (startup) failed:', e);
    } finally {
      autoUpdater.off('update-available', onAvailable);
    }
  }

  private async silentDownload(version?: string): Promise<void> {
    autoUpdater.once('update-downloaded', () => {
      this.notify(
        'アップデートの準備完了',
        `新バージョン ${version ?? ''} をダウンロードしました。次回終了時に自動的に適用されます。`
      );
    });
    try {
      await autoUpdater.downloadUpdate();
    } catch (e) {
      log.warn('downloadUpdate (silent) failed:', e);
    }
  }

  private notify(title: string, body: string): void {
    if (!Notification.isSupported()) return;
    new Notification({ title, body, silent: false }).show();
  }

  private async promptDownload(
    getWindow: () => BrowserWindow | null,
    version?: string
  ): Promise<void> {
    const response = await this.confirm(getWindow, {
      type: 'question',
      buttons: ['更新する', '後で'],
      defaultId: 0,
      cancelId: 1,
      title: 'アップデートの確認',
      message: `新しいバージョン ${version ?? ''} が利用可能です。`,
      detail: 'ダウンロードしますか？'
    });
    if (response !== 0) return;

    autoUpdater.once('update-downloaded', () => {
      void this.promptInstall(getWindow);
    });
    try {
      await autoUpdater.downloadUpdate();
    } catch (e) {
      log.warn('downloadUpdate (startup) failed:', e);
    }
  }

  private async promptInstall(getWindow: () => BrowserWindow | null): Promise<void> {
    const response = await this.confirm(getWindow, {
      type: 'question',
      buttons: ['再起動してインストール', '後で'],
      defaultId: 0,
      cancelId: 1,
      title: 'アップデートの準備完了',
      message: 'アップデートのダウンロードが完了しました。'
    });
    if (response === 0) this.install();
  }

  private async confirm(
    getWindow: () => BrowserWindow | null,
    opts: MessageBoxOptions
  ): Promise<number> {
    const win = getWindow();
    const { response } = win
      ? await dialog.showMessageBox(win, opts)
      : await dialog.showMessageBox(opts);
    return response;
  }

  private broadcast(payload: unknown): void {
    for (const wc of webContents.getAllWebContents()) {
      wc.send(IpcChannel.UPDATE_EVENT, payload);
    }
  }
}

let instance: UpdateManager | null = null;

export function getUpdateManager(): UpdateManager {
  if (!instance) instance = new UpdateManager();
  return instance;
}
