import { useCallback, useEffect, useRef, useState } from 'react';
import { useConfig } from '../useConfig';

/** 1 段とみなすホイールの移動量。マウスは 1 段で超え、タッチパッドの細かい移動は貯めてから 1 段にする */
const STEP_DELTA = 40;
const VOLUME_STEP = 0.05;
const SEEK_STEP_SEC = 5;
/** 続けて回している間は移動先だけ進め、止まってからまとめてシークする (本家と同じ) */
const SEEK_DELAY_MS = 100;
const LABEL_MS = 1000;

/** 映像の上でのホイール操作 (音量かシーク。設定 player.wheelAction で選ぶ) */
export function useWheelControl({
  video,
  isLocal
}: {
  video: HTMLVideoElement | null;
  isLocal: boolean;
}): {
  onWheel: (e: React.WheelEvent) => void;
  /** 操作した直後だけ映像に出す表示 (「音量 65%」など)。無ければ null */
  wheelLabel: string | null;
} {
  const [action] = useConfig('player.wheelAction');
  const [wheelLabel, setWheelLabel] = useState<string | null>(null);
  const accRef = useRef(0);
  const seekRef = useRef<{ timer: number; target: number } | null>(null);
  const labelTimerRef = useRef<number | null>(null);

  // 動画の要素が変わったら、前の動画への移動をやめる
  useEffect(
    () => () => {
      if (seekRef.current) window.clearTimeout(seekRef.current.timer);
      seekRef.current = null;
    },
    [video]
  );
  useEffect(
    () => () => {
      if (labelTimerRef.current !== null) window.clearTimeout(labelTimerRef.current);
    },
    []
  );

  const onWheel = useCallback(
    (e: React.WheelEvent): void => {
      if (!video || action === 'off' || e.ctrlKey || e.deltaY === 0) return;
      const delta = e.deltaMode === 0 ? e.deltaY : e.deltaY * STEP_DELTA;
      if (Math.sign(delta) !== Math.sign(accRef.current)) accRef.current = 0;
      accRef.current += delta;
      if (Math.abs(accRef.current) < STEP_DELTA) return;
      accRef.current = 0;
      const dir = delta < 0 ? 1 : -1; // 奥へ回すと、音量は上がり、再生位置は進む

      const showLabel = (label: string): void => {
        setWheelLabel(label);
        if (labelTimerRef.current !== null) window.clearTimeout(labelTimerRef.current);
        labelTimerRef.current = window.setTimeout(() => setWheelLabel(null), LABEL_MS);
      };

      if (action === 'volume') {
        if (video.muted && dir < 0) {
          // ミュートを解除したときに戻る音量を変えない
          showLabel('ミュート中');
          return;
        }
        video.muted = false;
        // 足し引きを繰り返しても端数がたまらないよう、% 単位に丸める
        video.volume = Math.max(0, Math.min(1, Math.round((video.volume + dir * VOLUME_STEP) * 100) / 100));
        showLabel(`音量 ${Math.round(video.volume * 100)}%`);
        return;
      }

      if (!isFinite(video.duration) || video.duration <= 0) return;
      const from = seekRef.current?.target ?? video.currentTime;
      if (seekRef.current) window.clearTimeout(seekRef.current.timer);
      // ストリーミングでは 0 秒ちょうどへ移動しない (VideoController の seek と同じ理由)
      const target = Math.max(isLocal ? 0 : 0.1, Math.min(video.duration, from + dir * SEEK_STEP_SEC));
      const srcAtWheel = video.currentSrc;
      seekRef.current = {
        target,
        timer: window.setTimeout(() => {
          seekRef.current = null;
          if (video.currentSrc === srcAtWheel) video.currentTime = target;
        }, SEEK_DELAY_MS)
      };
      showLabel(`${formatSec(target)} / ${formatSec(video.duration)}`);
    },
    [video, isLocal, action]
  );

  return { onWheel, wheelLabel };
}

function formatSec(sec: number): string {
  const s = Math.floor(sec);
  const h = Math.floor(s / 3600);
  const mm = Math.floor((s % 3600) / 60);
  const ss = String(s % 60).padStart(2, '0');
  return h > 0 ? `${h}:${String(mm).padStart(2, '0')}:${ss}` : `${mm}:${ss}`;
}
