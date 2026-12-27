import fs from 'node:fs';

/** Windows で、他のアプリやウイルス対策ソフトが開いている間に出るエラー */
const LOCKED_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);
const RENAME_RETRY_DELAYS_MS = [200, 500, 1000, 2000];

/** ファイルの名前を変える。置き換え先が一時的に開かれているときは、少し待ってやり直す */
export async function renameWithRetry(src: string, dest: string): Promise<void> {
  for (const delayMs of RENAME_RETRY_DELAYS_MS) {
    try {
      return await fs.promises.rename(src, dest);
    } catch (e) {
      if (!LOCKED_CODES.has((e as NodeJS.ErrnoException).code ?? '')) throw e;
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
  }
  return fs.promises.rename(src, dest);
}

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
