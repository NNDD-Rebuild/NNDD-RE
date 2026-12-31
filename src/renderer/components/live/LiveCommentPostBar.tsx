import { useCallback, useEffect, useRef, useState } from 'react';
import {
  IpcChannel,
  LIVE_COMMENT_MAX_LENGTH,
  PremiumColors,
  StandardColors,
  type LivePostCommentRequest,
  type LivePostCommentResult
} from '@shared/types';
import {
  ANONYMOUS_KEY,
  POSITION_LABEL,
  PREMIUM_COLOR_NAMES,
  SIZE_LABEL,
  STANDARD_COLOR_NAMES,
  hex,
  readAnonymous
} from '../player/CommentPostBar';
import { isPlainKey } from '@renderer/util/keyboard';
import { toUserFriendlyErrorMessage } from '@shared/utils/errorMessage';

interface Props {
  isLoggedIn: boolean;
  /** watchページの user.accountType。premium 以外は色・位置・サイズが制限される */
  accountType: string;
  /** 今映っている映像の vpos (1/100秒) */
  getVpos: () => number;
  /** 投稿を送るとき (本文と、184 だったか)。失敗しても呼ばれる */
  onPosted?: (text: string, anonymous: boolean) => void;
}

/**
 * 生放送のコメント投稿欄。ログインしていないときは入力できない。
 * 一般会員はブラウザ版と同じく、位置は naka のみ・サイズは big なし・プレミアムカラーなし。
 */
export function LiveCommentPostBar({ isLoggedIn, accountType, getVpos, onPosted }: Props): JSX.Element {
  const premium = accountType === 'premium';
  const [text, setText] = useState('');
  const [color, setColor] = useState('');
  const [size, setSize] = useState('');
  const [position, setPosition] = useState('');
  const [showCommands, setShowCommands] = useState(false);
  const [sending, setSending] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [anonymous, setAnonymous] = useState(readAnonymous);
  const messageTimer = useRef<ReturnType<typeof setTimeout>>();
  const sizes = premium ? ['big', 'medium', 'small'] : ['medium', 'small'];
  const positions = premium ? ['ue', 'naka', 'shita'] : ['naka'];

  useEffect(() => {
    console.info(`[LiveCommentPostBar] loggedIn=${isLoggedIn} account=${accountType}`);
  }, [isLoggedIn, accountType]);
  useEffect(() => () => clearTimeout(messageTimer.current), []);

  const flash = useCallback((msg: string) => {
    setMessage(msg);
    clearTimeout(messageTimer.current);
    messageTimer.current = setTimeout(() => setMessage(null), 4000);
  }, []);

  const submit = useCallback(async () => {
    const body = text.trim();
    if (!body || sending) return;
    setSending(true);
    // 送信を待つ間も次のコメントを打てるように、先に空にする
    setText('');
    try {
      const req: LivePostCommentRequest = {
        text: body,
        vpos: getVpos(),
        anonymous,
        color: color || undefined,
        size: size || undefined,
        position: position || undefined
      };
      // 自分のコメントが先に配信側から流れてくることがあるので、応答を待たずに知らせる
      onPosted?.(body, anonymous);
      await window.nndd.invoke<LivePostCommentResult>(IpcChannel.LIVE_POST_COMMENT, req);
      flash('投稿しました');
    } catch (e) {
      setText((t) => t || body);
      flash(`投稿に失敗しました: ${toUserFriendlyErrorMessage(e)}`);
    } finally {
      setSending(false);
    }
  }, [text, sending, getVpos, anonymous, color, size, position, flash, onPosted]);

  const disabled = !isLoggedIn;
  const swatch = (name: string): JSX.Element => (
    <button
      key={name}
      type="button"
      title={name}
      onClick={() => setColor(color === name ? '' : name)}
      className={`w-5 h-5 rounded-sm border ${color === name ? 'border-nndd-accent ring-1 ring-nndd-accent' : 'border-nndd-border'}`}
      style={{ backgroundColor: hex(StandardColors[name] ?? PremiumColors[name]) }}
    />
  );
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
    <div className="relative bg-black/80 text-nndd-text px-2 py-1 flex flex-col gap-1">
      {showCommands && !disabled && (
        <div className="absolute left-0 right-0 bottom-full z-20 flex flex-wrap items-center gap-x-3 gap-y-1 bg-black/85 px-2 py-1.5 border-t border-nndd-border">
          <div className="flex items-center gap-1">
            <span className="text-xs text-nndd-subtext">色</span>
            {STANDARD_COLOR_NAMES.map(swatch)}
            {premium && PREMIUM_COLOR_NAMES.map(swatch)}
          </div>
          <div className="flex items-center gap-1">
            <span className="text-xs text-nndd-subtext">サイズ</span>
            {sizes.map((v) => choice(v, SIZE_LABEL[v], size, setSize))}
          </div>
          {positions.length > 1 && (
            <div className="flex items-center gap-1">
              <span className="text-xs text-nndd-subtext">位置</span>
              {positions.map((v) => choice(v, POSITION_LABEL[v], position, setPosition))}
            </div>
          )}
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
          maxLength={LIVE_COMMENT_MAX_LENGTH}
          disabled={disabled}
          placeholder={disabled ? 'コメント投稿にはログインが必要です' : 'コメントを入力 (Enter で投稿)'}
          onChange={(e) => setText(e.target.value)}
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
        <span className="text-xs text-nndd-subtext tabular-nums">{[...text].length}/{LIVE_COMMENT_MAX_LENGTH}</span>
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
