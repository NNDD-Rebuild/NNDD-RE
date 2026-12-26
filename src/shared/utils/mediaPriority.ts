/**
 * 同じ動画IDのファイルが複数あるとき、ライブラリに登録する優先度 (大きいほど優先)。
 * 映像のあるファイル > 音声のみ > .swf の順。
 */
export function mediaFilePriority(filePath: string): number {
  if (/\.swf$/i.test(filePath)) return 0;
  if (/\.(?:m4a|mp3|aac)$/i.test(filePath)) return 1;
  return 2;
}
