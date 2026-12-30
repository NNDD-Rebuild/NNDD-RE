import fs from 'node:fs';
import { VideoFileSuffix } from '@shared/constants';

/**
 * 動画のサムネイル画像を探す優先順。
 * `.jpg` は「動画を編集」で差し替えた画像 (と旧形式)。取り直すと上書きされる `[ThumbImg].jpeg` より優先し、差し替えを保つ
 */
export function thumbImageCandidates(basePath: string): string[] {
  return [`${basePath}${VideoFileSuffix.THUMB_IMAGE_LEGACY}`, `${basePath}${VideoFileSuffix.THUMB_IMAGE}`];
}

/** @param basePath 拡張子を除いた動画ファイルのパス */
export function findThumbImage(basePath: string): string | null {
  return thumbImageCandidates(basePath).find((p) => fs.existsSync(p)) ?? null;
}
