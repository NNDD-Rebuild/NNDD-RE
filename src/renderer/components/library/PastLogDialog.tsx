import { useEffect, useRef, useState } from 'react';
import type { NNDDREVideo, PastLogRequest, PastLogResult } from '@shared/types';
import { IpcChannel } from '@shared/types';
import { toUserFriendlyErrorMessage } from '@shared/utils/errorMessage';
import { isPlainKey } from '@renderer/util/keyboard';
import { libraryTitle } from './libraryUtils';

const MAX_COUNTS = [1000, 5000, 10000, 30000, 50000];
const INPUT_CLASS = 'bg-nndd-bg border border-nndd-border rounded px-1 py-0.5 text-nndd-text disabled:opacity-50';

/** `<input type="date">` と `<input type="time">` に入れる、この PC の時刻での文字列 */
function toInputs(d: Date): { date: string; time: string } {
  const p = (n: number): string => String(n).padStart(2, '0');
  return {
    date: `${String(d.getFullYear()).padStart(4, '0')}-${p(d.getMonth() + 1)}-${p(d.getDate())}`,
    time: `${p(d.getHours())}:${p(d.getMinutes())}`
  };
}

/** 指定した日時から過去のコメントを取得し、保存済みのコメントに追記するダイアログ (元: 本家の「過去ログを取得」) */
export function PastLogDialog({ video, onClose }: { video: NNDDREVideo; onClose: () => void }): JSX.Element {
  const [{ date, time }, setWhen] = useState(() => toInputs(new Date()));
  const [maxCount, setMaxCount] = useState(10_000);
  const [running, setRunning] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const [progress, setProgress] = useState('');
  const [result, setResult] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const runningRef = useRef(false);

  const cancel = (): void => {
    void window.nndd.invoke(IpcChannel.LIBRARY_PAST_LOG_CANCEL).catch(() => {});
  };

  useEffect(() => {
    const off = window.nndd.on(IpcChannel.PAST_COMMENT_FETCH_PROGRESS, (msg) => setProgress(String(msg)));
    return () => {
      off();
      if (runningRef.current) cancel();
    };
  }, []);

  const whenMs = new Date(`${date}T${time}`).getTime();

  const fetchLog = async (): Promise<void> => {
    if (runningRef.current || Number.isNaN(whenMs)) return;
    runningRef.current = true;
    setRunning(true);
    setCancelling(false);
    setProgress('');
    setResult(null);
    setError(null);
    const req: PastLogRequest = { id: video.id, whenUnixSec: Math.floor(whenMs / 1000), maxCount };
    try {
      const r = await window.nndd.invoke<PastLogResult>(IpcChannel.LIBRARY_PAST_LOG_FETCH, req);
      if (r.cancelled) setResult('中止しました。保存済みのコメントは変わっていません。');
      else if (r.fetched === 0 && r.incomplete) setError('通信エラーなどで、取得できませんでした。もう一度試してください。');
      else if (r.fetched === 0) setResult('この日時より前のコメントはありませんでした。');
      else {
        const lines = [
          r.added > 0
            ? `${r.fetched.toLocaleString()} 件を取得し、保存していなかった ${r.added.toLocaleString()} 件を追記しました。`
            : `${r.fetched.toLocaleString()} 件を取得しました。すべて保存済みのコメントでした。`
        ];
        const more = r.incomplete || r.fetched >= maxCount;
        if (more && r.oldestUnixSec !== null) {
          // 分より細かい指定はできないので、同じ分のコメントを飛ばさないよう切り上げる
          const next = new Date(Math.ceil(r.oldestUnixSec / 60) * 60_000);
          setWhen(toInputs(next));
          lines.push(`${new Date(r.oldestUnixSec * 1000).toLocaleString('ja-JP')} まで遡りました。続けて「取得」を押すと、さらに古いコメントを取得します。`);
        }
        setResult(lines.join('\n'));
        if (r.incomplete) setError('通信エラーなどで、途中までしか取得できませんでした。');
      }
    } catch (e) {
      setError(toUserFriendlyErrorMessage(e));
    } finally {
      runningRef.current = false;
      setRunning(false);
    }
  };

  const onKeyDown = (e: React.KeyboardEvent): void => {
    if (isPlainKey(e, 'Escape') && !running) onClose();
  };

  return (
    <div className="fixed inset-0 bg-black/60 flex items-center justify-center z-50" onKeyDown={onKeyDown}>
      <div role="dialog" aria-label="過去ログを取得" className="bg-nndd-panel border border-nndd-border rounded shadow-lg p-4 w-[480px] max-w-[90vw] space-y-3 text-xs">
        <div className="text-sm font-bold">過去ログを取得</div>
        <div className="truncate text-nndd-subtext" title={video.videoName}>{libraryTitle(video.videoName)}</div>
        <div className="flex items-center gap-2">
          <span className="w-16 shrink-0">日時</span>
          <input
            autoFocus
            type="date"
            aria-label="日付"
            value={date}
            disabled={running}
            onChange={(e) => setWhen({ date: e.target.value, time })}
            className={INPUT_CLASS}
          />
          <input
            type="time"
            aria-label="時刻"
            value={time}
            disabled={running}
            onChange={(e) => setWhen({ date, time: e.target.value })}
            className={INPUT_CLASS}
          />
          <span>から過去へ</span>
        </div>
        <label className="flex items-center gap-2">
          <span className="w-16 shrink-0">最大件数</span>
          <select value={maxCount} disabled={running} onChange={(e) => setMaxCount(Number(e.target.value))} className={INPUT_CLASS}>
            {MAX_COUNTS.map((n) => <option key={n} value={n}>{n.toLocaleString()}件</option>)}
          </select>
        </label>
        <div className="text-nndd-subtext">
          保存済みのコメントに追記します (今のコメントは消えません)。取得したコメントは、プレイヤーの「過去コメント」タブで見られます。
        </div>
        {running && <div>{cancelling ? '中止しています…' : progress || '動画の情報を取得中…'}</div>}
        {result && <div className="whitespace-pre-line">{result}</div>}
        {error && <div className="text-red-500 dark:text-red-400 break-words">{error}</div>}
        <div className="flex justify-end gap-2">
          <button
            onClick={() => {
              if (!running) return onClose();
              setCancelling(true);
              cancel();
            }}
            disabled={running && cancelling}
            className="px-3 py-1 bg-nndd-border rounded hover:opacity-80 disabled:opacity-50"
          >
            {running ? '中止' : '閉じる'}
          </button>
          <button
            onClick={() => void fetchLog()}
            disabled={running || Number.isNaN(whenMs)}
            className="px-3 py-1 bg-nndd-accent text-white rounded hover:opacity-80 disabled:opacity-50"
          >
            {running ? '取得中…' : '取得'}
          </button>
        </div>
      </div>
    </div>
  );
}
