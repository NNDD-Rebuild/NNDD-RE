import fs from 'node:fs';
import path from 'node:path';
import { ipcMain, BrowserWindow, nativeTheme } from 'electron';
import { IpcChannel } from '@shared/types';
import {
  getConfigStore,
  DEFAULT_CONFIG,
  type ConfigKey,
  type ConfigTopLevelKey
} from '../../config/ConfigStore';
import { isValidConfigValue } from '../../config/configValue';
import { autoConfigureAllowedRoots } from '../../player/LocalVideoProtocol';
import { getSystemFolderStatus, prepareVideoDirChange, setSystemFolderEnabled } from '../../db/DbLocation';
import { PlayerManager } from '../../player/PlayerManager';
import { getDiscordRpcManager } from '../../discord/DiscordRpcManager';
import { createLogger, setLogLevel, setLogRotation } from '../../util/Logger';
import type { IpcHandlerContext } from './context';

const log = createLogger('IPC');

/**
 * renderer から渡されたキーが設定として存在するか。
 * 既定値 (DEFAULT_CONFIG) をドット区切りでたどれるキーだけを許可する。
 * 配列の要素やプリミティブ値の内側 ('libraryRoot.length' など)、__proto__ などは通さない。
 * NnddConfig で省略可能 (?:) かつ既定値に無いキーも通らない (renderer からは使っていない)。
 */
function isIpcConfigKey(key: unknown): key is ConfigKey {
  if (typeof key !== 'string' || key === '') return false;
  let node: unknown = DEFAULT_CONFIG;
  for (const seg of key.split('.')) {
    if (node === null || typeof node !== 'object' || Array.isArray(node)) return false;
    if (!Object.prototype.hasOwnProperty.call(node, seg)) return false;
    node = (node as Record<string, unknown>)[seg];
  }
  return true;
}

function isTopLevelKey(key: ConfigKey): key is ConfigTopLevelKey {
  return !key.includes('.');
}

function broadcast(channel: string, ...args: unknown[]): void {
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed()) win.webContents.send(channel, ...args);
  }
}

/** テーマを、開いているプレイヤーやコメントウィンドウも含めて、すぐ反映する */
function applyTheme(win: BrowserWindow | null | undefined): void {
  const theme = getConfigStore().get('ui').theme === 'light' ? 'light' : 'dark';
  win?.setBackgroundColor(theme === 'light' ? '#f0f0f0' : '#1e1e1e');
  nativeTheme.themeSource = theme;
  broadcast(IpcChannel.THEME_CHANGED, theme);
}

/** バックアップの復元で設定がまとめて変わったあとに、動いている機能と開いている画面へ反映する */
export function applyRestoredConfig(ctx: IpcHandlerContext, keys: readonly string[]): void {
  for (const key of keys) broadcast(IpcChannel.CONFIG_CHANGED, key);
  applyTheme(ctx.mainWindowGetter?.());
  broadcast(IpcChannel.NG_COMMENT_CHANGED); // 「許可IDのみ表示」
  PlayerManager.get().applyAlwaysOnTop();
  ctx.liveFollowNotifier.apply();
  ctx.mylistRenewScheduler.apply();
  void getDiscordRpcManager().onConfigChanged();
}

