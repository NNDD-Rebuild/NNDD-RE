import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { nativeImage, shell } from 'electron';
import { VideoFileSuffix } from '@shared/constants';
import type { VideoEditRequest } from '@shared/types';
import { isCommentOnlyUri } from '@shared/utils/commentOnly';
import type { LibraryManager } from '../db/LibraryManager';
import { createLogger } from '../util/Logger';
import { isInsideDir } from '../util/pathInside';
import { LibraryScanner } from './LibraryScanner';
import { NICOWARI_MARK } from './NicowariSwf';
import { findThumbImage } from './thumbImage';

const log = createLogger('VideoEditor');

/** 1 つの名前に使える長さ。Windows は文字数、Linux はバイト数で数える */
const MAX_NAME_LENGTH = 255;

const isSamePath = (a: string, b: string): boolean => path.relative(a, b) === '';

/** 大文字小文字を区別しないファイルシステムで、2 つのパスが同じファイルを指しているか */
function isSameEntry(a: string, b: string): boolean {
  try {
    const x = fs.statSync(a);
    const y = fs.statSync(b);
    return x.ino !== 0 && x.ino === y.ino && x.dev === y.dev;
  } catch {
    return false;
  }
}

/** 入力されたタイトルから、拡張子を除いたファイル名を作る。使えない名前なら例外 */
function toBaseName(input: string, videoId: string | null): string {
  const title = input.trim();
  if (!title) throw new Error('ファイル名を入力してください');
  // eslint-disable-next-line no-control-regex
  if (/[\\/:*?"<>|\u0000-\u001f]/.test(title)) throw new Error('ファイル名に使えない文字 (\\ / : * ? " < > |) が含まれています');
  const base = videoId ? `${title} - [${videoId}]` : title;
  if (!videoId && title.endsWith('.')) throw new Error('ファイル名の末尾に「.」は使えません');
  if (LibraryScanner.extractVideoId(base) !== videoId) throw new Error('ファイル名に、別の動画の ID は入れられません');
  return base;
}

/** base を名前の先頭に持つ、その動画の付属ファイル (本体を除く) を探す */
function listAttachedFiles(dir: string, base: string, uri: string): string[] {
  const names = fs
    .readdirSync(dir, { withFileTypes: true })
    .filter((e) => e.isFile())
    .map((e) => e.name);
  const belongsTo = (name: string, b: string): boolean => name.startsWith(`${b}.`) || name.startsWith(`${b}[`);
  const isVideo = (name: string): boolean =>
    !name.includes(NICOWARI_MARK) && LibraryScanner.VIDEO_EXTS.includes(path.extname(name).toLowerCase());
  // 名前に ID が無い動画では、名前の先頭が同じだけの別の動画があり得る。その動画と付属ファイルは対象にしない
  const hasId = LibraryScanner.extractVideoId(base) !== null;
  const others = hasId
    ? []
    : names.filter(isVideo).map((name) => name.replace(/\.[^.]+$/, '')).filter((b) => belongsTo(b, base));
  return names
    .filter((name) => belongsTo(name, base) && (hasId || (!isVideo(name) && !others.some((b) => belongsTo(name, b)))))
    .map((name) => path.join(dir, name))
    .filter((p) => !isSamePath(p, uri));
}

/** まとめて名前を変える。1 つでも失敗したら、変えた分を元に戻して例外にする */
function renameAll(pairs: { from: string; to: string }[]): void {
  const done: { from: string; to: string }[] = [];
  try {
    for (const p of pairs) {
      fs.renameSync(p.from, p.to);
      done.push(p);
    }
  } catch (e) {
    log.warn('rename failed:', e);
    for (const p of done.reverse()) {
      try {
        fs.renameSync(p.to, p.from);
      } catch (e2) {
        log.error('rename rollback failed:', p.to, '->', p.from, e2);
      }
    }
    throw new Error('ファイル名を変更できませんでした。再生中なら閉じてから、もう一度試してください');
  }
}

/** 選ばれた画像を JPEG として読む */
function readThumbAsJpeg(src: string): Buffer {
  const buf = fs.readFileSync(src);
  const image = nativeImage.createFromBuffer(buf);
  if (image.isEmpty()) throw new Error('画像を読み込めませんでした。JPEG か PNG の画像を選んでください');
  return buf[0] === 0xff && buf[1] === 0xd8 ? buf : image.toJPEG(90);
}

/** 作業中だけ使うファイルの名前。スキャンで動画とみなされない拡張子にする */
const tempPathIn = (dir: string): string => path.join(dir, `${randomUUID()}.nndd-tmp`);

/**
 * 動画ファイルを src に差し替える。ライブラリの中のファイルは移し、外のファイルは写す。
 * 今のファイルはごみ箱へ移す。途中で失敗したら、今のファイルを残したまま例外にする
 * @param confirmDelete 今のファイルをごみ箱へ移せないとき、完全に削除してよいかを尋ねる
 */
async function replaceVideoFile(
  library: LibraryManager,
  uri: string,
  src: string,
  confirmDelete: () => Promise<boolean>
): Promise<string> {
  const dest = path.join(path.dirname(uri), path.basename(uri).replace(/\.[^.]+$/, '') + path.extname(src).toLowerCase());
  if (!isSamePath(dest, uri) && fs.existsSync(dest) && !isSamePath(dest, src)) {
    throw new Error(`同じ名前のファイルがすでにあります: ${path.basename(dest)}`);
  }
  const temp = tempPathIn(path.dirname(uri));
  let moved = false;
  try {
    if (isInsideDir(library.videoDir, src)) {
      try {
        await fs.promises.rename(src, temp);
        moved = true;
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'EXDEV') throw e;
      }
    }
    if (!moved) await fs.promises.copyFile(src, temp, fs.constants.COPYFILE_EXCL);
  } catch (e) {
    log.warn('failed to bring the video file:', src, e);
    await fs.promises.rm(temp, { force: true }).catch(() => {});
    throw new Error('選んだ動画ファイルを読み込めませんでした。空き容量と、ほかのアプリで開いていないかを確認してください');
  }
  /** ごみ箱へ移せず、別名にしてある今のファイル */
  let aside: string | null = null;
  let declined = false;
  try {
    const trashed = !fs.existsSync(uri) || (await shell.trashItem(uri).then(() => true, (e: unknown) => {
      log.warn('could not move the video file to the trash:', uri, e);
      return !fs.existsSync(uri);
    }));
    if (!trashed) {
      // ネットワーク上の場所には、ごみ箱が無い。再生中で移せなかっただけなら、名前も変えられないのでここで例外になる
      const other = tempPathIn(path.dirname(uri));
      await fs.promises.rename(uri, other);
      await fs.promises.rename(other, uri);
      declined = !(await confirmDelete());
      if (declined) throw new Error('declined to delete the current video file');
      await fs.promises.rename(uri, other);
      aside = other;
    }
    if (fs.existsSync(dest)) throw new Error(`destination still exists: ${dest}`);
    await fs.promises.rename(temp, dest);
    if (aside) await fs.promises.rm(aside, { force: true }).catch((e) => log.warn('failed to delete the previous file:', aside, e));
    return dest;
  } catch (e) {
    log.warn('failed to replace the video file:', uri, e);
    if (aside && fs.existsSync(aside)) {
      await fs.promises.rename(aside, uri).catch((e2) => log.error('restore failed:', aside, '->', uri, e2));
    }
    if (moved) await fs.promises.rename(temp, src).catch((e2) => log.error('restore failed:', temp, '->', src, e2));
    else await fs.promises.rm(temp, { force: true }).catch(() => {});
    if (declined) throw new Error('動画ファイルの差し替えを取りやめました');
    throw new Error('今の動画ファイルをごみ箱へ移せないため、差し替えられませんでした。再生中なら閉じてから、もう一度試してください');
  }
}

