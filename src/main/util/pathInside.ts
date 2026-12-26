import path from 'node:path';

/**
 * child が parent の配下にあるか (parent 自身は含まない)。
 *
 * 前方一致での比較は、parent がドライブ直下 (`D:\`) のときに区切り文字が重なって一致しない。
 * また相対パスの先頭が `..` かどうかだけでは、「...」で始まるファイル名を親フォルダへの移動と取り違える。
 */
export function isInsideDir(parent: string, child: string): boolean {
  const rel = path.relative(path.resolve(parent), path.resolve(child));
  return rel !== '' && rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel);
}

/** child が parent 自身か、その配下にあるか */
export function isSameOrInsideDir(parent: string, child: string): boolean {
  return path.relative(path.resolve(parent), path.resolve(child)) === '' || isInsideDir(parent, child);
}
