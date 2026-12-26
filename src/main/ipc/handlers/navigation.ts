import { ipcMain } from 'electron';
import { IpcChannel } from '@shared/types';
import { revealAndSend } from '../../util/windowBounds';
import type { IpcHandlerContext } from './context';

/**
 * プレイヤー窓 → メインウィンドウへのナビゲーション (NAV_*)。
 * navigateMylist は nndd-re-cmd:// 等 IPC 以外の経路からも呼ぶため返す。
 */
export function registerNavigationHandlers(ctx: IpcHandlerContext): {
  navigateMylist: (mylistId: string) => void;
} {
  /** メインウィンドウを前面に出し (閉じられていたら作り直し)、画面の切り替えを伝える */
  const navigate = (channel: string, payload: unknown): void => {
    const win = ctx.ensureMainWindow();
    if (win && !win.isDestroyed()) revealAndSend(win, channel, payload);
  };

  const navigateMylist = (mylistId: string): void => navigate(IpcChannel.NAV_MYLIST, mylistId);

  ipcMain.handle(IpcChannel.NAV_MYLIST, (_e, mylistId: string) => navigateMylist(mylistId));
  ipcMain.handle(IpcChannel.NAV_SERIES, (_e, seriesId: string) => navigate(IpcChannel.NAV_SERIES, seriesId));
  ipcMain.handle(IpcChannel.NAV_SEARCH_TAG, (_e, tag: string) => navigate(IpcChannel.NAV_SEARCH_TAG, tag));
  // 生放送プレイヤー → メインウィンドウの生放送タブで番組検索
  ipcMain.handle(IpcChannel.NAV_LIVE_SEARCH, (_e, keyword: string) =>
    navigate(IpcChannel.NAV_LIVE_SEARCH, String(keyword ?? ''))
  );
  ipcMain.handle(
    IpcChannel.NAV_FOLLOW_USER,
    (_e, payload: { userId: string; nickname: string; iconUrl: string }) =>
      navigate(IpcChannel.NAV_FOLLOW_USER, payload)
  );

  return { navigateMylist };
}
