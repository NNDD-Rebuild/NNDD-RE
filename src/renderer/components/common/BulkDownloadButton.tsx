import { useState } from 'react';
import { useAppStore } from '../../store/useAppStore';
import { enqueueNotDownloaded } from '../../util/enqueueDownload';

/** 「一括DL」ボタン。選択した動画 (なければ表示中の全部) のうち、DL済みでないものを DLリストに追加する */
export function BulkDownloadButton({
  videoIds,
  selectedIds,
  downloadedIds,
  onClearSelection,
  disabled
}: {
  /** 表示中の動画 (表示している順) */
  videoIds: string[];
  selectedIds: ReadonlySet<string>;
  downloadedIds: ReadonlySet<string>;
  onClearSelection: () => void;
  disabled?: boolean;
}): JSX.Element {
  const showToast = useAppStore((s) => s.showToast);
  const [busy, setBusy] = useState(false);
  const targets = selectedIds.size > 0 ? videoIds.filter((id) => selectedIds.has(id)) : videoIds;

  const handleClick = async (): Promise<void> => {
    setBusy(true);
    try {
      const r = await enqueueNotDownloaded(targets, downloadedIds);
      showToast(r.message, r.durationMs);
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <button
        onClick={() => void handleClick()}
        disabled={disabled || busy || targets.length === 0}
        className="text-xs px-3 py-1 bg-nndd-accent text-white rounded hover:opacity-80 disabled:opacity-50 shrink-0"
        title="Shift+クリックで範囲選択 / Ctrl+クリックで複数選択 / Ctrl+A で全選択"
      >
        {busy ? '追加中…' : selectedIds.size > 0 ? `一括DL (${targets.length}件選択)` : `一括DL (${targets.length}件)`}
      </button>
      {selectedIds.size > 0 && (
        <button
          onClick={onClearSelection}
          className="text-xs px-2 py-1 bg-nndd-border rounded hover:bg-nndd-accent hover:text-white shrink-0"
        >
          選択解除
        </button>
      )}
    </>
  );
}
