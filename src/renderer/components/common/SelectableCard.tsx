/** 動画カードを、クリックで選択できるようにする枠 (検索・ランキング) */
export function SelectableCard({
  selected,
  onSelect,
  children
}: {
  selected: boolean;
  onSelect: (e: React.MouseEvent) => void;
  children: React.ReactNode;
}): JSX.Element {
  return (
    <div
      className={`rounded cursor-pointer flex flex-col [&>*]:flex-1 ${selected ? 'ring-2 ring-nndd-accent' : ''}`}
      onClick={(e) => {
        // カード内のボタン (再生・DL など) を押しただけで、複数選択が解除されないようにする
        if (!(e.target as Element).closest('button')) onSelect(e);
      }}
    >
      {children}
    </div>
  );
}
