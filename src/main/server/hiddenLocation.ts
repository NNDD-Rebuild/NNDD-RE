import path from 'node:path';
import { isSameOrInsideDir } from '../util/pathInside';

/**
 * 動画の配信を許可していないときに、PC 内のファイルの場所の代わりに返す文字列。
 * 場所にはユーザー名などが含まれるので、保存先より下の部分だけを残す (ブラウザ版や関連アプリが、フォルダ分けの表示に使う)
 */
export function hideLocation(videoDir: string, location: string): string {
  if (!location || /^https?:/i.test(location)) return location;
  return isSameOrInsideDir(videoDir, location)
    ? path.join('ライブラリ', path.relative(videoDir, location))
    : path.basename(location);
}
