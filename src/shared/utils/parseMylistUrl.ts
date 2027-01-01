import { RssType, type RssTypeValue } from '../types/mylist';
import { channelUrl, mylistUrl, seriesUrl, userUrl } from './nicoUrl';

export interface ParsedMylistSource {
  type: RssTypeValue;
  id: string;
  /** 保存・表示用に正規化したURL */
  normalizedUrl: string;
}

/**
 * ID/URL文字列からマイリスト種別を自動判定する。
 * 元: Niconicome の InputTextParser.cs
 */
export function parseMylistSource(input: string): ParsedMylistSource | null {
  const trimmed = input.trim();
  if (!trimmed) return null;

  // mylist は user/xxx/mylist/yyy 形式もあるため最優先で判定
  let m = trimmed.match(/mylist\/(\d+)/);
  if (m) {
    return { type: RssType.MY_LIST, id: m[1], normalizedUrl: mylistUrl(m[1]) };
  }

  m = trimmed.match(/series\/(\d+)/);
  if (m) {
    return { type: RssType.SERIES, id: m[1], normalizedUrl: seriesUrl(m[1]) };
  }

  m = trimmed.match(/ch\.nicovideo\.jp\/(?:channel\/)?([a-zA-Z0-9_-]+)/);
  if (m) {
    return { type: RssType.CHANNEL, id: m[1], normalizedUrl: channelUrl(m[1]) };
  }

  m = trimmed.match(/user\/(\d+)/);
  if (m) {
    return { type: RssType.USER_UPLOAD_VIDEO, id: m[1], normalizedUrl: userUrl(m[1]) };
  }

  // ID単体はマイリストとみなす (従来挙動を踏襲)
  if (/^\d+$/.test(trimmed)) {
    return { type: RssType.MY_LIST, id: trimmed, normalizedUrl: mylistUrl(trimmed) };
  }

  return null;
}

/** 同じマイリスト等の登録か。登録した経路によって URL の書き方が違うことがあるので、種別と ID で比べる */
export function isSameMylistSource(
  a: { myListUrl: string; type: RssTypeValue },
  b: { myListUrl: string; type: RssTypeValue }
): boolean {
  if (a.type !== b.type) return false;
  if (a.myListUrl === b.myListUrl) return true;
  const id = extractMylistLikeId(a.myListUrl, a.type);
  return id !== null && extractMylistLikeId(b.myListUrl, b.type) === id;
}

/**
 * 保存済み myListUrl + type から取得用IDを抽出する。
 */
export function extractMylistLikeId(myListUrl: string, type: RssTypeValue): string | null {
  switch (type) {
    case RssType.SERIES:
      return myListUrl.match(/series\/(\d+)/)?.[1] ?? null;
    case RssType.CHANNEL:
      return myListUrl.match(/ch\.nicovideo\.jp\/(?:channel\/)?([a-zA-Z0-9_-]+)/)?.[1] ?? null;
    case RssType.USER_UPLOAD_VIDEO:
      return myListUrl.match(/user\/(\d+)/)?.[1] ?? null;
    default:
      return myListUrl.match(/(?:mylist\/|^)(\d+)/)?.[1] ?? null;
  }
}
