import { useCallback, useEffect, useRef, useState } from 'react';
import {
  IpcChannel,
  COMMENT_COMMAND_MAX_LENGTH,
  PostableFonts,
  PostablePositions,
  PostableSizes,
  parseCommandInput,
  PremiumColors,
  StandardColors,
  VIDEO_COMMENT_MAX_LENGTH,
  type NNDDREComment,
  type PostVideoCommentRequest,
  type PostVideoCommentResult,
  type WatchPageInfo
} from '@shared/types';
import { parseCommentCommand } from '../../util/commentCommands';
import { isPlainKey } from '@renderer/util/keyboard';
import { toUserFriendlyErrorMessage } from '@shared/utils/errorMessage';

/** 一般会員も使える色 (ブラウザ版の入力欄の選択肢と同じ並び) */
export const STANDARD_COLOR_NAMES = ['white', 'red', 'pink', 'orange', 'yellow', 'green', 'cyan', 'blue', 'purple', 'black'] as const;
/** プレミアム会員だけが使える色 (一般会員の UI には出ない) */
export const PREMIUM_COLOR_NAMES = ['white2', 'red2', 'pink2', 'orange2', 'yellow2', 'green2', 'cyan2', 'blue2', 'purple2', 'black2'] as const;

export const hex = (n: number): string => `#${n.toString(16).padStart(6, '0')}`;
const FONT_LABEL: Record<string, string> = { defont: '標準', gothic: 'ゴシック', mincho: '明朝' };
export const ANONYMOUS_KEY = 'nndd.commentPost.anonymous';
export const readAnonymous = (): boolean => {
  try {
    return localStorage.getItem(ANONYMOUS_KEY) !== '0';
  } catch {
    return true;
  }
};
export const POSITION_LABEL: Record<string, string> = { ue: '上', naka: '中', shita: '下' };
export const SIZE_LABEL: Record<string, string> = { big: '大', medium: '中', small: '小' };

/** 直近に確認したログイン状態。投稿欄を出し入れして作り直しても、確認が済むまで入力欄が薄く点滅しないよう引き継ぐ */
let lastLoggedIn: boolean | null = null;

interface Props {
  watch: WatchPageInfo;
  video: HTMLVideoElement | null;
  /** 投稿に成功したとき、画面に即時反映するためのコメントを渡す */
  onPosted: (comment: NNDDREComment) => void;
}

/**
 * 動画のコメント投稿欄。ログインしていないときは入力できない。
 * 色の選択肢は会員種別で変わる (プレミアムカラーはプレミアム会員のみ)。
 */
