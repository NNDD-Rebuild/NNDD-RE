import { useState } from 'react';
import type { MyList } from '@shared/types';
import { toUserFriendlyErrorMessage } from '@shared/utils/errorMessage';
import { extractMylistLikeId, parseMylistSource } from '@shared/utils/parseMylistUrl';
import { isPlainKey } from '@renderer/util/keyboard';
import { typeNameJa } from './mylistUtils';

const INPUT_CLASS = 'w-full bg-nndd-bg border border-nndd-border px-2 py-1 text-sm';

/** 登録したマイリストの表示名と URL を変更するダイアログ */
export function MylistEditDialog({
  mylist,
  isOwn,
  onCancel,
  onSave
}: {
  mylist: MyList;
  isOwn: boolean;
  onCancel: () => void;
  /** url は正規化したもの。保存できなければ例外 (理由をダイアログに出す) */
  onSave: (next: { name: string; url: string }) => Promise<void>;
}): JSX.Element {
  const [name, setName] = useState(mylist.myListName);
  const [url, setUrl] = useState(mylist.myListUrl);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const parsed = parseMylistSource(url);
  // 書き方だけが違う同じマイリストの URL は、変更とみなさない
  const urlEdited =
    url.trim() !== mylist.myListUrl &&
    !(
      parsed?.type === mylist.type &&
      extractMylistLikeId(parsed.normalizedUrl, parsed.type) === extractMylistLikeId(mylist.myListUrl, mylist.type)
    );

  const save = async (): Promise<void> => {
    if (saving) return;
    if (!name.trim()) {
      setError('表示名を入力してください');
      return;
    }
    if (urlEdited && !parsed) {
      setError('マイリスト/チャンネル/ユーザー/シリーズのURLまたはIDを認識できませんでした');
      return;
    }
    setSaving(true);
    setError(null);
    try {
      await onSave({ name: name.trim(), url: urlEdited && parsed ? parsed.normalizedUrl : mylist.myListUrl });
    } catch (e) {
      setError(`保存できませんでした: ${toUserFriendlyErrorMessage(e)}`);
      setSaving(false);
    }
  };
  const onKeyDown = (e: React.KeyboardEvent): void => {
    if (isPlainKey(e, 'Enter')) void save();
    if (isPlainKey(e, 'Escape') && !saving) onCancel();
  };

  return (
    <div className="fixed inset-0 bg-black/60 flex items-center justify-center z-50">
      <div className="bg-nndd-panel border border-nndd-border rounded shadow-lg p-4 w-[480px] max-w-[90vw] space-y-3">
        <div className="text-sm font-bold">登録内容の編集</div>
        <label className="block text-xs space-y-1">
          <span>表示名</span>
          <input autoFocus value={name} onChange={(e) => setName(e.target.value)} onKeyDown={onKeyDown} className={INPUT_CLASS} />
        </label>
        <label className="block text-xs space-y-1">
          <span>URL または ID</span>
          <input value={url} onChange={(e) => setUrl(e.target.value)} onKeyDown={onKeyDown} className={INPUT_CLASS} />
        </label>
        <div className="text-xs text-nndd-subtext space-y-1">
          {urlEdited && parsed && <div>種別: {typeNameJa(parsed.type)}</div>}
          {urlEdited ? (
            <div>
              このアプリの登録先だけを変えます。フォルダとアイコン、並び順、このリストを対象にした自動ダウンロードのスケジュールは引き継ぎます。
            </div>
          ) : (
            isOwn && <div>自分のマイリストのため、表示名を変えるとニコニコ側の名前も変わります。</div>
          )}
        </div>
        {error && <div className="text-xs text-red-500 dark:text-red-400 break-words">{error}</div>}
        <div className="flex justify-end gap-2">
          <button
            onClick={onCancel}
            disabled={saving}
            className="text-xs px-3 py-1 bg-nndd-border rounded hover:opacity-80 disabled:opacity-50"
          >
            キャンセル
          </button>
          <button
            onClick={() => void save()}
            disabled={saving}
            className="text-xs px-3 py-1 bg-nndd-accent text-white rounded hover:opacity-80 disabled:opacity-50"
          >
            {saving ? '保存中…' : '保存'}
          </button>
        </div>
      </div>
    </div>
  );
}
