import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useVirtualizer } from '@tanstack/react-virtual';
import { IpcChannel, type CommentXmlRow } from '@shared/types';
import { toUserFriendlyErrorMessage } from '@shared/utils/errorMessage';
import { observeVisibleElementRect } from './components/common/virtualizerOptions';
import { useApplyTheme } from './hooks/useApplyTheme';
import { useRemScale } from './hooks/useApplyUiFont';

type Row = CommentXmlRow & { index: number };

const XML_FILTERS = [
  { name: 'コメントファイル', extensions: ['xml'] },
  { name: 'すべてのファイル', extensions: ['*'] }
];

/** 1行の高さ (文字の倍率を掛ける前、px) */
const ROW_HEIGHT = 22;

const pad = (n: number): string => String(n).padStart(2, '0');

/** vpos (1/100秒) を m:ss.cc にする。1時間以上は h:mm:ss.cc、数字でなければそのまま */
function formatVpos(raw: string | undefined): string {
  const n = Number(raw);
  if (!raw || !Number.isFinite(n)) return raw ?? '';
  const v = Math.abs(Math.trunc(n));
  const sec = Math.floor(v / 100);
  const h = Math.floor(sec / 3600);
  const rest = `${pad(sec % 60)}.${pad(v % 100)}`;
  const min = Math.floor((sec % 3600) / 60);
  return `${n < 0 ? '-' : ''}${h > 0 ? `${h}:${pad(min)}` : min}:${rest}`;
}

