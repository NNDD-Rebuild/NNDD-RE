const LIVE_HOST_RE = /(?:^|\.)(?:nicovideo\.jp|nico\.ms)$/i;
const LIVE_ID_RE = /(?<![A-Za-z0-9])(lv\d+)(?![A-Za-z0-9])/i;
const LIVE_WATCH_ID_RE = /\/watch\/((?:lv|co|ch)\d+)(?![A-Za-z0-9])/i;

/**
 * 入力から生放送の番組IDを取り出す。lv 単体、または空白を含まない URL (ドメイン問わず) に lv ID を含むもの、
 * もしくは nicovideo.jp / nico.ms の `/watch/{lv|co|ch}ID` が対象。該当しなければ null。
 */
export function extractLiveIdFromInput(input: string): string | null {
  const trimmed = input.trim();
  if (!trimmed) return null;
  if (/^lv\d+$/i.test(trimmed)) return trimmed.toLowerCase();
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
  const m = target.match(LIVE_ID_RE);
  if (m) return m[1].toLowerCase();
  if (!LIVE_HOST_RE.test(url.hostname)) return null;
  return url.pathname.match(LIVE_WATCH_ID_RE)?.[1].toLowerCase() ?? null;
}

/** 文字列全体が生放送の番組ID (lv12345) か。保存したタイムシフトは動画ID (sm12345 等) と同じ枠で扱われるが、動画APIには存在しない */
export function isLiveProgramId(s: string): boolean {
  return /^lv\d+$/i.test(s);
}

/** ライブラリに保存した生放送のIDか。同じ番組を複数回保存すると、2本目以降は枝番が付く (lv12345-2) */
export function isSavedLiveId(s: string): boolean {
  return /^lv\d+(?:-\d+)?$/i.test(s);
}

/** 保存した生放送のID (lv12345-2) から番組ID (lv12345) を取り出す。生放送のIDでなければそのまま返す */
export function toLiveProgramId(id: string): string {
  return isSavedLiveId(id) ? id.replace(/-\d+$/, '') : id;
}
