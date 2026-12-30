import { useEffect } from 'react';
import { IpcChannel } from '@shared/types';
import { useAppStore } from '../../store/useAppStore';

/**
 * マイリストの未再生の件数を読み込み、変わるたびに取り直してストアへ入れる。
 * タブ名にも出すため、マイリストタブを開いていなくても動くようにメインウィンドウの最上位で 1 回だけ使う。
 * 戻り値は全マイリストの合計
 */
export function useMylistUnplayed(): number {
  const setMylistUnplayed = useAppStore((s) => s.setMylistUnplayed);
  const activeAccountId = useAppStore((s) => s.accounts.activeId);

  useEffect(() => {
    let seq = 0;
    const load = (): void => {
      const current = ++seq;
      window.nndd
        .invoke<Record<string, number>>(IpcChannel.MYLIST_UNPLAYED)
        .then((counts) => {
          if (current === seq) setMylistUnplayed(counts);
        })
        .catch(() => {});
    };
    load();
    const off = window.nndd.on(IpcChannel.MYLIST_UNPLAYED_CHANGED, load);
    return () => {
      seq = -1;
      off();
    };
  }, [activeAccountId, setMylistUnplayed]);

  return useAppStore((s) => Object.values(s.mylistUnplayed).reduce((sum, n) => sum + n, 0));
}
