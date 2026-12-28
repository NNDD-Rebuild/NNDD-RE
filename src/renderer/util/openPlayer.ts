import { IpcChannel } from '@shared/types';
import { toUserFriendlyErrorMessage } from '@shared/utils/errorMessage';
import { useAppStore } from '../store/useAppStore';

/** 失敗した操作と原因を、画面のお知らせに出す */
export function showFailure(label: string, error: unknown): void {
  useAppStore.getState().showToast(`${label}: ${toUserFriendlyErrorMessage(error)}`);
}

/** 動画をプレイヤーで開く。開けなければお知らせを出す */
export function openVideo(params: Record<string, unknown>): void {
  window.nndd
    .invoke(IpcChannel.VIDEO_OPEN_PLAYER, params)
    .catch((e: unknown) => showFailure('動画を開けませんでした', e));
}

/** 生放送の番組をプレイヤーで開く。開けなければお知らせを出す */
export function openLive(programId: string): void {
  window.nndd
    .invoke(IpcChannel.LIVE_OPEN_PLAYER, programId)
    .catch((e: unknown) => showFailure('番組を開けませんでした', e));
}
