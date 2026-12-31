import React, { forwardRef, useEffect, useImperativeHandle, useRef, useState } from 'react';
import Hls from 'hls.js';
import mpegts from 'mpegts.js';
import type { NNDDREComment } from '@shared/types';
import { IpcChannel } from '@shared/types';
import { CommentOverlay, type CommentOverlayHandle } from './CommentOverlay';
import type { CommentRenderConfig } from './CommentRenderer';
import { showFailure } from '@renderer/util/openPlayer';

/** video 要素のエラー (MediaError.code) をユーザー向けの文にする */
function mediaErrorMessage(code: number): string {
  switch (code) {
    case MediaError.MEDIA_ERR_NETWORK:
      return '動画データを受信できませんでした。通信の状態を確認して、開き直してください';
    case MediaError.MEDIA_ERR_DECODE:
      return '動画データを再生できませんでした。データが壊れているか、非対応の形式の可能性があります';
    case MediaError.MEDIA_ERR_SRC_NOT_SUPPORTED:
      return '動画を開けませんでした。ファイルが見つからないか、壊れているか、非対応の形式です';
    default:
      return `動画を再生できませんでした。開き直してください (エラー ${code})`;
  }
}

/** hls.js のエラーをユーザー向けの文にする。details は問い合わせの手がかりとして残す */
function hlsErrorMessage(type: string, details: string): string {
  const reason =
    type === Hls.ErrorTypes.NETWORK_ERROR ? '動画データを受信できませんでした' : '動画データを再生できませんでした';
  return `${reason} (${details})`;
}

interface Props {
  src: string;
  /** 増えると、src が同じでも読み込み直す */
  srcSeq?: number;
  isHls?: boolean;
  comments: NNDDREComment[];
  commentConfig?: Partial<CommentRenderConfig>;
  loading?: boolean;
  videoRefCallback?: (el: HTMLVideoElement | null) => void;
  /** src切替後に復元すべき再生位置 (キャッシュ完了によるURL切替、および画質変更時のシーク位置維持に使用) */
  pendingSeekRef?: React.MutableRefObject<number>;
  /** 再生回数カウント用の動画ID (10秒再生で+1) */
  videoId?: string;
  className?: string;
  /** 再生エラー時コールバック (code: MediaError.code) */
  onVideoError?: (code: number, message: string) => void;
  /** HLS の再生を続けられなくなったときのコールバック。URL を取り直して src を差し替える想定 */
  onStreamError?: (message: string) => void;
  /** 動画終了時コールバック */
  onEnded?: () => void;
  /** 音声のみ再生モード (映像非表示) */
  audioOnly?: boolean;
  /** コメント合成 Picture-in-Picture のON/OFF通知 */
  onPipChange?: (inPip: boolean) => void;
  /** video要素クリック時のカスタム処理。指定時はデフォルトの再生/一時停止トグルの代わりに呼ばれる
   * (スマホブラウザ版: 1回目のタップで操作バー表示、2回目のタップで再生/一時停止) */
  onVideoClick?: () => void;
  /** 流れているコメントの上で右クリックされたとき (座標は clientX/Y) */
  onCommentContextMenu?: (comment: NNDDREComment, x: number, y: number) => void;
  /** 流れているコメントの上でクリックされたとき。再生/一時停止の切り替えも、いつもどおり行う */
  onCommentClick?: (comment: NNDDREComment) => void;
  /** 同じ動画のまま src を差し替えるとき (画質の変更など) に引き継ぐ再生の状態。別の動画なら null */
  keepPlaybackRef?: React.MutableRefObject<PlaybackState | null>;
  /** 自分のユーザーID。自分の (非184の) コメントを黄色い枠で囲む */
  myUserId?: string;
}

/** 読み込み直しの前後で引き継ぐ再生の状態 */
export interface PlaybackState {
  rate: number;
  paused: boolean;
}

export interface VideoPlayerHandle {
  /** 映像+コメントを合成した Picture-in-Picture を開始/終了する */
  togglePip: () => Promise<void>;
}

/** 復号エラーで作り直した直後 (この時間内) にまた起きたら、作り直しでは直らないとみなす */
const MEDIA_RECOVERY_INTERVAL_MS = 5_000;

/** PiP 用に合成する映像の最大幅 (px)。大きいほど綺麗だが合成コストが上がる */
const PIP_MAX_WIDTH = 1280;

