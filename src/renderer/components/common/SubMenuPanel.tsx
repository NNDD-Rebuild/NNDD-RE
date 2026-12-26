import { useRef, type ReactNode } from 'react';
import { useSubMenuPosition } from '../../hooks/useMenuPosition';

/** 右クリックメニューの項目から横に開く、サブメニューの枠 */
export function SubMenuPanel({ className, children }: { className: string; children: ReactNode }): JSX.Element {
  const ref = useRef<HTMLDivElement>(null);
  useSubMenuPosition(ref);
  return (
    <div
      ref={ref}
      className={`absolute bg-nndd-panel border border-nndd-border rounded shadow-lg py-1 text-xs max-h-64 overflow-y-auto z-[10000] ${className}`}
      onClick={(e) => e.stopPropagation()}
    >
      {children}
    </div>
  );
}
