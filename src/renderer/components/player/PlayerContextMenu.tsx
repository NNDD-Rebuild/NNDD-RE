import { useEffect } from 'react';
import { createPortal } from 'react-dom';
import { IpcChannel } from '@shared/types';
import { watchUrl } from '@shared/utils/nicoUrl';
import { overlayRoot } from '../../util/overlayRoot';
import { enqueueDownload } from '../../util/enqueueDownload';
import { showFailure } from '../../util/openPlayer';
import { useAppStore } from '../../store/useAppStore';
import { AddToMylistMenuItem } from '../common/AddToMylistMenuItem';
import { AddToPlaylistMenuItem } from '../common/AddToPlaylistMenuItem';
import { ContextMenuPopup, MenuItem, type VideoCardData } from '../common/VideoCard';

interface Props {
  x: number;
  y: number;
  /** 再生中の動画。ニコニコの動画でなければ null (動画に対する操作は選べない) */
  data: VideoCardData | null;
  /** 読み込み直す対象があるか */
  canReload: boolean;
  /** ブラウザ版: アプリの機能 (DL・マイリストなど) は使えないので出さない */
  isWebPlayer: boolean;
  onOpenVideo: () => void;
  onReload: () => void;
  onClose: () => void;
}

/**
 * 映像の、コメントの無い場所を右クリックしたときのメニュー。
 * 元: VideoPlayer.mxml の動画の右クリックメニュー
 */
export function PlayerContextMenu({
  x, y, data, canReload, isWebPlayer, onOpenVideo, onReload, onClose
}: Props): JSX.Element {
  const showToast = useAppStore((s) => s.showToast);
  const setLoggedIn = useAppStore((s) => s.setLoggedIn);

  // プレイヤーのウィンドウではログイン状態を持っていないので、開くたびに確かめる (マイリストの項目を出すかに使う)
  useEffect(() => {
    if (isWebPlayer) return;
    window.nndd
      .invoke<boolean>(IpcChannel.AUTH_STATUS)
      .then((ok) => setLoggedIn(!!ok))
      .catch(() => {});
  }, [isWebPlayer, setLoggedIn]);

  const run = (action: () => void): void => {
    onClose();
    action();
  };

  const download = async (videoId: string): Promise<void> => {
    const downloaded = await window.nndd
      .invoke<string[]>(IpcChannel.LIBRARY_CHECK_BATCH, [videoId])
      .catch(() => [] as string[]);
    showToast(await enqueueDownload(videoId, downloaded.includes(videoId)));
  };

  const copy = async (text: string): Promise<void> => {
    try {
      await navigator.clipboard.writeText(text);
      showToast('コピーしました');
    } catch (e) {
      showFailure('コピーできませんでした', e);
    }
  };

  const openPage = (videoId: string): void => {
    if (isWebPlayer) {
      window.open(watchUrl(videoId), '_blank', 'noopener');
      return;
    }
    window.nndd
      .invoke(IpcChannel.SYS_OPEN_PATH, watchUrl(videoId))
      .catch((e: unknown) => showFailure('ニコニコの動画ページを開けませんでした', e));
  };

  return (
    <>
      {/* メニューを閉じるためのクリックで、映像の再生・一時停止が切り替わらないようにする */}
      {createPortal(
        <div
          className="fixed inset-0 z-[9998]"
          onClick={onClose}
          onContextMenu={(e) => { e.preventDefault(); onClose(); }}
        />,
        overlayRoot()
      )}
      <ContextMenuPopup x={x} y={y} onClose={onClose}>
        {!isWebPlayer && <MenuItem onClick={() => run(onOpenVideo)}>📂 動画を開く…</MenuItem>}
        <MenuItem disabled={!canReload} onClick={() => run(onReload)}>🔄 再読み込み</MenuItem>
        {data && (
          <>
            <div className="border-t border-nndd-border my-1" />
            {!isWebPlayer && (
              <>
                <MenuItem onClick={() => run(() => void download(data.videoId))}>⬇ DLリストに追加</MenuItem>
                <AddToMylistMenuItem data={data} onDone={onClose} />
                <AddToPlaylistMenuItem data={data} />
                <div className="border-t border-nndd-border my-1" />
              </>
            )}
            <MenuItem onClick={() => run(() => void copy(watchUrl(data.videoId)))}>📋 動画URLをコピー</MenuItem>
            <MenuItem onClick={() => run(() => void copy(`${data.title} - ${watchUrl(data.videoId)}`))}>
              📋 タイトルとURLをコピー
            </MenuItem>
            <MenuItem onClick={() => run(() => openPage(data.videoId))}>🌐 ニコニコで開く</MenuItem>
          </>
        )}
      </ContextMenuPopup>
    </>
  );
}
