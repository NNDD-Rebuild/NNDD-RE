import { app } from 'electron';
import { NNDD_RE_CMD_SCHEME } from '@shared/constants/paths';

let requested = false;

/** 通常の終了手順を通ってから、もう一度起動する */
export function requestRelaunch(): void {
  requested = true;
  app.quit();
}

/** 終了が取りやめになったとき */
export function cancelRelaunch(): void {
  requested = false;
}

/** 終了処理の最後に呼ぶ */
export function relaunchOnQuit(): void {
  if (!requested) return;
  requested = false;
  app.relaunch({
    // 起動時に受け取ったコマンド (nndd-re-cmd://) は、もう一度実行しない
    args: process.argv.slice(1).filter((a) => !a.toLowerCase().startsWith(`${NNDD_RE_CMD_SCHEME}:`)),
    // AppImage の中身は終了すると見えなくなるので、AppImage 自身を起動する
    ...(process.env.APPIMAGE ? { execPath: process.env.APPIMAGE } : {})
  });
}
