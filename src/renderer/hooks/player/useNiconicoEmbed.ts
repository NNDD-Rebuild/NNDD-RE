import { useEffect, type MutableRefObject, type RefObject } from 'react';
import { IpcChannel } from '@shared/types';
import type { PlayInfo } from './playerUtils';

/**
 * niconico 公式プレイヤー埋め込みモード。
 * main 側で表示する埋め込みビューを、ラッパー要素の位置・サイズに追従させる。
 */
export function useNiconicoEmbed(
  niconicoMode: boolean,
  webviewWrapperRef: RefObject<HTMLDivElement>,
  playInfoRef: MutableRefObject<PlayInfo | null>
): void {
  useEffect(() => {
    if (!niconicoMode) {
      window.nndd.send(IpcChannel.PLAYER_NICONICO_DESTROY);
      return;
    }
    const el = webviewWrapperRef.current;
    if (!el) return;

    window.nndd.send(IpcChannel.PLAYER_NICONICO_INIT, {
      videoId: playInfoRef.current?.videoId ?? ''
    });

    const sendBounds = (): void => {
      const rect = el.getBoundingClientRect();
      window.nndd.send(IpcChannel.PLAYER_NICONICO_RESIZE, {
        x: Math.round(rect.x),
        y: Math.round(rect.y),
        width: Math.round(rect.width),
        height: Math.round(rect.height)
      });
    };
    sendBounds();
    const ro = new ResizeObserver(sendBounds);
    ro.observe(el);
    // ウィンドウの最大化/復元ではレイアウト確定がリサイズ通知より後になることがあるため、
    // ウィンドウ自体のリサイズ後にも測り直して、ビューの範囲が古いまま残らないようにする
    let raf = 0;
    const onWindowResize = (): void => {
      cancelAnimationFrame(raf);
      raf = requestAnimationFrame(() => { sendBounds(); setTimeout(sendBounds, 250); });
    };
    window.addEventListener('resize', onWindowResize);
    // 埋め込みの全画面を抜けた直後は、ビューが全画面時の大きさ (アプリ本体の UI を覆う) のまま残る。
    // 全画面中にも測り直しが走って古い値が main に入っているため、ウィンドウが元の大きさへ戻り
    // レイアウトが確定するまで数回測り直して送る
    const offFullscreen = window.nndd.on(IpcChannel.PLAYER_NICONICO_FULLSCREEN, (isFull: unknown) => {
      if (isFull) return;
      for (const ms of [0, 100, 300, 700, 1500]) setTimeout(sendBounds, ms);
    });
    return () => {
      offFullscreen();
      window.removeEventListener('resize', onWindowResize);
      cancelAnimationFrame(raf);
      ro.disconnect();
      window.nndd.send(IpcChannel.PLAYER_NICONICO_DESTROY);
    };
  }, [niconicoMode]);
}
