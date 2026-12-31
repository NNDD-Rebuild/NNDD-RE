import { useEffect } from 'react';
import { useApplyUiFont } from './useApplyUiFont';

type Theme = 'dark' | 'light';

function applyTheme(theme: Theme | undefined): void {
  document.documentElement.classList.toggle('light', theme === 'light');
}

/** 設定 `ui.theme` (light なら light クラスを付ける) と、画面のフォントをウィンドウに反映する。開いている間の変更にも追従する */
export function useApplyTheme(): void {
  useApplyUiFont();
  useEffect(() => {
    // 読み込みより先に変更の通知が届いたら、読み込んだ古い値で上書きしない
    let done = false;
    const off = window.nndd.on(window.nndd.channels.THEME_CHANGED, (theme: Theme) => {
      done = true;
      applyTheme(theme);
    });
    window.nndd
      .invoke<Theme>(window.nndd.channels.CONFIG_GET, 'ui.theme')
      .then((v) => {
        if (!done) applyTheme(v);
      })
      .catch(() => {});
    return () => {
      done = true;
      off();
    };
  }, []);
}