/**
 * ライブラリの動画のファイル名・動画ファイル・サムネイルを変更する
 * @param confirmDelete 差し替える前の動画ファイルをごみ箱へ移せないとき、完全に削除してよいかを尋ねる
 */
export async function editVideo(
  library: LibraryManager,
  req: VideoEditRequest,
  confirmDelete: () => Promise<boolean>
): Promise<void> {
  const video = library.videoDao.getById(req.id);
  if (!video) throw new Error('動画がライブラリにありません。表示を更新してください');
  if (!isInsideDir(library.videoDir, video.uri)) throw new Error('ライブラリの外の動画は編集できません');
  let uri = video.uri;
  const dir = path.dirname(uri);
  const oldBase = path.basename(uri).replace(/\.[^.]+$/, '');
  const videoId = LibraryScanner.extractVideoId(oldBase);

  // --- 先に全部を確かめる (一部だけ変わった状態にしないため) ---
  const newBase = req.title === undefined ? oldBase : toBaseName(req.title, videoId);
  const renames: { from: string; to: string }[] = [];
  if (newBase !== oldBase) {
    if (!fs.existsSync(uri) && !req.videoPath) throw new Error('動画ファイルが見つかりません');
    const files = [...(fs.existsSync(uri) ? [uri] : []), ...listAttachedFiles(dir, oldBase, uri)];
    for (const from of files) {
      const name = newBase + path.basename(from).slice(oldBase.length);
      const length = process.platform === 'win32' ? name.length : Buffer.byteLength(name);
      if (length > MAX_NAME_LENGTH) throw new Error('ファイル名が長すぎます');
      const to = path.join(dir, name);
      if (fs.existsSync(to) && !isSameEntry(from, to)) throw new Error(`同じ名前のファイルがすでにあります: ${name}`);
      renames.push({ from, to });
    }
  }
  const src = req.videoPath && !isSamePath(req.videoPath, uri) ? req.videoPath : null;
  if (src) {
    if (isCommentOnlyUri(uri)) throw new Error('動画ファイルの無い項目には、動画ファイルを指定できません');
    if (!LibraryScanner.VIDEO_EXTS.includes(path.extname(src).toLowerCase())) throw new Error('対応していない形式のファイルです');
    if (!fs.existsSync(src) || !fs.statSync(src).isFile()) throw new Error('選んだ動画ファイルが見つかりません');
    const srcId = LibraryScanner.extractVideoId(path.basename(src));
    if (srcId && srcId !== videoId) throw new Error('選んだファイルは、別の動画のファイルです (名前に別の動画の ID があります)');
  }
  const jpeg = req.thumbPath ? readThumbAsJpeg(req.thumbPath) : null;

  // --- ファイルを変更する。終わったところまでを必ず DB に反映する ---
  const saveLocation = (): void => {
    const thumb = findThumbImage(uri.replace(/\.[^.]+$/, ''));
    library.videoDao.updateLocation(video.id, uri, thumb ?? (/^https?:/.test(video.thumbUrl) ? video.thumbUrl : ''));
  };
  if (renames.length > 0 || newBase !== oldBase) {
    renameAll(renames);
    uri = path.join(dir, newBase + path.extname(uri));
    saveLocation();
    log.info(`renamed: ${video.uri} -> ${uri} (${renames.length} files)`);
  }
  if (src) {
    // 選んだファイルも名前を変えた中に入っていたら、変えた後のパスを使う
    const current = renames.find((r) => isSamePath(r.from, src))?.to ?? src;
    uri = await replaceVideoFile(library, uri, current, confirmDelete);
    saveLocation();
    log.info(`video file replaced: ${current} -> ${uri}`);
  }
  if (jpeg) {
    const dest = `${uri.replace(/\.[^.]+$/, '')}${VideoFileSuffix.THUMB_IMAGE_LEGACY}`;
    try {
      fs.writeFileSync(dest, jpeg);
    } catch (e) {
      log.warn('failed to write the thumbnail:', dest, e);
      throw new Error('サムネイルを保存できませんでした');
    }
    saveLocation();
  }
}
