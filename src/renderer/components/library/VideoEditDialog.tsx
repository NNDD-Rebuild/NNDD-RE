import { useState } from 'react';
import type { NNDDREVideo, VideoEditRequest } from '@shared/types';
import { IpcChannel } from '@shared/types';
import { isCommentOnlyUri } from '@shared/utils/commentOnly';
import { toUserFriendlyErrorMessage } from '@shared/utils/errorMessage';
import { isPlainKey } from '@renderer/util/keyboard';
import { extractVideoId, handleThumbError, libraryTitle, thumbPrimaryUrl } from './libraryUtils';

const VIDEO_FILTERS = [{ name: '動画ファイル', extensions: ['mp4', 'flv', 'swf', 'webm', 'mkv', 'm4a'] }];
const IMAGE_FILTERS = [{ name: '画像 (JPEG・PNG)', extensions: ['jpg', 'jpeg', 'png'] }];

/** 動画のファイル名・動画ファイル・サムネイルを変更するダイアログ (元: VideoEditDialog.mxml) */
export function VideoEditDialog({
  video,
  onCancel,
  onSaved
}: {
  video: NNDDREVideo;
  onCancel: () => void;
  /** @param complete false なら保存に失敗した (一部だけ変わっていることがある) */
  onSaved: (complete: boolean) => void;
}): JSX.Element {
  const fileName = video.uri.split(/[\\/]/).pop() ?? '';
  const ext = fileName.match(/\.[^.]+$/)?.[0] ?? '';
  const videoId = extractVideoId(fileName);
  const initialTitle = libraryTitle(fileName);
  const [title, setTitle] = useState(initialTitle);
  const [videoPath, setVideoPath] = useState<string | null>(null);
  const [thumbPath, setThumbPath] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const newExt = videoPath?.match(/\.[^.\\/]+$/)?.[0].toLowerCase() ?? ext;
  const changed = title.trim() !== initialTitle || videoPath !== null || thumbPath !== null;

  const choose = async (filters: typeof VIDEO_FILTERS, set: (p: string) => void): Promise<void> => {
    try {
      const p = await window.nndd.invoke<string | null>(IpcChannel.SYS_CHOOSE_FILE, filters);
      if (p) set(p);
    } catch (e) {
      setError(toUserFriendlyErrorMessage(e));
    }
  };

  const save = async (): Promise<void> => {
    if (saving || !changed) return;
    setSaving(true);
    setError(null);
    const req: VideoEditRequest = {
      id: video.id,
      title: title.trim() !== initialTitle ? title.trim() : undefined,
      videoPath: videoPath ?? undefined,
      thumbPath: thumbPath ?? undefined
    };
    try {
      await window.nndd.invoke(IpcChannel.LIBRARY_VIDEO_EDIT, req);
      onSaved(true);
    } catch (e) {
      setError(toUserFriendlyErrorMessage(e));
      setSaving(false);
      onSaved(false);
    }
  };

  const onKeyDown = (e: React.KeyboardEvent): void => {
    if (isPlainKey(e, 'Enter')) void save();
    if (isPlainKey(e, 'Escape') && !saving) onCancel();
  };

  return (
    <div className="fixed inset-0 bg-black/60 flex items-center justify-center z-50">
      <div role="dialog" aria-label="動画を編集" className="bg-nndd-panel border border-nndd-border rounded shadow-lg p-4 w-[560px] max-w-[90vw] space-y-3">
        <div className="text-sm font-bold">動画を編集</div>
        <label className="block text-xs space-y-1">
          <span>ファイル名</span>
          <span className="flex items-center gap-1">
            <input
              autoFocus
              value={title}
              disabled={saving}
              onChange={(e) => setTitle(e.target.value)}
              onKeyDown={onKeyDown}
              className="flex-1 min-w-0 bg-nndd-bg border border-nndd-border px-2 py-1 text-sm"
            />
            <span className="shrink-0 text-nndd-subtext">{videoId ? ` - [${videoId}]` : ''}{newExt}</span>
          </span>
          <span className="block text-nndd-subtext">コメントなどの付属ファイルの名前も、一緒に変わります。</span>
        </label>
        {!isCommentOnlyUri(video.uri) && (
          <div className="text-xs space-y-1">
            <div>動画ファイル</div>
            <div className="flex items-center gap-2">
              <span className="flex-1 min-w-0 truncate text-nndd-subtext" title={videoPath ?? video.uri}>{videoPath ?? video.uri}</span>
              <button
                onClick={() => void choose(VIDEO_FILTERS, setVideoPath)}
                disabled={saving}
                className="shrink-0 px-2 py-1 bg-nndd-border rounded hover:opacity-80 disabled:opacity-50"
              >
                別のファイルを選ぶ…
              </button>
            </div>
            {videoPath && (
              <div className="text-nndd-subtext">
                今の動画ファイルはごみ箱へ移します (ネットワーク上などごみ箱の無い場所では、確認してから完全に削除します)。選んだファイルがライブラリの中にあるときは移動し、外にあるときは写します。
              </div>
            )}
          </div>
        )}
        <div className="text-xs space-y-1">
          <div>サムネイル</div>
          <div className="flex items-center gap-2">
            {!thumbPath && (
              <img
                key={thumbPrimaryUrl(video)}
                src={thumbPrimaryUrl(video)}
                alt=""
                className="shrink-0 w-24 aspect-video object-cover rounded-sm bg-black"
                onError={(e) => handleThumbError(e, video)}
              />
            )}
            <span className="flex-1 min-w-0 truncate text-nndd-subtext" title={thumbPath ?? undefined}>{thumbPath ?? ''}</span>
            <button
              onClick={() => void choose(IMAGE_FILTERS, setThumbPath)}
              disabled={saving}
              className="shrink-0 px-2 py-1 bg-nndd-border rounded hover:opacity-80 disabled:opacity-50"
            >
              画像を選ぶ…
            </button>
          </div>
          {thumbPath && <div className="text-nndd-subtext">選んだ画像を、動画と同じフォルダに写して使います。</div>}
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
            disabled={saving || !changed}
            className="text-xs px-3 py-1 bg-nndd-accent text-white rounded hover:opacity-80 disabled:opacity-50"
          >
            {saving ? '保存中…' : '保存'}
          </button>
        </div>
      </div>
    </div>
  );
}
