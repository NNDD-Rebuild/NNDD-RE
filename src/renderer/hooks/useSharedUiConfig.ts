import { useEffect } from 'react';
import { useAppStore } from '../store/useAppStore';
import { useConfig } from './useConfig';

/** 多数のカード・行が使う表示の設定を、共有ストアへ反映する (カードごとに設定を読みに行かないため)。画面の一番外側で1回だけ呼ぶ */
export function useSharedUiConfig(): void {
  const [thumbScale] = useConfig('ui.thumbScale');
  const [doubleClickAction] = useConfig('ui.doubleClickAction');
  const setThumbScale = useAppStore((s) => s.setThumbScale);
  const setDoubleClickAction = useAppStore((s) => s.setDoubleClickAction);
  useEffect(() => setThumbScale(thumbScale), [thumbScale, setThumbScale]);
  useEffect(() => setDoubleClickAction(doubleClickAction), [doubleClickAction, setDoubleClickAction]);
}
