import { useState } from 'react';
import { useAppStore } from '../../store/useAppStore';

type PromptState = 'dismissed' | 'unasked';

/**
 * 初回起動で本家NNDDのデータが見つかったときに、移行するかを尋ねるダイアログ。
 * 「移行する」は設定 > バックアップ・移行へ移る (取り込み自体は既存の画面で行う)。
 */
export function HonkeMigrationPromptDialog({ onDone }: { onDone: () => void }): JSX.Element {
  const setActiveTab = useAppStore((s) => s.setActiveTab);
  const setPendingSettingsTab = useAppStore((s) => s.setPendingSettingsTab);
  const [busy, setBusy] = useState(false);

  const save = async (value: PromptState): Promise<void> => {
    setBusy(true);
    try {
      await window.nndd.invoke(window.nndd.channels.CONFIG_SET, 'honkeImportPrompt', value);
    } catch {
      // 保存できなくても閉じる (次回起動時にもう一度尋ねるだけ)
    }
    onDone();
  };

  const migrate = (): void => {
    setPendingSettingsTab('backup');
    setActiveTab('settings');
    // 取り込みが終わると main 側で 'done' になる。途中でやめた場合は次回また尋ねる
    onDone();
  };

  return (
    <div className="fixed inset-0 z-50 flex items-start justify-center pt-16 bg-black/50">
      <div className="w-[32rem] max-w-[92vw] p-4 bg-nndd-panel border border-nndd-border rounded shadow-lg space-y-3">
        <div className="text-sm font-semibold">本家NNDDのデータを移行しますか？</div>
        <div className="text-xs text-nndd-text space-y-1">
          <p>本家NNDDのデータが見つかりました。設定・NGリスト・マイリスト・履歴・ライブラリなどを NNDD-RE へ引き継げます。</p>
          <p>「移行する」を選ぶと、設定の「バックアップ・移行」を開きます。取り込む内容はそこで選べます。</p>
        </div>
        <div className="flex justify-end gap-2 pt-1">
          <button
            disabled={busy}
            onClick={() => void save('dismissed')}
            className="text-xs px-3 py-1 text-nndd-text rounded hover:opacity-80 disabled:opacity-50"
          >
            今後表示しない
          </button>
          <button
            disabled={busy}
            onClick={onDone}
            className="text-xs px-3 py-1 bg-nndd-border text-nndd-text rounded hover:opacity-80 disabled:opacity-50"
          >
            あとで
          </button>
          <button
            disabled={busy}
            onClick={migrate}
            className="text-xs px-3 py-1 bg-nndd-accent text-white rounded hover:opacity-90 disabled:opacity-50"
          >
            移行する
          </button>
        </div>
      </div>
    </div>
  );
}
