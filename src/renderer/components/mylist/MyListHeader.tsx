import { useState, type RefObject } from 'react';
import { ThumbScaleSlider } from '../common/ThumbScaleSlider';
import { selectedName, type Selected } from './mylistUtils';

/** リストが変わったら変わるキー (説明文の開閉を、次のリストへ持ち越さないため) */
function selectedKey(selected: Selected): string {
  return selected.kind === 'mylist' || selected.kind === 'folder' ? selected.mylist.myListUrl : selected.kind;
}

/** リストの説明文。長いときは2行に縮め、クリックで全文を出す */
function ListDescription({ text }: { text: string }): JSX.Element {
  const [open, setOpen] = useState(false);
  return (
    <div
      onClick={() => {
        // 文字を選択してコピーできるように、ドラッグの後は開閉しない
        if (!window.getSelection()?.toString()) setOpen((v) => !v);
      }}
      className={`mt-1 text-xs whitespace-pre-wrap break-words cursor-pointer ${open ? 'max-h-48 overflow-auto' : 'line-clamp-2'}`}
      title={open ? 'クリックで縮める' : 'クリックで全文を表示'}
    >
      {text}
    </div>
  );
}

/**
 * 右ペインのヘッダー: リスト名 / URL コピー / 説明文 / 選択解除 / 一時表示リストの登録 /
 * 一括 DL (▼ メニュー付き) / グリッド・リスト切替。
 * 一括 DL メニューの開閉状態は親が保持する (ヘッダーのアンマウントで状態が消えないように)。
 */
export function MyListHeader({
  selected,
  description,
  folderStatus,
  selectedCount,
  onClearSelection,
  showAddCurrent,
  onAddCurrent,
  bulkMenuRef,
  bulkMenuOpen,
  setBulkMenuOpen,
  bulkDling,
  bulkDisabled,
  bulkLabel,
  onBulkDownload,
  displayMode,
  onDisplayModeChange,
  showToast
}: {
  selected: Selected;
  /** マイリスト・シリーズの説明文 */
  description?: string;
  /** フォルダを開いたときの、中のマイリストの読み込みの状況 */
  folderStatus?: string;
  selectedCount: number;
  onClearSelection: () => void;
  showAddCurrent: boolean;
  onAddCurrent: () => void;
  bulkMenuRef: RefObject<HTMLDivElement>;
  bulkMenuOpen: boolean;
  setBulkMenuOpen: (v: boolean | ((prev: boolean) => boolean)) => void;
  bulkDling: boolean;
  bulkDisabled: boolean;
  bulkLabel: string;
  onBulkDownload: (subDir?: string) => Promise<void>;
  displayMode: 'grid' | 'list';
  onDisplayModeChange: (mode: 'grid' | 'list') => void;
  showToast: (msg: string) => void;
}): JSX.Element {
  return (
    <div className="shrink-0 p-2 border-b border-nndd-border bg-nndd-panel flex items-center gap-2 flex-wrap">
      <div className="flex-1 min-w-0">
        <div className="text-sm font-bold truncate">
          {selectedName(selected)}
        </div>
        {selected.kind === 'mylist' && (
          <div
            className="text-xs text-nndd-subtext truncate cursor-pointer hover:underline"
            title="クリックでURLをコピー"
            onClick={() => {
              navigator.clipboard.writeText(selected.mylist.myListUrl);
              showToast('URLをコピーしました');
            }}
          >
            {selected.mylist.myListUrl}
          </div>
        )}
        {folderStatus && <div className="text-xs text-nndd-subtext">{folderStatus}</div>}
        {description?.trim() && <ListDescription key={selectedKey(selected)} text={description.trim()} />}
      </div>
      {selectedCount > 0 && (
        <button
          onClick={() => onClearSelection()}
          className="text-xs px-2 py-1 bg-nndd-border rounded hover:bg-nndd-accent hover:text-white"
        >
          選択解除
        </button>
      )}
      {showAddCurrent && (
        <button
          onClick={onAddCurrent}
          className="text-xs px-3 py-1 bg-green-700 text-white rounded hover:opacity-80 shrink-0"
          title="このマイリストを登録リストに追加"
        >
          マイリスト追加
        </button>
      )}
      <div ref={bulkMenuRef} className="relative inline-flex shrink-0">
        <button
          onClick={() => onBulkDownload()}
          disabled={bulkDling || bulkDisabled}
          className="text-xs px-3 py-1 bg-nndd-accent text-white rounded-l hover:opacity-80 disabled:opacity-50"
          title="Shift+クリックで範囲選択 / Ctrl+クリックで複数選択"
        >
          {bulkDling ? '追加中…' : bulkLabel}
        </button>
        <button
          onClick={() => setBulkMenuOpen((v) => !v)}
          disabled={bulkDling || bulkDisabled}
          className="text-xs px-1 py-1 bg-nndd-accent text-white rounded-r border-l border-white/30 hover:opacity-80 disabled:opacity-50"
        >▼</button>
        {bulkMenuOpen && (
          <div className="absolute top-full right-0 mt-0.5 flex flex-col bg-nndd-panel border border-nndd-border rounded shadow-lg z-50 text-xs whitespace-nowrap">
            <button
              onClick={() => { setBulkMenuOpen(false); void onBulkDownload(); }}
              className="block w-full px-3 py-1 text-left hover:bg-nndd-border"
            >通常DL</button>
            <button
              onClick={() => {
                setBulkMenuOpen(false);
                void onBulkDownload(selectedName(selected));
              }}
              className="block w-full px-3 py-1 text-left hover:bg-nndd-border"
            >フォルダ作成してDL</button>
          </div>
        )}
      </div>
      <ThumbScaleSlider />
      <div className="flex border border-nndd-border rounded overflow-hidden shrink-0">
        <button
          onClick={() => onDisplayModeChange('grid')}
          className={`text-xs px-2 py-1 ${displayMode === 'grid' ? 'bg-nndd-accent text-white' : 'hover:bg-nndd-border'}`}
          title="グリッド表示"
        >⊞</button>
        <button
          onClick={() => onDisplayModeChange('list')}
          className={`text-xs px-2 py-1 ${displayMode === 'list' ? 'bg-nndd-accent text-white' : 'hover:bg-nndd-border'}`}
          title="リスト表示"
        >☰</button>
      </div>
    </div>
  );
}
