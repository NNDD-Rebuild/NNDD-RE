import type { CommentRenderer } from './CommentRenderer';

const UPDATE_INTERVAL_MS = 500;

/**
 * 開発起動時に、動画の左上へ再生のデバッグ情報 (FPS・コマ落ち・コメント canvas の大きさなど) を重ねて出す。
 * 引っかかりの調査用 (原因が映像のデコードかコメント描画かを切り分ける)。
 * 文字列の組み立ては 0.5 秒に1回だけで、毎フレームは間隔の計測だけ行う。
 * @returns 表示を外す関数
 */
export function attachCommentDebugInfo(
  container: HTMLElement,
  video: HTMLVideoElement,
  renderer: CommentRenderer
): () => void {
  const parent = container.parentElement;
  if (!parent) return () => {};

  const box = document.createElement('pre');
  box.style.cssText =
    'position:absolute;left:8px;top:8px;margin:0;padding:6px 8px;z-index:50;' +
    'pointer-events:none;color:#fff;background:rgba(0,0,0,0.65);' +
    'font:12px/1.35 ui-monospace,Consolas,monospace;white-space:pre;border-radius:4px;';
  parent.appendChild(box);

  let rafId = 0;
  let windowStart = 0;
  let lastFrame = 0;
  let frames = 0;
  let maxGap = 0;
  let prevDropped = 0;
  let prevTotal = 0;

  const loop = (now: number): void => {
    rafId = requestAnimationFrame(loop);
    if (lastFrame !== 0) maxGap = Math.max(maxGap, now - lastFrame);
    lastFrame = now;
    frames++;
    if (windowStart === 0) windowStart = now;
    const elapsed = now - windowStart;
    if (elapsed < UPDATE_INTERVAL_MS) return;

    const fps = (frames * 1000) / elapsed;
    const q = video.getVideoPlaybackQuality();
    const droppedDelta = q.droppedVideoFrames - prevDropped;
    const totalDelta = q.totalVideoFrames - prevTotal;
    prevDropped = q.droppedVideoFrames;
    prevTotal = q.totalVideoFrames;
    const s = renderer.getDebugStats();

    box.textContent = [
      `画面FPS ${fps.toFixed(1)} (最長間隔 ${maxGap.toFixed(1)}ms)`,
      `映像 ${video.videoWidth}x${video.videoHeight} x${video.playbackRate} ` +
        `コマ落ち +${droppedDelta}/${totalDelta} (累計 ${q.droppedVideoFrames}/${q.totalVideoFrames})`,
      `コメント canvas ${s.canvasW}x${s.canvasH} (表示 ${s.cssW}x${s.cssH} dpr ${window.devicePixelRatio})`,
      `コメント描画 平均 ${s.tickAvgMs.toFixed(2)}ms 最大 ${s.tickMaxMs.toFixed(2)}ms (CPU側) / 総数 ${s.commentCount}`
    ].join('\n');

    windowStart = now;
    frames = 0;
    maxGap = 0;
  };
  rafId = requestAnimationFrame(loop);

  return () => {
    cancelAnimationFrame(rafId);
    box.remove();
  };
}
