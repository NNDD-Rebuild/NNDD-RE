/** 動画サムネイルの URL (例: https://nicovideo.cdn.nimg.jp/thumbnails/47204309/47204309.47811041) */
const NUMBERED = /^https:\/\/nicovideo\.cdn\.nimg\.jp\/thumbnails\/\d+\/\d+\.\d+$/;
const NUMBERED_MIDDLE = /^(https:\/\/nicovideo\.cdn\.nimg\.jp\/thumbnails\/\d+\/\d+\.\d+)\.M$/;

/**
 * 小さいサムネイル (130x100) の URL を、中サイズ (320x180) の URL にする。
 * 末尾に番号が無い古い動画には中サイズが無いため、そのまま返す。
 * 番号があっても中サイズが無い動画がまれにあるので、表示側は toSmallThumbnailUrl で戻せるようにしておく。
 */
export function toMiddleThumbnailUrl(url: string): string {
  return NUMBERED.test(url) ? `${url}.M` : url;
}

/** 中サイズの URL なら小さいサイズの URL を、それ以外は null を返す */
export function toSmallThumbnailUrl(url: string): string | null {
  return NUMBERED_MIDDLE.exec(url)?.[1] ?? null;
}
