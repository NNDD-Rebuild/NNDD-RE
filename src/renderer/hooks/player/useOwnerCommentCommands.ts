import { useCallback, useEffect, useRef, type Dispatch, type MutableRefObject, type SetStateAction } from 'react';
import type { NNDDREComment, NicowariContent } from '@shared/types';
import {
  collectMarkers,
  parseNicoScript,
  parseNicowari,
  resolveMarker,
  type NicoScriptCommand
} from '@shared/utils/nicoScript';

/** 命令が再生位置に達してから、この時間内なら実行する (シークで飛び越えた命令や、途中から再生した場合の過去の命令は実行しない) */
const TRIGGER_WINDOW_MS = 2000;

/**
 * 投稿者コメントのニコスクリプト: ＠ジャンプ (別動画 / #分:秒 / #ラベル) ・ ＠ジャンプマーカー ・ニワン語 (/jump /seek /addMarker)。
 * 命令のあるコメントの位置に再生が達したら一度実行する。後ろへシークして位置より前に戻れば再び実行される。
 * 半角・全角 @ 両対応。fork は 'owner' (ストリーミング) / '1' (ローカルXML) の両方を見る。
 * ＠デフォルトの色指定は描画側 (useCommentRenderSettings) で扱う。
 */
export function useJumpCommand({
  video,
  videoSeq,
  comments,
  isPlaylistPlaying,
  ignoreOnPlaylist,
  mode,
  onJump
}: {
  video: HTMLVideoElement | null;
  /** 動画を開くたびに増える番号 */
  videoSeq: number;
  comments: NNDDREComment[];
  isPlaylistPlaying: () => boolean;
  /** 連続再生中は、次の動画へ進む流れを邪魔しないように命令を実行しない */
  ignoreOnPlaylist: boolean;
  mode: 'ask' | 'auto' | 'off';
  /** 別動画へ移る命令に達したときに呼ぶ (確認や待ち時間は呼び出し側が扱う) */
  onJump: (videoId: string, msg?: string) => void;
}): void {
  const onJumpRef = useRef(onJump);
  onJumpRef.current = onJump;
  const isIgnoredRef = useRef<() => boolean>(() => false);
  isIgnoredRef.current = () => ignoreOnPlaylist && isPlaylistPlaying();
  // 実行済みの命令。コメントの投稿や取り直しで配列が変わっても、同じ動画の間は保つ (直後の再実行を防ぐ)
  const triggeredRef = useRef(new Set<number>());
  useEffect(() => { triggeredRef.current = new Set(); }, [videoSeq]);

  useEffect(() => {
    if (!video || mode === 'off') return;
    const parsed = comments
      .filter((c) => c.fork === 'owner' || c.fork === '1')
      .map((c) => ({ c, cmd: parseNicoScript(c.text ?? '', c.mail ?? ''), vposMs: c.vposMs }));
    const markers = collectMarkers(parsed);
    const runnable = parsed.filter(
      (p): p is typeof p & { cmd: NicoScriptCommand } =>
        p.cmd !== null && (p.cmd.kind === 'jump' || p.cmd.kind === 'seek' || p.cmd.kind === 'seekMarker')
    );
    if (runnable.length === 0) return;

    const triggered = triggeredRef.current;
    const run = (cmd: NicoScriptCommand, nowMs: number): void => {
      if (isIgnoredRef.current()) return;
      if (cmd.kind === 'jump') {
        onJumpRef.current(cmd.videoId, cmd.msg);
        return;
      }
      let sec: number | null = null;
      if (cmd.kind === 'seek') sec = cmd.sec;
      else if (cmd.kind === 'seekMarker') {
        const ms = resolveMarker(markers, cmd.marker, nowMs);
        sec = ms === null ? null : ms / 1000;
      }
      if (sec === null || !Number.isFinite(video.duration)) return;
      video.currentTime = Math.min(sec, video.duration);
    };

    const onTime = (): void => {
      const nowMs = video.currentTime * 1000;
      for (const { c, cmd } of runnable) {
        if (triggered.has(c.no) || nowMs < c.vposMs || nowMs - c.vposMs > TRIGGER_WINDOW_MS) continue;
        triggered.add(c.no);
        run(cmd, nowMs);
      }
    };
    // 命令の位置より前へ戻ったら、再び通過したときに実行できるようにする
    const onSeeked = (): void => {
      const nowMs = video.currentTime * 1000;
      for (const { c } of runnable) {
        if (c.vposMs > nowMs) triggered.delete(c.no);
      }
    };
    video.addEventListener('timeupdate', onTime);
    video.addEventListener('seeked', onSeeked);
    return () => {
      video.removeEventListener('timeupdate', onTime);
      video.removeEventListener('seeked', onSeeked);
    };
  }, [video, videoSeq, comments, mode]);
}

