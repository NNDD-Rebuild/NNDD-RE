import { IpcChannel } from '@shared/types';
import { isSavedLiveId } from '@shared/utils/liveId';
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

/** DL済みの動画でも、保存したファイルではなくストリーミングで再生する */
export function openVideoStreaming(videoId: string): void {
  openVideo({ videoId, preferStream: true });
}

/** 「ストリーミング再生」を出せる動画か。保存した生放送は対象外、ブラウザ版は保存した動画の再生だけに対応 */
export function canPlayStreaming(videoId: string): boolean {
  const isWeb = (globalThis as { __NNDD_WEB__?: boolean }).__NNDD_WEB__ === true;
  return !!videoId && !isSavedLiveId(videoId) && !isWeb;
}

/** 生放送の番組をプレイヤーで開く。開けなければお知らせを出す */
export function openLive(programId: string): void {
  window.nndd
    .invoke(IpcChannel.LIVE_OPEN_PLAYER, programId)
    .catch((e: unknown) => showFailure('番組を開けませんでした', e));
}