/**
 * 動画プレイヤー本体。
 * 元: VideoPlayer.mxml の canvas_video + SWFLoader の責務を担う。
 *
 *  - HLS (master.m3u8) は hls.js でストリーミング
 *  - mp4/flv のローカル/HTTPは <video> 直接
 *  - 上に CommentOverlay を被せる
 */
export const VideoPlayer = forwardRef<VideoPlayerHandle, Props>(function VideoPlayer({
  src,
  srcSeq,
  isHls,
  comments,
  commentConfig,
  myUserId,
  loading,
  videoRefCallback,
  pendingSeekRef,
  keepPlaybackRef,
  videoId,
  className,
  onVideoError,
  onStreamError,
  onEnded,
  audioOnly,
  onPipChange,
  onVideoClick,
  onCommentContextMenu,
  onCommentClick
}: Props, ref) {
  const overlayRef = useRef<CommentOverlayHandle>(null);
  const videoRef = useRef<HTMLVideoElement>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  const hlsRef = useRef<Hls | null>(null);
  /** 読み込み直しの後に再生速度を戻すリスナー */
  const keepListenersRef = useRef<AbortController | null>(null);
  const mpegtsRef = useRef<mpegts.Player | null>(null);
  const [error, setError] = useState<string | null>(null);
  // 再生回数カウント済みフラグ (src が変わるたびにリセット)
  const playCountedRef = useRef(false);
  const onEndedRef = useRef(onEnded);
  onEndedRef.current = onEnded;
  const onStreamErrorRef = useRef(onStreamError);
  onStreamErrorRef.current = onStreamError;
  const onPipChangeRef = useRef(onPipChange);
  onPipChangeRef.current = onPipChange;
  // PiP 中は本画面を「PiP 中」表示にして二重表示を避ける
  const [inPip, setInPip] = useState(false);

  // コメント合成 Picture-in-Picture:
  // Electron は Document PiP を扱えない (ウィンドウが即破棄される) ため、
  // 映像とコメント canvas を1枚の canvas へ毎フレーム合成し、captureStream した
  // 非表示 <video> を Chromium 標準の PiP に載せる。音声は元の video がそのまま鳴らす。
  const pipCleanupRef = useRef<(() => void) | null>(null);
  const pipStartingRef = useRef(false);

  useImperativeHandle(
    ref,
    () => ({
      togglePip: async () => {
        // 準備中にもう一度押されても、始めかけの PiP を途中で片付けない
        if (pipStartingRef.current) return;
        if (pipCleanupRef.current) {
          // 終了は proxy の leavepictureinpicture で後始末される
          if (document.pictureInPictureElement) await document.exitPictureInPicture();
          else pipCleanupRef.current();
          return;
        }
        const video = videoRef.current;
        const container = containerRef.current;
        if (!video || !container) return;

        const canvas = document.createElement('canvas');
        const ctx = canvas.getContext('2d');
        if (!ctx) return;
        const fitSize = (): void => {
          const vw = video.videoWidth || 1280;
          const vh = video.videoHeight || 720;
          const scale = Math.min(1, PIP_MAX_WIDTH / vw);
          const w = Math.round(vw * scale);
          const h = Math.round(vh * scale);
          if (canvas.width !== w || canvas.height !== h) {
            canvas.width = w;
            canvas.height = h;
          }
        };
        fitSize();

        let stopped = false;
        let rafId: number | null = null;
        const draw = (): void => {
          if (stopped) return;
          fitSize();
          ctx.fillStyle = '#000';
          ctx.fillRect(0, 0, canvas.width, canvas.height);
          if (!audioOnly && video.readyState >= 2) {
            ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
          }
          // コメント canvas は映像の描画矩形に合わせて配置されているため、全面に重ねればよい
          container.querySelectorAll('canvas').forEach((c) => {
            if (c.style.visibility === 'hidden' || c.width === 0 || c.height === 0) return;
            ctx.globalAlpha = parseFloat(c.style.opacity || '1') || 1;
            try {
              ctx.drawImage(c, 0, 0, canvas.width, canvas.height);
            } catch {
              /* コンテキストロスト中などは次フレームで再試行 */
            }
            ctx.globalAlpha = 1;
          });
          // コメントの WebGL canvas は描画と同じフレーム内でないと読めないことがあるため rAF で回す
          rafId = requestAnimationFrame(draw);
        };

        const proxy = document.createElement('video');
        proxy.muted = true;
        proxy.playsInline = true;
        // PiP に載せるだけで画面には出さない
        proxy.style.cssText =
          'position:fixed;left:0;top:0;width:2px;height:2px;opacity:0;pointer-events:none;';

        const session = 'mediaSession' in navigator ? navigator.mediaSession : null;
        const syncState = (): void => {
          if (session) session.playbackState = video.paused ? 'paused' : 'playing';
        };
        const cleanup = (): void => {
          if (stopped) return;
          stopped = true;
          if (rafId !== null) cancelAnimationFrame(rafId);
          video.removeEventListener('play', syncState);
          video.removeEventListener('pause', syncState);
          if (session) {
            session.setActionHandler('play', null);
            session.setActionHandler('pause', null);
            session.playbackState = 'none';
          }
          proxy.srcObject = null;
          proxy.remove();
          pipCleanupRef.current = null;
          void window.nndd.invoke(window.nndd.channels.PLAYER_WINDOW_KEEP_ACTIVE, false).catch(() => {});
          setInPip(false);
          onPipChangeRef.current?.(false);
        };
        pipCleanupRef.current = cleanup;
        pipStartingRef.current = true;

        try {
          // メイン窓を最小化しても合成・コメント描画が止まらないようにする
          await window.nndd.invoke(window.nndd.channels.PLAYER_WINDOW_KEEP_ACTIVE, true);
          draw();
          proxy.srcObject = canvas.captureStream(30);
          document.body.appendChild(proxy);
          await proxy.play();
          proxy.addEventListener('leavepictureinpicture', cleanup, { once: true });
          await proxy.requestPictureInPicture();
        } catch (e) {
          const err = e as { name?: string; message?: string };
          console.warn(`Picture-in-Picture failed: ${err.name}: ${err.message}`);
          cleanup();
          throw e;
        } finally {
          pipStartingRef.current = false;
        }
        // 準備の間にプレイヤーが片付けられた
        if (stopped) {
          if (document.pictureInPictureElement) await document.exitPictureInPicture().catch(() => {});
          return;
        }

        // PiP 窓の再生/一時停止ボタンを元の video に繋ぐ
        if (session) {
          session.setActionHandler('play', () => { void video.play(); });
          session.setActionHandler('pause', () => { video.pause(); });
          video.addEventListener('play', syncState);
          video.addEventListener('pause', syncState);
          syncState();
        }
        setInPip(true);
        onPipChangeRef.current?.(true);
      }
    }),
    [audioOnly]
  );

  // アンマウント時に PiP を閉じる
  useEffect(() => {
    return () => {
      pipCleanupRef.current?.();
      if (document.pictureInPictureElement) void document.exitPictureInPicture().catch(() => {});
    };
  }, []);

  useEffect(() => {
    if (videoRefCallback) videoRefCallback(videoRef.current);
    return () => videoRefCallback?.(null);
  }, [videoRefCallback]);

  // src変更時にカウントフラグリセット
  useEffect(() => {
    playCountedRef.current = false;
  }, [src]);

  // 10秒以上再生したら playCount +1
  useEffect(() => {
    const video = videoRef.current;
    if (!video || !videoId) return;
    let timer: ReturnType<typeof setTimeout> | null = null;

    const onPlay = (): void => {
      if (playCountedRef.current) return;
      timer = setTimeout(() => {
        if (!playCountedRef.current && !video.paused) {
          playCountedRef.current = true;
          window.nndd.invoke(IpcChannel.VIDEO_INCREMENT_PLAY_COUNT, videoId);
        }
      }, 10000);
    };
    const onPause = (): void => {
      if (timer) { clearTimeout(timer); timer = null; }
    };
    const onEndedInternal = (): void => {
      if (timer) { clearTimeout(timer); timer = null; }
      onEndedRef.current?.();
    };

    video.addEventListener('play', onPlay);
    video.addEventListener('pause', onPause);
    video.addEventListener('ended', onEndedInternal);
    return () => {
      if (timer) clearTimeout(timer);
      video.removeEventListener('play', onPlay);
      video.removeEventListener('pause', onPause);
      video.removeEventListener('ended', onEndedInternal);
    };
  }, [videoId, src]);

  useEffect(() => {
    const video = videoRef.current;
    if (!video || !src) return;
    setError(null);

    if (mpegtsRef.current) {
      mpegtsRef.current.destroy();
      mpegtsRef.current = null;
    }

    keepListenersRef.current?.abort();
    const keepListeners = new AbortController();
    keepListenersRef.current = keepListeners;
    /**
     * 読み込み直しても、再生速度と一時停止を保つ。null なら新しい動画として再生を始める。
     * 速度は操作バーが loadedmetadata で既定値に戻すので、その後に設定する (操作バーのほうが先に登録されている)
     */
    const keepPlayback = (state: PlaybackState | null): void => {
      video.autoplay = !state?.paused;
      if (!state) return;
      video.addEventListener('loadedmetadata', () => { video.playbackRate = state.rate; }, {
        once: true,
        signal: keepListeners.signal
      });
    };
    keepPlayback(keepPlaybackRef?.current ?? null);

    const isHlsResolved = isHls ?? /\.m3u8(\?|$)/i.test(src);

    if (isHlsResolved) {
      // pendingSeekRef はここではリセットしない (initStreaming/initLocal/handleQualityChange が
      // 次回のsrc切替時に必ず明示的に上書きするため不要。React.StrictMode の二重effect実行で
      // 1回目がここでリセットしてしまうと、2回目 (実際に残る方) でシークされなくなる)
      const resumeAt = pendingSeekRef?.current ?? 0;

      // hls.js でストリーミング (Chromium/Electronはこちらが常に対応。
      // canPlayType('application/vnd.apple.mpegurl')はEnvironmentによって
      // 誤ってtrueを返すことがあるため、native HLSより優先する)
      if (Hls.isSupported()) {
        // StrictMode の二重effect実行時、1回目のhlsインスタンスのMANIFEST_PARSEDが
        // cleanup(destroy)より後に発火すると、2回目(実際に残る方)のresumeAtを
        // 誤って0にリセットしてしまう→cancelledガードでdestroy後の副作用を防ぐ
        let cancelled = false;
        // ニコニコDomand配信は先頭セグメント(0秒付近)がopen-GOP構造 (IDRキーフレーム無し)
        // のことがあり、SourceBufferがまっさらな状態 (=hls生成直後) での取得は問題ないが、
        // 他の位置を再生した後のSourceBufferに既存データが乗った状態で同じセグメントを
        // 再取得すると、hls.jsがバッファ増加を検知できず (BUFFER_APPEND_NO_PROGRESS)
        // 再生が止まったままになる (hls.js issue #7774 の亜種)。
        // 0秒付近へのシークを検知したらhlsインスタンスを作り直し、まっさらな
        // SourceBufferで先頭セグメントを再取得させることで回避する。
        let hls: Hls;
        let manifestReady = false;
        let rebuilding = false;
        // 復号エラーからの作り直し中か / 最後に作り直した時刻
        let recovering = false;
        let recoveredAt = 0;
        let lost = false;

        const buildHls = (startAt: number): Hls => {
          const h = new Hls({
            enableWorker: true,
            lowLatencyMode: false,
            maxBufferLength: 60,
            interstitialsController: null as unknown as undefined,
            ...(startAt > 0 ? { startPosition: startAt } : {})
          });
          hlsRef.current = h;
          h.attachMedia(video);
          h.loadSource(src);
          h.on(Hls.Events.MANIFEST_PARSED, () => {
            if (cancelled || h !== hls) return;
            manifestReady = true;
            if (video.autoplay) video.play().catch(() => {});
          });
          h.on(Hls.Events.ERROR, (_e, data) => {
            if (cancelled || h !== hls || !data.fatal) return;
            onFatal(data.type === Hls.ErrorTypes.MEDIA_ERROR, hlsErrorMessage(data.type, data.details));
          });
          return h;
        };

        /** 同じ URL で作り直す。読み込めずに呼び出し元が URL を取り直すときも、この位置と状態から続ける */
        const rebuildHls = (at: number): void => {
          const state = { rate: video.playbackRate, paused: video.paused };
          if (pendingSeekRef) pendingSeekRef.current = at;
          if (keepPlaybackRef) keepPlaybackRef.current = state;
          manifestReady = false;
          keepPlayback(state);
          hls.destroy();
          hls = buildHls(at);
        };

        /**
         * 復号などのエラーは、同じ URL で作り直して同じ位置から再開する (続けて起きたら諦める)。
         * 通信エラーは hls.js が再試行を使い切った後なので、URL の取り直しを呼び出し元に任せる
         */
        const onFatal = (isMediaError: boolean, message: string): void => {
          if (recovering || lost) return;
          console.warn('[VideoPlayer]', message);
          if (isMediaError && Date.now() - recoveredAt > MEDIA_RECOVERY_INTERVAL_MS) {
            recovering = true;
            recoveredAt = Date.now();
            const at = video.currentTime;
            // hls.js のイベント処理の途中で破棄しないよう、抜けてから作り直す
            setTimeout(() => {
              if (cancelled) return;
              rebuildHls(at);
              recovering = false;
            }, 0);
            return;
          }
          lost = true;
          if (onStreamErrorRef.current) onStreamErrorRef.current(message);
          else setError(message);
        };

        hls = buildHls(resumeAt);

        const onMediaElementError = (): void => {
          if (cancelled || video.error?.code !== MediaError.MEDIA_ERR_DECODE) return;
          onFatal(true, mediaErrorMessage(video.error.code));
        };
        video.addEventListener('error', onMediaElementError);

        const onSeekingRebuild = (): void => {
          if (!manifestReady || rebuilding || cancelled) return;
          if (video.currentTime >= 1) return;
          rebuilding = true;
          rebuildHls(0);
          rebuilding = false;
        };
        video.addEventListener('seeking', onSeekingRebuild);

        return () => {
          cancelled = true;
          video.removeEventListener('seeking', onSeekingRebuild);
          video.removeEventListener('error', onMediaElementError);
          hls.destroy();
          hlsRef.current = null;
        };
      }
      // Safari 等 hls.js 非対応ブラウザは native HLS にフォールバック
      if (video.canPlayType('application/vnd.apple.mpegurl')) {
        const listeners = new AbortController();
        video.src = src;
        if (resumeAt > 0) {
          video.addEventListener('loadedmetadata', () => {
            video.currentTime = resumeAt;
          }, { once: true, signal: listeners.signal });
        }
        video.addEventListener('error', () => {
          const code = video.error?.code ?? 0;
          const msg = video.error?.message ?? 'unknown error';
          setError(mediaErrorMessage(code));
          onVideoError?.(code, msg);
        }, { once: true, signal: listeners.signal });
        if (video.autoplay) video.play().catch(() => {});
        return () => listeners.abort();
      }
      setError('このブラウザは動画の配信形式 (HLS) に対応していません。別のブラウザで開いてください');
    } else if (/\.flv(\?|$)/i.test(src) && mpegts.isSupported()) {
      const player = mpegts.createPlayer({ type: 'flv', url: src });
      mpegtsRef.current = player;
      const seekTo = pendingSeekRef?.current ?? 0;
      const listeners = new AbortController();
      if (seekTo > 0) {
        video.addEventListener('loadedmetadata', () => {
          video.currentTime = seekTo;
        }, { once: true, signal: listeners.signal });
      }
      player.attachMediaElement(video);
      player.load();
      if (video.autoplay) Promise.resolve(player.play()).catch(() => {});
      // mpegts.js の ERROR は非対応コーデックのフレーム毎など短時間に連発しうる。
      // player.on() に once 相当がないため手動ガードし、onVideoError の連続発火
      // (→ handleVideoError の再取得ループ) を防ぐ。
      let errorReported = false;
      player.on(mpegts.Events.ERROR, (type: string, _detail: object) => {
        if (errorReported) return;
        errorReported = true;
        const msg = `FLV error: ${type}`;
        console.error('[VideoPlayer]', msg);
        setError(
          type === mpegts.ErrorTypes.NETWORK_ERROR
            ? mediaErrorMessage(MediaError.MEDIA_ERR_NETWORK)
            : mediaErrorMessage(MediaError.MEDIA_ERR_SRC_NOT_SUPPORTED)
        );
        onVideoError?.(4, msg);
      });
      return () => {
        listeners.abort();
        player.destroy();
        mpegtsRef.current = null;
      };
    } else {
      // ローカル / 通常MP4
      // video 要素は動画をまたいで使い回すので、次の動画に反応しないよう切り替え時に外す
      const listeners = new AbortController();
      video.src = src;
      video.addEventListener('error', (e) => {
        const code = video.error?.code ?? 0;
        const msg = video.error?.message ?? 'unknown error';
        console.error('[VideoPlayer] video error: code=' + code + ' msg=' + msg, e);
        setError(mediaErrorMessage(code));
        onVideoError?.(code, msg);
      }, { once: true, signal: listeners.signal });
      if (pendingSeekRef && pendingSeekRef.current > 0) {
        const seekTo = pendingSeekRef.current;
        video.addEventListener('loadedmetadata', () => {
          video.currentTime = seekTo;
        }, { once: true, signal: listeners.signal });
      }
      if (video.autoplay) video.play().catch(() => {});
      return () => listeners.abort();
    }
  }, [src, isHls, srcSeq]);

  // 動画の読み込み後、映像の比に合わせてウィンドウの縦幅を調整し上下の黒帯をなくす。
  // 幅は変えない (ユーザーが決めた幅と、横のコメント一覧の幅を尊重)。
  // 全画面・最大化・ミニモード中は main 側で何もしない。音声のみは対象外。
  useEffect(() => {
    const video = videoRef.current;
    if (!video || audioOnly) return;
    const fit = (): void => {
      const container = containerRef.current;
      if (!container) return;
      const { videoWidth: vw, videoHeight: vh } = video;
      const w = container.clientWidth;
      const h = container.clientHeight;
      if (vw <= 0 || vh <= 0 || w <= 0 || h <= 0) return;
      // 画面の作業領域を超えて伸ばさない
      const room = window.screen.availHeight - window.outerHeight;
      const delta = Math.min(Math.round((w * vh) / vw - h), Math.max(0, room));
      if (Math.abs(delta) < 4) return;
      void window.nndd
        .invoke(window.nndd.channels.PLAYER_WINDOW_ADJUST_HEIGHT, delta)
        .catch(() => {});
    };
    video.addEventListener('loadedmetadata', fit);
    return () => video.removeEventListener('loadedmetadata', fit);
  }, [audioOnly]);

  return (
    <div ref={containerRef} className={`relative bg-black ${className ?? ''}`}>
      <video
        ref={videoRef}
        className="w-full h-full bg-black"
        style={audioOnly ? { display: 'none' } : undefined}
        playsInline
        // ローカル再生 (ループバックHTTP配信) は crossOrigin が無いと canvas が tainted になり、
        // PiP 用の合成 canvas を captureStream できない。StreamServer が CORS 許可を返す。
        crossOrigin={/^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])[:/]/i.test(src) ? 'anonymous' : undefined}
        autoPlay
        controls={false}
        onContextMenu={(e) => {
          if (!onCommentContextMenu) return;
          const hit = overlayRef.current?.hitTest(e.clientX, e.clientY);
          if (!hit) return;
          e.preventDefault();
          onCommentContextMenu(hit, e.clientX, e.clientY);
        }}
        onClick={(e) => {
          const hit = onCommentClick && overlayRef.current?.hitTest(e.clientX, e.clientY);
          if (hit) onCommentClick(hit);
          if (onVideoClick) {
            onVideoClick();
            return;
          }
          const v = videoRef.current;
          if (!v) return;
          if (v.paused) v.play();
          else v.pause();
        }}
      />
      <CommentOverlay
        ref={overlayRef}
        videoRef={videoRef}
        comments={comments}
        config={commentConfig}
        myUserId={myUserId}
      />
      {(loading || error) && (
        <div className="absolute inset-0 flex items-center justify-center text-white bg-black/70 text-sm">
          {error ?? '読み込み中...'}
        </div>
      )}
      {inPip && (
        <div className="absolute inset-0 z-20 flex flex-col items-center justify-center gap-3 bg-black text-nndd-subtext">
          <div className="text-sm">ピクチャーインピクチャーで再生中</div>
          <button
            type="button"
            onClick={() => { document.exitPictureInPicture().catch((e: unknown) => showFailure('ピクチャーインピクチャーを終了できませんでした', e)); }}
            className="px-3 py-1 text-xs rounded border border-nndd-border hover:text-nndd-text"
          >
            ここに戻す
          </button>
        </div>
      )}
    </div>
  );
});
