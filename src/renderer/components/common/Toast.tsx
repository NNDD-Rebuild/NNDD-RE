import { useAppStore } from '../../store/useAppStore';

/** 画面の右下に短時間出すお知らせ (useAppStore の showToast で出す) */
export function Toast(): JSX.Element | null {
  const message = useAppStore((s) => s.toastMessage);
  if (!message) return null;
  return (
    <div className="fixed bottom-10 right-4 z-50 max-w-[min(32rem,calc(100%-2rem))] whitespace-pre-line break-words px-4 py-2 bg-nndd-accent text-white text-sm rounded shadow-lg pointer-events-none">
      {message}
    </div>
  );
}