/**
 * owner コメントの ＠CM (ユーザーニコ割): 指定 vpos に達したらニコ割を動画上部に表示する。巻き戻して再び達したら、もう一度表示する。
 * 書式: ＠CM nm12345 [再生|停止] [hhmm]。「停止」ならニコ割の間は本編を止める (本家NNDD準拠)。
 * 時刻 (hhmm) があれば時報で、そのコメントの位置を過ぎたあと、再生中に時計がその時刻になったら表示する。
 * ニコ割SWFはローカル再生時のみ手元にある (本家NNDDで保存した動画)。
 *
 * @returns ニコ割の表示終了ハンドラ (「停止」で止めた本編を再開する)
 */
export function useNicowari({
  video,
  videoSeq,
  comments,
  nicowariFiles,
  enabled,
  isLocal,
  setActiveNicowari,
  setMissingNicowari,
  pausedByNicowariRef,
  videoElementRef
}: {
  video: HTMLVideoElement | null;
  /** 動画を開くたびに増える番号 */
  videoSeq: number;
  comments: NNDDREComment[];
  /** 手元にあるニコ割のファイル。まだ調べていないときは null */
  nicowariFiles: string[] | null;
  enabled: boolean;
  isLocal: boolean;
  setActiveNicowari: Dispatch<SetStateAction<NicowariContent | null>>;
  /** ファイルが無いニコ割のID (案内を表示するため) */
  setMissingNicowari: Dispatch<SetStateAction<string | null>>;
  pausedByNicowariRef: MutableRefObject<boolean>;
  videoElementRef: MutableRefObject<HTMLVideoElement | null>;
}): () => void {
  // 表示済みのニコ割。useJumpCommand と同じく、同じ動画の間は保つ
  const triggeredRef = useRef(new Set<number>());
  const enabledRef = useRef(enabled);
  enabledRef.current = enabled;
  /** 時報を流した時刻 (hhmm)。同じ1分の間に繰り返さないため */
  const chimedRef = useRef<string | null>(null);
  useEffect(() => {
    triggeredRef.current = new Set();
    chimedRef.current = null;
  }, [videoSeq]);

  useEffect(() => {
    // ストリーミングではニコ割のファイルが手元に無い
    if (!video || !enabled || !isLocal || !nicowariFiles) return;
    const cms = comments
      .filter((c) => c.fork === 'owner' || c.fork === '1')
      .flatMap((c) => {
        const cmd = parseNicowari(c.text ?? '');
        return cmd ? [{ no: c.no, vposMs: c.vposMs, ...cmd }] : [];
      })
      .sort((a, b) => a.vposMs - b.vposMs);
    if (cms.length === 0) return;
    const triggered = triggeredRef.current;
    const play = ({ id, stop }: { id: string; stop: boolean }): void => {
      const file = nicowariFiles.find((f) => f.toLowerCase().includes(`[nicowari][${id}]`));
      if (!file) {
        console.warn('[Nicowari] ニコ割のファイルがありません:', id);
        setMissingNicowari(id);
        return;
      }
      window.nndd
        .invoke<NicowariContent>(window.nndd.channels.LIBRARY_NICOWARI_READ, file)
        .then((content) => {
          // 読み込んでいる間に、別の動画へ切り替わったか、ニコ割が無効になった
          if (triggeredRef.current !== triggered) return;
          if (!enabledRef.current) return;
          if (stop && !video.paused) {
            video.pause();
            pausedByNicowariRef.current = true;
          }
          setMissingNicowari(null);
          setActiveNicowari(content);
        })
        .catch((e) => console.warn('[Nicowari] 読み込み失敗:', file, e));
    };
    const onTime = (): void => {
      const nowMs = video.currentTime * 1000;
      for (const c of cms) {
        if (c.time !== null || triggered.has(c.no) || nowMs < c.vposMs || nowMs - c.vposMs > TRIGGER_WINDOW_MS) continue;
        triggered.add(c.no);
        play(c);
      }
      if (video.paused) return;
      const d = new Date();
      const hhmm = `${d.getHours()}`.padStart(2, '0') + `${d.getMinutes()}`.padStart(2, '0');
      if (chimedRef.current === hhmm) return;
      chimedRef.current = null;
      const chime = cms.filter((c) => c.time === hhmm && c.vposMs <= nowMs).at(-1);
      if (!chime) return;
      chimedRef.current = hhmm;
      play(chime);
    };
    // ニコ割の位置より前へ戻ったら、再び通過したときに表示する (＠ジャンプと同じ)
    const onSeeked = (): void => {
      const nowMs = video.currentTime * 1000;
      for (const c of cms) if (c.vposMs > nowMs) triggered.delete(c.no);
    };
    video.addEventListener('timeupdate', onTime);
    video.addEventListener('seeked', onSeeked);
    return () => {
      video.removeEventListener('timeupdate', onTime);
      video.removeEventListener('seeked', onSeeked);
    };
  }, [video, videoSeq, comments, nicowariFiles, enabled, isLocal]);

  const endNicowari = useCallback((): void => {
    setActiveNicowari(null);
    setMissingNicowari(null);
    if (pausedByNicowariRef.current) {
      pausedByNicowariRef.current = false;
      videoElementRef.current?.play().catch(() => {});
    }
  }, []);

  // 設定で無効にしたら、表示中のものも閉じる
  useEffect(() => {
    if (!enabled) endNicowari();
  }, [enabled, endNicowari]);

  return endNicowari;
}