function formatDate(raw: string | undefined): string {
  const n = Number(raw);
  if (!raw || !Number.isFinite(n)) return raw ?? '';
  const d = new Date(n * 1000);
  if (Number.isNaN(d.getTime())) return raw;
  return `${d.getFullYear()}/${pad(d.getMonth() + 1)}/${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

interface Column {
  key: string;
  label: string;
  /** CSS grid の列幅 */
  width: string;
  /** 並べ替えに使う値 */
  value: (r: Row) => string | number;
  /** 表示 (省略時は value) */
  text?: (r: Row) => string;
}

const attr = (key: string) => (r: Row): string => r.attrs[key] ?? '';
/** 無い・数字でないものは、昇順で先頭に並べる */
const numAttr = (key: string) => (r: Row): number => {
  const n = Number(r.attrs[key] || NaN);
  return Number.isNaN(n) ? -Infinity : n;
};

const COLUMNS: Column[] = [
  { key: 'index', label: '#', width: '4rem', value: (r) => r.index },
  { key: 'thread', label: 'thread', width: '6.5rem', value: numAttr('thread'), text: attr('thread') },
  { key: 'no', label: 'no', width: '4.5rem', value: numAttr('no'), text: attr('no') },
  { key: 'vpos', label: '再生位置', width: '6rem', value: numAttr('vpos'), text: (r) => formatVpos(r.attrs.vpos) },
  { key: 'date', label: '投稿日時', width: '9.5rem', value: numAttr('date'), text: (r) => formatDate(r.attrs.date) },
  { key: 'mail', label: 'コマンド', width: '7rem', value: attr('mail') },
  { key: 'user_id', label: 'ユーザーID', width: '8rem', value: attr('user_id') },
  { key: 'premium', label: 'premium', width: '4.5rem', value: numAttr('premium'), text: attr('premium') },
  { key: 'anonymity', label: '184', width: '3rem', value: numAttr('anonymity'), text: attr('anonymity') },
  { key: 'comment', label: 'コメント', width: 'minmax(16rem, 1fr)', value: (r) => r.text }
];
const GRID_TEMPLATE = COLUMNS.map((c) => c.width).join(' ');

/**
 * コメントファイル (XML) ビューア。保存されている内容を、NGや置き換えを通さずにそのまま一覧で見る。
 * 元: 本家の CommentXmlViewer.mxml
 */
export default function CommentXmlApp(): JSX.Element {
  useApplyTheme();
  const remScale = useRemScale();
  const rowHeight = Math.round(ROW_HEIGHT * remScale);

  const [fileName, setFileName] = useState('');
  const [rows, setRows] = useState<Row[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [filter, setFilter] = useState('');
  const [sort, setSort] = useState<{ key: string; desc: boolean }>({ key: 'index', desc: false });
  const [selectedIndex, setSelectedIndex] = useState<number | null>(null);
  const [dragging, setDragging] = useState(false);

  /** 読み込みごとに増える番号。続けて開いたとき、あとから届いた前の結果を捨てる */
  const loadSeqRef = useRef(0);
  const load = useCallback(async (name: string, read: () => Promise<CommentXmlRow[]>): Promise<void> => {
    const seq = ++loadSeqRef.current;
    setLoading(true);
    setError(null);
    setFileName(name);
    setRows([]);
    setSelectedIndex(null);
    setFilter('');
    try {
      const list = await read();
      if (seq === loadSeqRef.current) setRows(list.map((r, i) => ({ ...r, index: i + 1 })));
    } catch (e) {
      if (seq === loadSeqRef.current) setError(toUserFriendlyErrorMessage(e));
    } finally {
      if (seq === loadSeqRef.current) setLoading(false);
    }
  }, []);

  const openPath = useCallback(
    (filePath: string): Promise<void> =>
      load(filePath.split(/[\\/]/).pop() ?? filePath, () =>
        window.nndd.invoke<CommentXmlRow[]>(IpcChannel.COMMENT_XML_READ, filePath)
      ),
    [load]
  );

  useEffect(() => {
    let shown = false;
    const off = window.nndd.on(IpcChannel.COMMENT_XML_SHOW, (filePath: string) => {
      shown = true;
      void openPath(filePath);
    });
    window.nndd
      .invoke<string | null>(IpcChannel.COMMENT_XML_CURRENT)
      .then((filePath) => {
        if (filePath && !shown) void openPath(filePath);
      })
      .catch((e: unknown) => setError(toUserFriendlyErrorMessage(e)));
    return () => {
      shown = true;
      off();
    };
  }, [openPath]);

  useEffect(() => {
    document.title = fileName ? `${fileName} - コメントファイルの表示` : 'コメントファイルの表示';
  }, [fileName]);

  const browse = async (): Promise<void> => {
    try {
      const selected = await window.nndd.invoke<string | null>(IpcChannel.SYS_CHOOSE_FILE, XML_FILTERS);
      if (selected) await openPath(selected);
    } catch (e) {
      setError(toUserFriendlyErrorMessage(e));
    }
  };

  const handleDrop = (e: React.DragEvent): void => {
    e.preventDefault();
    setDragging(false);
    const file = e.dataTransfer.files[0];
    if (!file) return;
    // 画面からはファイルの場所が分からないため、中身を渡して解析する
    void load(file.name, async () => window.nndd.invoke<CommentXmlRow[]>(IpcChannel.COMMENT_XML_PARSE, await file.text()));
  };

  const visible = useMemo(() => {
    const word = filter.trim().toLowerCase();
    const list = word
      ? rows.filter((r) => r.text.toLowerCase().includes(word) || Object.values(r.attrs).some((v) => v.toLowerCase().includes(word)))
      : [...rows];
    const col = COLUMNS.find((c) => c.key === sort.key) ?? COLUMNS[0];
    const dir = sort.desc ? -1 : 1;
    return list.sort((a, b) => {
      const x = col.value(a);
      const y = col.value(b);
      return x < y ? -dir : x > y ? dir : a.index - b.index;
    });
  }, [rows, filter, sort]);

  const selected = selectedIndex === null ? null : rows[selectedIndex - 1] ?? null;

  const scrollRef = useRef<HTMLDivElement>(null);
  const virtualizer = useVirtualizer<HTMLDivElement, Element>({
    count: visible.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => rowHeight,
    overscan: 20,
    // 見出しの行は一覧の上に置かれ、スクロールしても上端に重なる
    scrollMargin: rowHeight,
    scrollPaddingStart: rowHeight,
    scrollPaddingEnd: scrollRef.current ? scrollRef.current.offsetHeight - scrollRef.current.clientHeight : 0,
    observeElementRect: observeVisibleElementRect
  });
  useEffect(() => virtualizer.measure(), [virtualizer, rowHeight]);

  const move = (delta: number): void => {
    if (visible.length === 0) return;
    const at = visible.findIndex((r) => r.index === selectedIndex);
    const next = at < 0 ? 0 : Math.min(visible.length - 1, Math.max(0, at + delta));
    setSelectedIndex(visible[next].index);
    virtualizer.scrollToIndex(next);
  };

  return (
    <div
      className={`h-screen flex flex-col bg-nndd-bg text-nndd-text ${dragging ? 'outline outline-2 -outline-offset-2 outline-nndd-accent' : ''}`}
      onDragOver={(e) => {
        e.preventDefault();
        setDragging(true);
      }}
      onDragLeave={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDragging(false);
      }}
      onDrop={handleDrop}
    >
      <div className="flex items-center gap-2 px-2 py-1.5 border-b border-nndd-border bg-nndd-panel text-xs">
        <button
          onClick={() => void browse()}
          className="shrink-0 px-3 py-1 bg-nndd-border rounded hover:bg-nndd-accent hover:text-white"
        >
          ファイルを開く...
        </button>
        <span className="flex-1 min-w-0 truncate" title={fileName}>
          {fileName || 'コメントファイル (.xml) をここにドロップしても開けます'}
        </span>
        {rows.length > 0 && (
          <span className="shrink-0 text-nndd-subtext">
            {filter.trim() ? `${visible.length.toLocaleString()} / ` : ''}
            {rows.length.toLocaleString()} 件
          </span>
        )}
        <input
          value={filter}
          onChange={(e) => setFilter(e.target.value)}
          placeholder="絞り込み (本文・ID・コマンドなど)"
          aria-label="絞り込み"
          className="w-56 min-w-0 bg-nndd-bg border border-nndd-border px-2 py-1"
        />
      </div>

      {error && <div className="px-3 py-2 text-xs text-red-500 dark:text-red-400">⚠ {error}</div>}

      <div
        ref={scrollRef}
        role="grid"
        aria-label="コメント"
        tabIndex={0}
        onKeyDown={(e) => {
          if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
          e.preventDefault();
          move(e.key === 'ArrowDown' ? 1 : -1);
        }}
        className="flex-1 min-h-0 overflow-auto text-xs outline-none"
      >
        <div className="min-w-max">
          <div
            role="row"
            className="sticky top-0 z-10 grid bg-nndd-panel border-b border-nndd-border font-semibold"
            style={{ gridTemplateColumns: GRID_TEMPLATE, height: rowHeight }}
          >
            {COLUMNS.map((c) => (
              <button
                key={c.key}
                onClick={() => setSort((s) => ({ key: c.key, desc: s.key === c.key && !s.desc }))}
                className="px-1 text-left truncate hover:opacity-70"
              >
                {c.label}
                {sort.key === c.key ? (sort.desc ? ' ▼' : ' ▲') : ''}
              </button>
            ))}
          </div>
          <div className="relative" style={{ height: virtualizer.getTotalSize() }}>
            {virtualizer.getVirtualItems().map(({ index, start }) => {
              const r = visible[index];
              return (
                <div
                  key={r.index}
                  role="row"
                  onClick={() => setSelectedIndex(r.index)}
                  className={`absolute inset-x-0 grid items-center cursor-pointer border-b border-nndd-border/30 ${
                    r.index === selectedIndex ? 'bg-nndd-accent/30' : 'hover:bg-nndd-border/40'
                  }`}
                  style={{ gridTemplateColumns: GRID_TEMPLATE, height: rowHeight, top: start - rowHeight }}
                >
                  {COLUMNS.map((c) => (
                    <div key={c.key} className="px-1 truncate">
                      {c.text ? c.text(r) : c.value(r)}
                    </div>
                  ))}
                </div>
              );
            })}
          </div>
        </div>
        {visible.length === 0 && (
          <div className="p-4 text-center text-nndd-subtext">
            {loading ? '読み込み中…' : rows.length > 0 ? '一致するコメントがありません' : fileName && !error ? 'コメントがありません' : ''}
          </div>
        )}
      </div>

      <div className="h-40 shrink-0 flex border-t border-nndd-border bg-nndd-panel text-xs select-text cursor-text">
        {selected ? (
          <>
            <div className="w-72 shrink-0 overflow-auto p-2 border-r border-nndd-border font-mono">
              {Object.entries(selected.attrs).map(([k, v]) => (
                <div key={k} className="break-all">
                  <span className="text-nndd-subtext">{k}: </span>
                  {v}
                </div>
              ))}
            </div>
            <div className="flex-1 min-w-0 overflow-auto p-2 whitespace-pre-wrap break-words">{selected.text}</div>
          </>
        ) : (
          <div className="p-2 text-nndd-subtext select-none cursor-default">行を選ぶと、すべての項目と本文を表示します</div>
        )}
      </div>
    </div>
  );
}