/** 設定 (CONFIG_*)。CONFIG_SET は一部キーの変更を各機能へ即時反映する */
export function registerConfigHandlers(ctx: IpcHandlerContext): void {
  const { library, liveFollowNotifier, mylistRenewScheduler } = ctx;

  ipcMain.handle(IpcChannel.CONFIG_GET_ALL, () => {
    return getConfigStore().store;
  });

  ipcMain.handle(IpcChannel.CONFIG_GET, (_e, key: unknown) => {
    if (!isIpcConfigKey(key)) {
      log.warn('CONFIG_GET: unknown config key, ignored:', key);
      return undefined;
    }
    const store = getConfigStore();
    return isTopLevelKey(key) ? store.get(key) : store.get(key);
  });

  ipcMain.handle(IpcChannel.CONFIG_SET, (e, key: unknown, value: unknown) => {
    if (!isIpcConfigKey(key)) {
      log.warn('CONFIG_SET: unknown config key, ignored:', key);
      return false;
    }
    // 匿名統計の同意・ID は TELEMETRY_* 経由でのみ変更する (送信の開始/停止と対で更新するため)
    if (key === 'telemetry' || key.startsWith('telemetry.')) {
      log.warn('CONFIG_SET: telemetry.* は TELEMETRY_SET_CONSENT で変更してください:', key);
      return false;
    }
    // DB の場所は SYSTEM_FOLDER_SET で変える (置いてよい場所かを確かめるため)
    if (key === 'systemFolder' || key.startsWith('systemFolder.')) {
      log.warn('CONFIG_SET: systemFolder は SYSTEM_FOLDER_SET で変更してください:', key);
      return false;
    }
    if (!isValidConfigValue(key, value)) {
      log.warn('CONFIG_SET: 値の型が違うため保存しません:', key, typeof value);
      throw new Error(`設定の値が正しくありません: ${key}`);
    }
    // 保存先は、フォルダを使えることを確かめてから保存する (使えない場所を保存すると、次回以降の起動に影響する)
    const newVideoDir =
      key === 'libraryRoot' ? (typeof value === 'string' && value ? value : library.defaultVideoDir) : null;
    if (newVideoDir) {
      try {
        fs.mkdirSync(newVideoDir, { recursive: true });
      } catch (err) {
        log.warn(`CONFIG_SET: libraryRoot is not available: ${newVideoDir}:`, err);
        throw new Error(`保存先のフォルダを使えません: ${newVideoDir}`);
      }
    }
    getConfigStore().set(key, value);
    broadcast(IpcChannel.CONFIG_CHANGED, key);
    if (key === 'ui.theme') applyTheme(BrowserWindow.fromWebContents(e.sender));
    if (key === 'player.permitOnly') {
      // 「許可IDのみ表示」: 開いている全ウィンドウのコメント表示へ即時反映する
      broadcast(IpcChannel.NG_COMMENT_CHANGED);
    }
    if (key === 'player.alwaysOnTop') {
      PlayerManager.get().applyAlwaysOnTop();
    }
    if (key === 'logLevel') {
      setLogLevel(value as 'standard' | 'verbose');
    }
    if (key === 'logRotation' || key.startsWith('logRotation.')) {
      setLogRotation(getConfigStore().get('logRotation'));
    }
    if (key === 'live.followNotify' || key === 'live.followNotifyIntervalMin') {
      liveFollowNotifier.apply();
    }
    if (key.startsWith('mylistRenew.')) {
      mylistRenewScheduler.apply();
    }
    if (key.startsWith('discordRpc.')) {
      void getDiscordRpcManager().onConfigChanged();
    }
    if (newVideoDir) {
      library.videoDir = newVideoDir;
      const cacheRoot = getConfigStore().get('cacheRoot');
      const extraPaths = [library.libraryDir, library.rootDir, newVideoDir];
      if (cacheRoot) extraPaths.push(path.join(String(cacheRoot), 'cache', 'movie'));
      autoConfigureAllowedRoots(extraPaths);
    }
    return true;
  });

  ipcMain.handle(IpcChannel.SYSTEM_FOLDER_STATUS, () => getSystemFolderStatus());
  ipcMain.handle(IpcChannel.SYSTEM_FOLDER_SET, async (e, enabled: unknown) => {
    const changed = await setSystemFolderEnabled(BrowserWindow.fromWebContents(e.sender), enabled === true);
    if (changed) broadcast(IpcChannel.CONFIG_CHANGED, 'systemFolder');
    return changed;
  });
  ipcMain.handle(IpcChannel.SYSTEM_FOLDER_PREPARE, (e, libraryRoot: unknown) =>
    prepareVideoDirChange(BrowserWindow.fromWebContents(e.sender), typeof libraryRoot === 'string' ? libraryRoot : '')
  );
}
