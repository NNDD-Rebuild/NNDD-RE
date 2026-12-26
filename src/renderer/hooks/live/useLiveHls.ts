import { useEffect } from 'react';
import type { Dispatch, MutableRefObject, RefObject, SetStateAction } from 'react';
import Hls from 'hls.js';

/** 通信エラーのあと、読み込み直すまでの時間 (ms)。hls.js 自身の再試行が尽きた後に使う */
const NETWORK_RETRY_DELAYS_MS = [1_000, 3_000, 5_000, 10_000, 20_000, 30_000];

/** 映像の読み込みエラー。failed は再試行をやめた状態 */
export interface LiveStreamError {
  message: string;
  failed: boolean;
}

export interface LiveHlsOptions {
  videoRef: RefObject<HTMLVideoElement>;
  /** 生成した Hls を入れる (vpos の算出・ライブ位置へのシークで使う) */
  hlsRef: MutableRefObject<Hls | null>;
  /** HLS の URL。変わるたびに Hls を作り直す */
  streamUri: string;
  isTimeshiftRef: MutableRefObject<boolean>;
  /** 受信中の stream が追っかけ再生か (streamUri と同時に更新されること) */
  chasePlayRef: MutableRefObject<boolean>;
  /** true の間は読み込みだけして再生を始めない (呼び出し側が位置を合わせてから再生する) */
  holdPlaybackRef: MutableRefObject<boolean>;
  /** 映像が読み込めるようになったら null に戻す */
  setStreamError: Dispatch<SetStateAction<LiveStreamError | null>>;
}

/**
 * 生放送の HLS 再生。hls.js が使えない環境では video 要素に直接 URL を渡す。
 * 致命的なメディアエラーは 5 秒に 1 回まで recoverMediaError で復旧を試みる。
 * 致命的な通信エラーは間隔を空けて読み込み直し、続くようなら諦めて理由を表示する。
 */
export function useLiveHls({ videoRef, hlsRef, streamUri, isTimeshiftRef, chasePlayRef, holdPlaybackRef, setStreamError }: LiveHlsOptions): void {
  useEffect(() => {
    const video = videoRef.current;
    if (!video || !streamUri) return;
    if (!Hls.isSupported()) {
      video.src = streamUri;
      void video.play().catch(() => {});
      return;
    }
    const isLive = !isTimeshiftRef.current;
    // 通常のライブ視聴 (chasePlay: false) は LL-HLS (0.5 秒 part)。liveSyncDuration を指定せず、
    // プレイリストの PART-HOLD-BACK (約 1 秒) の位置で再生する = 公式プレイヤーと同じ遅延。遅れたら再生速度で追従する。
    // 追っかけ再生は 6 秒セグメントの通常 HLS なので、既定の 18 秒 (3 セグメント) を 8 秒に詰める
    const liveSync = chasePlayRef.current
      ? { liveSyncDuration: 8, maxLiveSyncPlaybackRate: 1.15 }
      : { maxLiveSyncPlaybackRate: 1.1 };
    const hls = new Hls({
      lowLatencyMode: isLive,
      enableWorker: true,
      ...(isLive ? liveSync : {})
    });
    hlsRef.current = hls;
    let lastMediaRecovery = 0;
    let networkRetries = 0;
    let retryTimer: number | null = null;
    hls.on(Hls.Events.ERROR, (_ev, data) => {
      if (!data.fatal) return;
      if (data.type === Hls.ErrorTypes.MEDIA_ERROR && Date.now() - lastMediaRecovery > 5000) {
        lastMediaRecovery = Date.now();
        hls.recoverMediaError();
        return;
      }
      if (data.type === Hls.ErrorTypes.NETWORK_ERROR && networkRetries < NETWORK_RETRY_DELAYS_MS.length) {
        if (retryTimer !== null) return;
        console.warn('hls network error', data.details, `retry ${networkRetries + 1}`);
        setStreamError({ message: '映像の通信が途切れました。再接続しています…', failed: false });
        retryTimer = window.setTimeout(() => {
          retryTimer = null;
          // startLoad は、最初のプレイリストを読み込めた後でないと効かない
          if (hls.levels.length === 0) hls.loadSource(streamUri);
          else hls.startLoad();
        }, NETWORK_RETRY_DELAYS_MS[networkRetries++]);
        return;
      }
      console.error('hls fatal error', data.type, data.details);
      setStreamError({ message: `映像の読み込みに失敗しました (${data.details})`, failed: true });
    });
    hls.on(Hls.Events.FRAG_BUFFERED, () => {
      if (retryTimer !== null) return;
      networkRetries = 0;
      setStreamError(null);
    });
    hls.on(Hls.Events.MANIFEST_PARSED, () => {
      if (!holdPlaybackRef.current) void video.play().catch(() => {});
    });
    hls.attachMedia(video);
    hls.loadSource(streamUri);
    return () => {
      if (retryTimer !== null) window.clearTimeout(retryTimer);
      setStreamError(null);
      hls.destroy();
      if (hlsRef.current === hls) hlsRef.current = null;
    };
    // videoRef / hlsRef / isTimeshiftRef / chasePlayRef / holdPlaybackRef は ref、setStreamError は state の setter で不変。分割前と同じく streamUri だけで作り直す
  }, [streamUri]);
}
