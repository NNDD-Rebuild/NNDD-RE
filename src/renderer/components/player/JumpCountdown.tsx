import { useEffect, useRef, useState } from 'react';

/** 移動するまでの秒数 (元: PlayerController.as の jumpStart。本家も3秒待つ) */
const WAIT_SEC = 3;

interface Props {
  videoId: string;
  msg?: string;
  onJump: () => void;
  onCancel: () => void;
}

/** ＠ジャンプ を「確認せず移動」にしているときに、移る前に出す案内。待っている間は取り消せる */
export function JumpCountdown({ videoId, msg, onJump, onCancel }: Props): JSX.Element {
  const [left, setLeft] = useState(WAIT_SEC);
  const onJumpRef = useRef(onJump);
  onJumpRef.current = onJump;

  useEffect(() => {
    if (left <= 0) {
      onJumpRef.current();
      return;
    }
    const id = window.setTimeout(() => setLeft((n) => n - 1), 1000);
    return () => window.clearTimeout(id);
  }, [left]);

  return (
    <div
      className="fixed inset-0 z-50 flex items-start justify-center bg-black/40 pt-12"
      onKeyDown={(e) => {
        if (e.key === 'Escape') onCancel();
      }}
    >
      <div className="max-w-[90%] space-y-2 rounded border border-nndd-border bg-nndd-panel px-4 py-3 text-nndd-text shadow-lg">
        {msg && <p className="text-sm break-all">{msg}</p>}
        <div className="flex items-center gap-3">
          <p className="text-sm break-all">
            {Math.max(1, left)} 秒後に {videoId} へ移動します
          </p>
          <button
            className="shrink-0 rounded border border-nndd-border px-3 py-1 text-xs hover:bg-nndd-border/50"
            onClick={onCancel}
            autoFocus
          >
            取り消す
          </button>
        </div>
      </div>
    </div>
  );
}
