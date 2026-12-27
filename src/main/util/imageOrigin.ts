import path from 'node:path';
import { NNDD_LOCAL_SCHEME } from '../../shared/constants/paths';

/**
 * 画像キャッシュのファイル名 → 元の URL。
 * 画面にはキャッシュのローカル URL (nndd-re-local://) を渡すが、それを DB やバックアップに残すと、
 * キャッシュが消えたときや別の PC で表示できず、パスに含まれるユーザー名も外へ出てしまう。
 * 保存する前に元の URL へ戻すために使う。
 */
const origins = new Map<string, string>();

/** 画像キャッシュのファイル名 (ImageCache.fileName: 元の URL の SHA-1 + 拡張子)。ライブラリ内の画像と見分ける */
const CACHE_FILE_NAME = /^[0-9a-f]{40}\.[a-z0-9]+$/;

export function rememberImageOrigin(fileName: string, originalUrl: string): void {
  origins.set(fileName, originalUrl);
}

/**
 * DB に保存してよい画像 URL にする。キャッシュのローカル URL なら元の URL に戻し、元の URL が分からなければ空文字にする。
 * ライブラリ内のサムネイルのローカル URL は、消えないのでそのまま残す。
 */
export function toStorableImageUrl(url: string | null | undefined): string {
  if (!url) return '';
  if (!url.startsWith(`${NNDD_LOCAL_SCHEME}:`)) return url;
  try {
    const filePath = new URL(url).searchParams.get('path') ?? '';
    // 別の OS で作られた URL でも名前を取り出せるよう、両方の区切り文字を見る
    const name = path.win32.basename(filePath);
    return CACHE_FILE_NAME.test(name) ? (origins.get(name) ?? '') : url;
  } catch {
    return '';
  }
}

/**
 * 別の PC へ送ってよい画像 URL にする。このPCのファイルを指すもの (ローカル URL・ファイルのパス) は、
 * 別の PC では表示できず、パスに含まれるユーザー名も外へ出てしまうため、空文字にする
 */
export function toPortableImageUrl(url: string | null | undefined): string {
  const stored = toStorableImageUrl(url);
  return /^https?:\/\//i.test(stored) ? stored : '';
}
