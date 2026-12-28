import { useCallback, useEffect, useRef, useState } from 'react';
import { IpcChannel, DownloadStatusType, type DownloadQueueItem } from '@shared/types';

/**
 * 一覧系 View の DL 済み照合 (LIBRARY_CHECK_BATCH)。
 * checkDownloaded を呼ぶたびに世代を進め、後から呼ばれた照合がある場合は
 * 古い照合の結果で downloadedIds を上書きしない (一覧切替時に前の一覧の結果が混ざるのを防ぐ)。
 * 一覧を出している間にダウンロードが終わった動画は、その動画だけ照合し直して加える。
 * 戻り値は照合結果 (失敗時は null)。世代が古くても結果自体は返す。
 */
export function useLibraryCheck(): {
  downloadedIds: Set<string>;
  checkDownloaded: (videoIds: string[]) => Promise<Set<string> | null>;
} {
  const [downloadedIds, setDownloadedIds] = useState<Set<string>>(new Set());
  const genRef = useRef(0);
  /** 最後に照合した一覧の動画 */
  const listedRef = useRef<Set<string>>(new Set());

  /** 今の一覧の照合を始めてからダウンロードが終わった動画 (照合の結果に入っていないことがある) */
  const finishedRef = useRef<Set<string>>(new Set());

  const checkDownloaded = useCallback(async (videoIds: string[]): Promise<Set<string> | null> => {
    const gen = ++genRef.current;
    listedRef.current = new Set(videoIds);
    const finished = new Set<string>();
    finishedRef.current = finished;
    try {
      const dl = new Set(
        await window.nndd.invoke<string[]>(window.nndd.channels.LIBRARY_CHECK_BATCH, videoIds)
      );
      for (const id of finished) dl.add(id);
      if (gen === genRef.current) setDownloadedIds(dl);
      return dl;
    } catch {
      return null;
    }
  }, []);

  useEffect(
    () =>
      window.nndd.on(IpcChannel.DOWNLOAD_PROGRESS_EVENT, (item: DownloadQueueItem | DownloadQueueItem[]) => {
        if (Array.isArray(item) || item.status !== DownloadStatusType.SUCCESS) return;
        const { videoId } = item;
        if (!listedRef.current.has(videoId)) return;
        window.nndd
          .invoke<string[]>(IpcChannel.LIBRARY_CHECK_BATCH, [videoId])
          .then((ids) => {
            if (ids.length === 0) return;
            if (listedRef.current.has(videoId)) finishedRef.current.add(videoId);
            setDownloadedIds((prev) => (prev.has(videoId) ? prev : new Set(prev).add(videoId)));
          })
          .catch(() => {});
      }),
    []
  );

  return { downloadedIds, checkDownloaded };
}
