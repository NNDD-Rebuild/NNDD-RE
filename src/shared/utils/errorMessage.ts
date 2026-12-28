/** WatchInfoHandler が付与するprefix → ユーザー向け日本語文言 */
const VIDEO_ERROR_MESSAGES: Record<string, string> = {
  VIDEO_DELETED: '動画が削除されているか、存在しません。',
  VIDEO_RESTRICTED: 'この動画を見る権限がありません。非公開・限定公開か、ログインが必要な動画の可能性があります。',
  VIDEO_MAINTENANCE: 'ニコニコ動画がメンテナンス中の可能性があります。時間を置いて再度お試しください。',
  HISTORY_BLOCKED:
    '視聴履歴を残さない設定のため、動画の情報を取得できませんでした。年齢制限や会員限定の動画は、設定で視聴履歴の非表示をオフにすると取得できることがあります。'
};

const JAPANESE = /[ぁ-んァ-ヶ一-龠]/;

function describeHttpStatus(status: number): string {
  if (status === 401) return 'ログインしていないか、ログインの期限が切れています。ログインし直してください';
  if (status === 403) return 'アクセスを拒否されました。ログインしていないか、会員限定などで見る権限がない可能性があります';
  if (status === 404 || status === 410) return '見つかりませんでした。削除されたか、非公開になった可能性があります';
  if (status === 408 || status === 504) return 'サーバーから時間内に応答がありませんでした。時間を置いてからやり直してください';
  if (status === 429) return '短時間にアクセスしすぎたため、制限されています。しばらく待ってからやり直してください';
  if (status >= 500) return 'サーバーで障害が起きているか、メンテナンス中です。時間を置いてからやり直してください';
  return 'サーバーに受け付けてもらえませんでした。入力した内容を確認するか、時間を置いてからやり直してください';
}

const FS_ERROR_MESSAGES: Record<string, string> = {
  ENOSPC: 'ディスクの空き容量が足りません。空きを増やしてからやり直してください',
  EACCES: 'ファイルやフォルダを使う権限がないか、ほかのアプリが使用中です',
  EPERM: 'ファイルやフォルダを使う権限がないか、ほかのアプリが使用中です',
  EBUSY: 'ファイルをほかのアプリが使用中です。閉じてからやり直してください',
  ENOENT: 'ファイルまたはフォルダが見つかりません。移動や削除をしていないか、ドライブが接続されているかを確認してください',
  EROFS: '書き込みできない場所です。別の場所を選んでください',
  EIO: 'ディスクの読み書きに失敗しました。ドライブの接続を確認してください'
};

/**
 * 通信・ファイル操作などの内部メッセージと、その言い換え。上から順に調べる。
 * 言い換えた後の文に再び一致しないようにすること (main と renderer の両方で変換することがある)
 */
const TECHNICAL_ERRORS: [pattern: RegExp, describe: (m: RegExpMatchArray) => string][] = [
  [
    /[(（]?(?:(?:GET|POST|PUT|PATCH|DELETE|HEAD) \S+ failed: )?(?:HTTP |HttpError: |status[=:] ?)(\d{3})\b(?:[ ,]*(?:errorCode[=:] ?)?([A-Z][A-Z0-9_]{2,}))?[^\n)）]*[)）]?/,
    (m) => `${describeHttpStatus(Number(m[1]))} (エラー ${m[1]}${m[2] ? ` ${m[2]}` : ''})`
  ],
  [
    /ETIMEDOUT|ERR_(?:CONNECTION_)?TIMED_OUT|Connect Timeout Error|due to timeout|^timeout$|(?:GET \S+: )?\d+秒間データが届きませんでした/,
    () => 'サーバーから時間内に応答がありませんでした。通信の状態を確認して、やり直してください'
  ],
  [
    /fetch failed|Failed to fetch|net::ERR_\w+|ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ECONNRESET|ENETUNREACH|EHOSTUNREACH|socket hang up/,
    () => 'サーバーに接続できませんでした。ネットワークの接続を確認してください'
  ],
  [
    /\bspawn (.+?) (?:ENOENT|EACCES|EPERM|UNKNOWN)\b/,
    (m) => `プログラムが見つからないか、実行できません (${m[1]})`
  ],
  [
    /\b(ENOSPC|EACCES|EPERM|EBUSY|ENOENT|EROFS|EIO): [^\n]*/,
    (m) => {
      const path = m[0].match(/'([^']+)'/)?.[1];
      return `${FS_ERROR_MESSAGES[m[1]]}${path ? ` (${path})` : ''}`;
    }
  ],
  [
    /Unexpected token[^\n]*|Unexpected end of JSON input|[^\n]*is not valid JSON/,
    () => '受け取ったデータの形式が正しくないため、読み取れませんでした'
  ],
  [/(?:(?:This|The) operation was |^[\w ]*)aborted\.?$/, () => '中止しました']
];

/** エラーの本文を取り出す。IPC 越しの例外に Electron が付ける「Error invoking remote method '…': Error: 」は外す */
export function errorText(error: unknown): string {
  return (error instanceof Error ? error.message : String(error))
    .replace(/^Error invoking remote method '[^']*': /, '')
    .replace(/^(?:\w*Error: )+/, '');
}

/**
 * エラーをユーザー向けの日本語メッセージに変換する。
 * HTTP ステータス・Node.js のエラーコードなどの内部メッセージは、原因と対処に言い換える。
 * 「〇〇の取得に失敗: 」のような日本語の前置きは残す。もともと日本語の説明だけの文は変えない。
 * 言い換えられない英語のメッセージは、問い合わせの手がかりとして詳細に残す。
 */
export function toUserFriendlyErrorMessage(error: unknown): string {
  // HttpError: 404 のように番号が続くものは、名前を外すと番号の意味が分からなくなるので先に調べる
  const raw = error instanceof Error ? error.message : String(error);
  const message = /HttpError: \d{3}/.test(raw) ? raw : errorText(error).replace(/^VIDEO_UNKNOWN_ERROR: /, '');
  for (const [prefix, friendly] of Object.entries(VIDEO_ERROR_MESSAGES)) {
    if (message.startsWith(`${prefix}:`)) return friendly;
  }
  for (const [pattern, describe] of TECHNICAL_ERRORS) {
    const m = message.match(pattern);
    if (!m) continue;
    const at = m.index ?? 0;
    const before = message.slice(0, at).replace(/(?:\w*Error: ?)+$/, '').replace(/[\s:：(（]+$/, '');
    const after = message.slice(at + m[0].length).trim();
    const lead = JAPANESE.test(before) ? `${before}${before.endsWith('。') ? '' : ': '}` : '';
    return `${lead}${describe(m)}${JAPANESE.test(after) ? `\n${after}` : ''}`;
  }
  if (JAPANESE.test(message)) return message;
  const detail = message.trim().slice(0, 200);
  return `予期しないエラーが発生しました${detail ? ` (詳細: ${detail})` : ''}`;
}
