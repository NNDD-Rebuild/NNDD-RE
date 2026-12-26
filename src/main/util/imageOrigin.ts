import path from 'node:path';
import { NNDD_LOCAL_SCHEME } from '../../shared/constants/paths';

/**
 * 画像キャッシュのファイル名 → 元の URL。
 * 画面にはキャッシュのローカル URL (nndd-re-local://) を渡すが、それを DB やバックアップに残すと、
 * キャッシュが消えたときや別の PC で表示できず、パスに含まれるユーザー名も外へ出てしまう。
 * 保存する前に元の URL へ戻すために使う。
 */
const origins = new Map<string, string>();

export function rememberImageOrigin(fileName: string, originalUrl: string): void {
  origins.set(fileName, originalUrl);
}

/**
 * 保存・送信してよい画像 URL にする。キャッシュのローカル URL なら元の URL に戻す。
 * 元の URL が分からないローカル URL は空文字にする
 */
export function toStorableImageUrl(url: string | null | undefined): string {
  if (!url) return '';
  if (!url.startsWith(`${NNDD_LOCAL_SCHEME}:`)) return url;
  try {
    const filePath = new URL(url).searchParams.get('path') ?? '';
    // 別の OS で作られた URL でも名前を取り出せるよう、両方の区切り文字を見る
    return origins.get(path.win32.basename(filePath)) ?? '';
  } catch {
    return '';
  }
}
