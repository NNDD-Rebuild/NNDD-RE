/**
 * ライブラリのファイル名 (`タイトル - [sm12345].mp4`) に埋め込まれる動画ID。
 * 接頭辞を限定しているのは、`[Owner]` `[ThumbInfo]` 等のサフィックスと区別するため。
 */
const COMMON_PREFIXES = 'sm|nm|so|ss|ax|sd|ca|cd|cw|zb|ze|yo';
const COMMON_ID_BODY = `(?:${COMMON_PREFIXES})\\d+`;
/** 昔の公式動画などに付いていた ID (元: 本家の PathMaker / LibraryUtil が扱う種類)。題名の一部と紛れやすいので、ほかに ID が無いときだけ使う */
const LEGACY_PREFIXES = 'am|fz|ut|fx|ig|na|nl|om|sk|yk|za|zc|zd';
const LEGACY_ID_BODY = `(?:${LEGACY_PREFIXES})\\d+`;
/** 動画IDの接頭辞すべて (正規表現の選択肢) */
export const VIDEO_ID_PREFIXES = `${COMMON_PREFIXES}|${LEGACY_PREFIXES}`;
/** 数字だけの動画ID (チャンネルやコミュニティの動画のスレッドID) */
const NUMERIC_ID_BODY = '\\d{10}';
/** ファイル名に埋め込まれるID。動画IDに加えて、保存した生放送 (lv12345、同じ番組の2本目以降は lv12345-2) も含む */
const FILE_ID_BODY = `(?:${COMMON_ID_BODY}|lv\\d+(?:-\\d+)?)`;

/** 上から順に試す。数字だけの ID は、題名の中の日付などと区別するため「 - [1234567890]」の形に限る */
const BRACKETED_ID_RES = [
  // 「タイトル - [sm12345]」の形。題名の中にも [sm9] などが入っていることがあるので、最後のものを使う
  new RegExp(`^.* - \\[(${FILE_ID_BODY})\\](?=$|[.[])`),
  new RegExp(`\\[(${FILE_ID_BODY})\\]`),
  new RegExp(`\\[(${LEGACY_ID_BODY})\\]`),
  new RegExp(` - \\[(${NUMERIC_ID_BODY})\\](?=$|[.[])`)
];
const COMMON_ID_RE = new RegExp(`^${COMMON_ID_BODY}$`);
const VIDEO_ID_RE = new RegExp(`^(?:${COMMON_ID_BODY}|${LEGACY_ID_BODY}|${NUMERIC_ID_BODY})$`);

/** ファイル名から取り除く「 - [動画ID]」の正規表現 (ブラウザ用のページのスクリプトにも埋め込むため、文字列で持つ) */
export const VIDEO_ID_SUFFIX_PATTERN =
  `\\s*-?\\s*\\[(?:${FILE_ID_BODY}|${LEGACY_ID_BODY})\\]|\\s-\\s\\[${NUMERIC_ID_BODY}\\](?=$|[.[])`;

/**
 * ファイル名中の `[sm12345]` から動画IDを取り出す。無ければ null。
 * パスには extractVideoIdFromPath を使う (フォルダ名の ID を拾ってしまうため)
 */
export function extractBracketedVideoId(name: string): string | null {
  for (const re of BRACKETED_ID_RES) {
    const m = name.match(re);
    if (m) return m[1];
  }
  return null;
}

/** ファイルのパス (区切りは / か \) のファイル名部分から動画IDを取り出す。無ければ null */
export function extractVideoIdFromPath(filePath: string): string | null {
  return extractBracketedVideoId(filePath.split(/[\\/]/).pop() ?? '');
}

/** 文字列全体がライブラリで扱える動画ID (sm12345 等) か */
export function isVideoId(s: string): boolean {
  return VIDEO_ID_RE.test(s);
}

/** 昔の種類か、数字だけの動画ID か */
export function isLegacyVideoId(s: string): boolean {
  return isVideoId(s) && !COMMON_ID_RE.test(s);
}

const VIDEO_ID_IN_TEXT_RE = new RegExp(`(?<![A-Za-z0-9])(${COMMON_ID_BODY})(?![A-Za-z0-9])`);
const LAST_SEGMENT_RE = /(?:^|\/)([a-z]{0,2}\d+)(?=\/?(?:[?#]|$))/;

/** 文字列 (URL やファイル名) に含まれる動画ID。昔の種類と数字だけの ID は、全体か URL の最後の部分のときだけ使う。無ければ null */
export function findVideoIdInText(text: string): string | null {
  const m = text.match(VIDEO_ID_IN_TEXT_RE);
  if (m) return m[1];
  const last = text.match(LAST_SEGMENT_RE)?.[1];
  return last && isVideoId(last) ? last : null;
}

const NICO_HOST_RE = /(?:^|\.)(?:nicovideo\.jp|nico\.ms)$/i;
const VIDEO_ID_IN_URL_RE = new RegExp(VIDEO_ID_IN_TEXT_RE.source, 'i');
const WATCH_ID_RE = new RegExp(`^(?:/watch)?/(${LEGACY_ID_BODY})/?$`, 'i');
const NUMERIC_WATCH_RE = /\/watch\/(\d+)(?!\d)/;

/** ニコニコの動画ページのURL (nicovideo.jp の /watch/ か、短縮URLの nico.ms) か。生放送のURLは含まない */
export function isNicoVideoUrl(text: string): boolean {
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return false;
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return false;
  if (!NICO_HOST_RE.test(url.hostname)) return false;
  const m = url.pathname.match(/^(?:\/watch)?\/([a-z]{0,2}\d+)\/?$/i);
  if (!m || (!isVideoId(m[1].toLowerCase()) && !NUMERIC_WATCH_RE.test(url.pathname))) return false;
  return true;
}

/**
 * 入力から動画IDを取り出す。ID単体、または空白を含まない URL (ドメイン問わず) のパス・クエリ・ハッシュに
 * 動画IDを含むもの (watch / 大百科 / まとめサイト 等) が対象。該当しなければ null。
 * URL の中の昔の種類の ID と数字のみの ID (`/watch/1234567890`) は、誤検出を避けるため nicovideo.jp / nico.ms のみ。
 */
export function extractVideoIdFromInput(input: string): string | null {
  const trimmed = input.trim();
  if (!trimmed) return null;
  const lower = trimmed.toLowerCase();
  if (isVideoId(lower)) return lower;
  if (/\s/.test(trimmed)) return null;

  let url: URL;
  try {
    url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`);
  } catch {
    return null;
  }

  const raw = url.pathname + url.search + url.hash;
  let target: string;
  try {
    target = decodeURIComponent(raw);
  } catch {
    target = raw;
  }
  const m = target.match(VIDEO_ID_IN_URL_RE);
  if (m) return m[1].toLowerCase();
  if (!NICO_HOST_RE.test(url.hostname)) return null;
  return url.pathname.match(WATCH_ID_RE)?.[1].toLowerCase() ?? url.pathname.match(NUMERIC_WATCH_RE)?.[1] ?? null;
}

/** 検索欄の入力から動画IDを取り出す。昔の種類と数字だけの ID は検索語と区別できないため、単体では使わない (URL なら使う) */
export function extractVideoIdFromSearchWord(word: string): string | null {
  return isLegacyVideoId(word.trim().toLowerCase()) ? null : extractVideoIdFromInput(word);
}
