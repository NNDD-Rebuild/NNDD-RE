import type { ReactNode } from 'react';
import { ThumbScaleSlider } from './ThumbScaleSlider';

/** 動画一覧の下の段。右端に、表示サイズのスライダーを出す (本家と同じ位置)。children は左側に出す状態表示など */
export function ListFooter({ children }: { children?: ReactNode }): JSX.Element {
  return (
    <div className="shrink-0 flex items-center gap-2 px-3 py-1 border-t border-nndd-border bg-nndd-panel text-xs text-nndd-subtext">
      <div className="flex-1 min-w-0">{children}</div>
      <ThumbScaleSlider />
    </div>
  );
}