export function CommentPostBar({ watch, video, onPosted }: Props): JSX.Element {
  const [loggedIn, setLoggedIn] = useState<boolean | null>(lastLoggedIn);
  const [text, setText] = useState('');
  const [color, setColor] = useState('');
  const [size, setSize] = useState('');
  const [position, setPosition] = useState('');
  const [font, setFont] = useState('');
  const [freeCommands, setFreeCommands] = useState('');
  /** 匿名 (184)。ブラウザ版と同じく既定は ON。選択は次回以降も覚える */
  const [anonymous, setAnonymous] = useState(readAnonymous);
  const [showCommands, setShowCommands] = useState(false);
  const [sending, setSending] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const messageTimer = useRef<ReturnType<typeof setTimeout>>();
  const isPremium = watch.viewerIsPremium === true;

  useEffect(() => {
    const check = (): void => {
      window.nndd
        .invoke<boolean>(IpcChannel.AUTH_STATUS)
        .then((v) => {
          lastLoggedIn = v;
          setLoggedIn(v);
        })
        .catch(() => {
          lastLoggedIn = false;
          setLoggedIn(false);
        });
    };
    check();
    window.addEventListener('focus', check);
    return () => window.removeEventListener('focus', check);
  }, []);

  // 会員種別の確認用に、投稿欄を出した時点の状態をログに残す
  useEffect(() => {
    console.info(`[CommentPostBar] video=${watch.videoId} loggedIn=${loggedIn} premium=${isPremium} viewerId=${watch.viewerId ?? 'n/a'}`);
  }, [watch.videoId, loggedIn, isPremium, watch.viewerId]);

  const flash = useCallback((msg: string) => {
    setMessage(msg);
    clearTimeout(messageTimer.current);
    messageTimer.current = setTimeout(() => setMessage(null), 4000);
  }, []);
  useEffect(() => () => clearTimeout(messageTimer.current), []);

  const submit = useCallback(async () => {
    const body = text.trim();
    if (!body || sending) return;
    const commands = [...new Set([color, size, position, font, ...parseCommandInput(freeCommands)].filter(Boolean))];
    const vposMs = Math.round((video?.currentTime ?? 0) * 1000);
    setSending(true);
    // 送信を待つ間も次のコメントを打てるように、先に空にする
    setText('');
    try {
      const req: PostVideoCommentRequest = { body, vposMs, commands, anonymous };
      const res = await window.nndd.invoke<PostVideoCommentResult>(IpcChannel.VIDEO_POST_COMMENT, watch, req);
      const parsed = parseCommentCommand(commands, isPremium);
      onPosted({
        thread: watch.nvCommentParams?.targets.find((t) => t.fork === 'main')?.id ?? '',
        no: res.no,
        vposMs,
        date: Math.floor(Date.now() / 1000),
        mail: (anonymous ? [...commands, '184'] : commands).join(' '),
        // 184 でなければ自分のID (コメント一覧・枠表示で即座に自分のコメントと判別できる)
        userId: anonymous ? '' : (watch.viewerId ?? ''),
        text: body,
        isPremium,
        isAnonymity: anonymous,
        isMine: true,
        isShow: true,
        sizeCommand: parsed.size,
        positionCommand: parsed.position,
        color: parsed.color,
        strokeColor: parsed.strokeColor,
        fork: 'main'
      });
      flash('投稿しました');
    } catch (e) {
      setText((t) => t || body);
      flash(`投稿に失敗しました: ${toUserFriendlyErrorMessage(e)}`);
    } finally {
      setSending(false);
    }
  }, [text, sending, color, size, position, font, freeCommands, anonymous, video, watch, isPremium, onPosted, flash]);

  const disabled = loggedIn !== true;
  const swatch = (name: string): JSX.Element => {
    const rgb = StandardColors[name] ?? PremiumColors[name];
    return (
      <button
        key={name}
        type="button"
        title={name}
        onClick={() => setColor(color === name ? '' : name)}
        className={`w-5 h-5 rounded-sm border ${color === name ? 'border-nndd-accent ring-1 ring-nndd-accent' : 'border-nndd-border'}`}
        style={{ backgroundColor: hex(rgb) }}
      />
    );
  };
  const choice = (value: string, label: string, cur: string, set: (v: string) => void): JSX.Element => (
    <button
      key={value}
      type="button"
      onClick={() => set(cur === value ? '' : value)}
      className={`text-xs px-2 py-0.5 rounded border ${cur === value ? 'border-nndd-accent text-nndd-text' : 'border-nndd-border text-nndd-subtext hover:text-nndd-text'}`}
    >
      {label}
    </button>
  );

  return (
    <div className="relative bg-black/80 text-nndd-text px-2 py-1 flex flex-col gap-1" onDoubleClick={(e) => e.stopPropagation()}>
      {showCommands && !disabled && (
        <div className="absolute left-0 right-0 bottom-full z-20 flex flex-wrap items-center gap-x-3 gap-y-1 bg-black/85 px-2 py-1.5 border-t border-nndd-border">
          <div className="flex items-center gap-1">
            <span className="text-xs text-nndd-subtext">色</span>
            {STANDARD_COLOR_NAMES.map(swatch)}
            {isPremium && PREMIUM_COLOR_NAMES.map(swatch)}
          </div>
          <div className="flex items-center gap-1">
            <span className="text-xs text-nndd-subtext">サイズ</span>
            {PostableSizes.map((v) => choice(v, SIZE_LABEL[v], size, setSize))}
          </div>
          <div className="flex items-center gap-1">
            <span className="text-xs text-nndd-subtext">位置</span>
            {PostablePositions.map((v) => choice(v, POSITION_LABEL[v], position, setPosition))}
          </div>
          <div className="flex items-center gap-1">
            <span className="text-xs text-nndd-subtext">フォント</span>
            {PostableFonts.map((v) => choice(v, FONT_LABEL[v], font, setFont))}
          </div>
          <input
            type="text"
            value={freeCommands}
            maxLength={COMMENT_COMMAND_MAX_LENGTH}
            placeholder="その他のコマンド (例: full ender #ff8800)"
            title="空白区切り。使えるかどうかは会員種別・サーバーの判断による"
            onChange={(e) => setFreeCommands(e.target.value)}
            onKeyDown={(e) => e.stopPropagation()}
            onKeyUp={(e) => e.stopPropagation()}
            className="flex-1 min-w-[10rem] text-xs px-2 py-0.5 rounded bg-nndd-bg border border-nndd-border text-nndd-text"
          />
        </div>
      )}
      <div className="flex items-center gap-2">
        <button
          type="button"
          disabled={disabled}
          onClick={() => setShowCommands((v) => !v)}
          title="色・サイズ・位置"
          className="text-sm px-1.5 py-0.5 rounded border border-nndd-border text-nndd-subtext hover:text-nndd-text disabled:opacity-40"
        >
          🎨
        </button>
        <input
          type="text"
          value={text}
          maxLength={VIDEO_COMMENT_MAX_LENGTH}
          disabled={disabled}
          placeholder={loggedIn === false ? 'コメント投稿にはログインが必要です' : 'コメントを入力 (Enter で投稿)'}
          onChange={(e) => setText(e.target.value)}
          // プレイヤーのショートカット (スペース・矢印など) に奪われないようにする
          onKeyDown={(e) => {
            e.stopPropagation();
            if (isPlainKey(e, 'Enter')) {
              e.preventDefault();
              void submit();
            }
          }}
          onKeyUp={(e) => e.stopPropagation()}
          className="flex-1 min-w-0 text-sm px-2 py-1 rounded bg-nndd-bg border border-nndd-border text-nndd-text disabled:opacity-40"
        />
        <label
          className="flex items-center gap-1 text-xs text-nndd-subtext cursor-pointer select-none hover:text-nndd-text"
          title="外すと投稿者のユーザー情報が公開される形で投稿されます (184 を付けない)"
        >
          <input
            type="checkbox"
            checked={anonymous}
            disabled={disabled}
            onChange={(e) => {
              setAnonymous(e.target.checked);
              try {
                localStorage.setItem(ANONYMOUS_KEY, e.target.checked ? '1' : '0');
              } catch {
                /* 保存できなくても動作には影響しない */
              }
            }}
          />
          184
        </label>
        <span className="text-xs text-nndd-subtext tabular-nums">{[...text].length}/{VIDEO_COMMENT_MAX_LENGTH}</span>
        <button
          type="button"
          disabled={disabled || sending || !text.trim()}
          onClick={() => void submit()}
          className="text-xs px-3 py-1 rounded bg-nndd-accent text-white disabled:opacity-40"
        >
          投稿
        </button>
      </div>
      {message && (
        <div className="absolute right-2 bottom-full mb-1 z-30 max-w-[90%] px-3 py-1 rounded bg-black/85 text-xs text-nndd-text pointer-events-none">{message}</div>
      )}
    </div>
  );
}
