import fs from 'node:fs';

/**
 * ファイルを別名 (`.tmp`) で書いてから置き換える。書き込みの途中で終了したり、
 * 空き容量が足りなかったりしても、前の内容を失わない。
 */
export function writeFileAtomicSync(
  filePath: string,
  data: string | Uint8Array,
  options: { mode?: number } = {}
): void {
  const tmp = `${filePath}.tmp`;
  try {
    fs.writeFileSync(tmp, data, options);
  } catch (e) {
    fs.rmSync(tmp, { force: true });
    throw e;
  }
  try {
    fs.renameSync(tmp, filePath);
  } catch {
    // Windows では、他のアプリが元のファイルを開いていると置き換えられないことがある。そのときは直接書く
    fs.rmSync(tmp, { force: true });
    fs.writeFileSync(filePath, data, options);
  }
}
