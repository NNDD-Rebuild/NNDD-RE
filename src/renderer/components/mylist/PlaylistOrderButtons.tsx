import { useConfig } from '@renderer/hooks/useConfig';

const BUTTON_CLASS = 'shrink-0 px-2 py-1 bg-nndd-border rounded hover:bg-nndd-accent hover:text-white disabled:opacity-40';

/** プレイリスト画面の、並び順をまとめて変えるボタンと全体リピートの切り替え */
export function PlaylistOrderButtons({
  canReorder,
  canClear,
  onShuffle,
  onReverse,
  onClear
}: {
  /** 絞り込み中は、隠れている動画まで動いてしまうので並べ替えさせない */
  canReorder: boolean;
  canClear: boolean;
  onShuffle: () => void;
  onReverse: () => void;
  onClear: () => void;
}): JSX.Element {
  const [repeatAll, setRepeatAll] = useConfig('player.repeatAll');
  const [, setRepeat] = useConfig('player.repeat');
  return (
    <>
      <button className={BUTTON_CLASS} disabled={!canReorder} onClick={onShuffle} title="並び順をばらばらにして保存">
        🔀 シャッフル
      </button>
      <button className={BUTTON_CLASS} disabled={!canReorder} onClick={onReverse} title="並び順を逆にして保存">
        ⇅ 逆順
      </button>
      <button className={BUTTON_CLASS} disabled={!canClear} onClick={onClear} title="動画をすべて外す">
        クリア
      </button>
      <label
        className="shrink-0 flex items-center gap-1 text-nndd-subtext cursor-pointer select-none"
        title="連続再生で最後まで再生したら、先頭に戻って続ける"
      >
        <input
          type="checkbox"
          checked={repeatAll}
          onChange={(e) => {
            void setRepeatAll(e.target.checked);
            // 1 本だけのリピートが ON のままだと、次の動画へ進まない
            if (e.target.checked) void setRepeat(false);
          }}
          className="accent-nndd-accent"
        />
        全体リピート
      </label>
    </>
  );
}
