import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { app, dialog, type BrowserWindow, type MessageBoxOptions } from 'electron';
import { NnddPaths } from '@shared/constants';
import type { SystemFolderStatus } from '@shared/types';
import { getConfigStore } from '../config/ConfigStore';
import { createLogger } from '../util/Logger';
import { isHeadless } from '../util/headless';
import { DB_BACKUP_SUFFIX } from './Database';

/**
 * ライブラリの DB を置く場所 (設定「データベースも動画の保存先に置く」)。
 * 元: 本家 NNDD は、ライブラリのフォルダの直下の system フォルダに置く。
 *
 * - 設定 `systemFolder.dir` が、今使っている DB の場所 (空なら既定の場所)。
 *   `systemFolder.enabled` と `libraryRoot` から決まる「置きたい場所」と違うときは、次の起動で DB を開く前にコピーする。
 *   起動中にコピーすると、再起動までの間の変更が失われるため
 * - コピー元の DB は消さない
 */

const log = createLogger('DbLocation');

/** 本家が system フォルダに作るファイル (library.db を使う前の版も含む) */
const HONKE_FILES = ['library.xml', 'ngList.xml', 'myLists.xml', 'searchItems.xml', 'history.xml'];
/** SQLite が DB の隣に作るファイル */
const DB_SIDE_SUFFIXES = ['-wal', '-shm', '-journal'];
const DIALOG_TITLE = 'NNDD-RE';

/**
 * フォルダにある DB の種類。
 * none: 無い / ours: NNDD-RE のもの / honke: 本家が使っている / unknown: 読めない・別のアプリのもの
 */
type DbKind = 'none' | 'ours' | 'honke' | 'unknown';

export interface DbLocation {
  /** DB のあるフォルダ */
  dir: string;
  /** ネットワーク上の場所か (WAL を使わない) */
  onNetwork: boolean;
  /** 画面が出てから利用者へ知らせること */
  warning: string | null;
  /** 利用者が場所を選び直したとき、動画のフォルダの前の場所と今の場所 (登録されている動画のパスを付け替える) */
  moved: { from: string; to: string } | null;
}

const dbFileOf = (dir: string): string => path.join(dir, NnddPaths.DB_FILE_NAME);
const isSamePath = (a: string, b: string): boolean => path.relative(path.resolve(a), path.resolve(b)) === '';
const messageOf = (e: unknown): string => (e instanceof Error ? e.message : String(e));

export function defaultRootDir(): string {
  return path.join(app.getPath('documents'), NnddPaths.ROOT_DIR_NAME);
}

const defaultDbDir = (): string => path.join(defaultRootDir(), NnddPaths.SYSTEM_DIR_NAME);

/** 動画の保存先 (libraryRoot が空なら既定の場所) */
function videoDirOf(libraryRoot: string): string {
  return libraryRoot || path.join(defaultRootDir(), NnddPaths.LIBRARY_DIR_NAME, NnddPaths.DOWNLOADS_DIR_NAME);
}

const systemDirIn = (videoDir: string): string => path.join(videoDir, NnddPaths.SYSTEM_DIR_NAME);

/** 今使っている DB の場所 */
const currentDir = (): string => getConfigStore().get('systemFolder').dir || defaultDbDir();

/** 設定どおりなら DB があるはずの場所 */
function wantedDir(): string {
  const config = getConfigStore();
  return config.get('systemFolder').enabled ? systemDirIn(videoDirOf(config.get('libraryRoot'))) : defaultDbDir();
}

function setCurrentDir(dir: string): void {
  const config = getConfigStore();
  config.set('systemFolder', {
    ...config.get('systemFolder'),
    dir: isSamePath(dir, defaultDbDir()) ? '' : dir,
    adopt: ''
  });
}

/** これから DB を置くフォルダを調べる。本家のファイルがあれば、DB が NNDD-RE のものでも本家が使っている場所とみなす */
function inspectTarget(dir: string): DbKind {
  return HONKE_FILES.some((name) => fs.existsSync(path.join(dir, name))) ? 'honke' : inspectDb(dir);
}

/**
 * @param own 自分の DB のはずの場所か。書き込みの途中で落ちた跡 (-journal) があると、書き込める形で開かないと元に戻せず、読めない
 */
function inspectDb(dir: string, own = false): DbKind {
  const file = dbFileOf(dir);
  if (!fs.existsSync(file)) return 'none';
  let db: Database.Database | null = null;
  try {
    db = new Database(file, { readonly: !own, fileMustExist: true });
    const tables = new Set(
      (db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table';`).pluck().all() as string[]).map((n) => n.toLowerCase())
    );
    if (tables.has('nnddrevideo')) return 'ours';
    return tables.has('nnddvideo') ? 'honke' : 'unknown';
  } catch (e) {
    log.warn('could not inspect the database:', file, e);
    return 'unknown';
  } finally {
    db?.close();
  }
}

/** ネットワーク上 (NAS など) の場所か。分からなければ false */
function isNetworkDir(dir: string): boolean {
  try {
    if (process.platform === 'win32') {
      // ネットワークドライブ (Z: など) は、実体のパスにすると \\server\share になる
      return path.resolve(dir).startsWith('\\\\') || fs.realpathSync.native(path.parse(path.resolve(dir)).root).startsWith('\\\\');
    }
    if (process.platform === 'linux') {
      // NFS / SMB / SMB2 / CIFS
      return [0x6969, 0x517b, 0xfe534d42, 0xff534d42].includes(fs.statfsSync(dir).type >>> 0);
    }
  } catch (e) {
    log.warn('could not check whether the folder is on a network:', dir, e);
  }
  return false;
}

/** DB の 1 ファイルを開いて調べ、壊れていれば例外を投げる */
function assertHealthy(file: string): void {
  const db = new Database(file, { fileMustExist: true });
  try {
    // 1 つのファイルだけで完結させる
    db.pragma('journal_mode = DELETE');
    const result = db.pragma('quick_check', { simple: true });
    if (result !== 'ok') throw new Error(`データベースが壊れています: ${String(result)}`);
  } finally {
    db.close();
  }
}

/** 今ある DB を、同じフォルダに別名で残す */
function keepAside(file: string): void {
  if (!fs.existsSync(file)) {
    // 本体の無い -wal や -journal が残っていると、新しい DB のものとして読まれる
    for (const suffix of DB_SIDE_SUFFIXES) fs.rmSync(file + suffix, { force: true });
    return;
  }
  const kept = `${file}.${Date.now()}.bak`;
  // 本体に反映されていない分 (-wal など) も、同じ名前の組にして残す
  for (const suffix of [...DB_SIDE_SUFFIXES, '']) {
    if (fs.existsSync(file + suffix)) fs.renameSync(file + suffix, kept + suffix);
  }
  log.info(`kept the previous database: ${kept}`);
}

/** DB を from から to へコピーする。to に DB があれば、別名にして残す */
async function copyDb(from: string, to: string): Promise<void> {
  // コピーの途中で止まっても壊れた DB が残らないよう、手元で作って確かめてから、最後に名前を変える
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'nndd-re-db-'));
  try {
    const staged = path.join(work, NnddPaths.DB_FILE_NAME);
    const src = new Database(dbFileOf(from), { fileMustExist: true });
    try {
      await src.backup(staged);
    } finally {
      src.close();
    }
    assertHealthy(staged);

    fs.mkdirSync(to, { recursive: true });
    const dest = dbFileOf(to);
    const partial = `${dest}.partial`;
    fs.copyFileSync(staged, partial);
    keepAside(dest);
    fs.renameSync(partial, dest);
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
}

/** 置きたい場所が今と違えば移す。移せなければ、今の場所のまま使う理由を返す */
async function moveIfNeeded(): Promise<string | null> {
  const from = currentDir();
  const to = wantedDir();
  if (isSamePath(from, to)) return null;
  const { enabled, adopt } = getConfigStore().get('systemFolder');
  try {
    // 未接続のドライブの場所に、フォルダだけを作ってしまわないようにする
    if (enabled && !fs.existsSync(path.dirname(to))) throw new Error('動画の保存先を開けません。ドライブの接続を確認してください。');
    const kind = inspectTarget(to);
    if (kind === 'honke') throw new Error('この場所は、本家NNDDが使っているため設定できません。');
    if (kind === 'unknown') throw new Error('この場所には、NNDD-RE のものではないデータベースがあります。');
    if (adopt && isSamePath(adopt, to)) {
      if (kind !== 'ours') throw new Error('この場所にあったデータベースが見つかりません。');
      log.info(`using the database already in ${to}`);
    } else if (fs.existsSync(dbFileOf(from))) {
      await copyDb(from, to);
      log.info(`copied the database: ${from} -> ${to}`);
    }
    setCurrentDir(to);
    return null;
  } catch (e) {
    log.error(`could not move the database: ${from} -> ${to}:`, e);
    return `移す先: ${to}\n理由: ${messageOf(e)}\n\n今までの場所のデータベースで起動しました。次に起動したときに、もう一度移します。`;
  }
}

/** 選ばれたフォルダ (動画の保存先か、system フォルダそのもの) から DB の場所を探す */
function findDbDir(picked: string): string | null {
  for (const dir of [systemDirIn(picked), picked]) {
    if (path.basename(dir).toLowerCase() === NnddPaths.SYSTEM_DIR_NAME && inspectDb(dir, true) === 'ours') return dir;
  }
  return null;
}

/** DB が見つからないとき、どうするかを選んでもらう。終了するなら null */
async function askMissingDb(): Promise<Pick<DbLocation, 'moved'> | null> {
  const config = getConfigStore();
  for (;;) {
    const dir = currentDir();
    if (inspectDb(dir, true) === 'ours') return { moved: null };
    log.error('database not found:', dir);
    // 画面を出せないので選べない。空の DB で起動すると、データが消えたように見える
    if (isHeadless) return null;

    const hasDefault = fs.existsSync(dbFileOf(defaultDbDir()));
    const { response } = await dialog.showMessageBox({
      type: 'warning',
      title: DIALOG_TITLE,
      message: 'ライブラリのデータベースを開けません',
      detail:
        `${dbFileOf(dir)}\n\n` +
        'ドライブが接続されているか確認して、「もう一度試す」を押してください。\n' +
        'ドライブ文字が変わったときや、フォルダを移したときは、「場所を選ぶ」で動画の保存先のフォルダを選んでください。\n\n' +
        (hasDefault
          ? '「元の場所のデータで起動」を選ぶと、設定を切り替える前の古いデータで起動し、データベースを動画の保存先に置く設定をオフにします。'
          : '「新しく始める」を選ぶと、空のライブラリで起動し、データベースを動画の保存先に置く設定をオフにします。'),
      buttons: ['もう一度試す', '場所を選ぶ...', hasDefault ? '元の場所のデータで起動' : '新しく始める', '終了'],
      defaultId: 0,
      cancelId: 3,
      noLink: true
    });
    if (response === 3) return null;
    if (response === 2) {
      config.set('systemFolder', { enabled: false, dir: '', adopt: '' });
      return { moved: null };
    }
    if (response === 1) {
      const picked = (await dialog.showOpenDialog({ title: '動画の保存先のフォルダを選ぶ', properties: ['openDirectory'] })).filePaths[0];
      if (!picked) continue;
      const found = findDbDir(picked);
      if (!found) {
        await dialog.showMessageBox({
          type: 'warning',
          title: DIALOG_TITLE,
          message: '選んだフォルダに、NNDD-RE のデータベースがありません',
          detail: picked
        });
        continue;
      }
      // 別の場所へ移す途中でなければ、動画の保存先も一緒に付け替える
      if (isSamePath(dir, wantedDir())) config.set('libraryRoot', path.dirname(found));
      config.set('systemFolder.dir', found);
      return { moved: { from: path.dirname(dir), to: path.dirname(found) } };
    }
  }
}

/** 起動時に、使う DB の場所を決める (必要なら移す)。起動をやめるときは null */
export async function resolveDbLocation(): Promise<DbLocation | null> {
  const checked = getConfigStore().get('systemFolder').dir ? await askMissingDb() : { moved: null };
  if (!checked) return null;
  const warning = await moveIfNeeded();
  const dir = currentDir();
  const onNetwork = !isSamePath(dir, defaultDbDir()) && isNetworkDir(dir);
  log.info('database:', dir, onNetwork ? '(network)' : '');
  return { dir, onNetwork, warning, moved: checked.moved };
}

/** 移行の前の控えから DB を戻す。今の DB は別名で残す */
function restoreBackup(file: string): void {
  const partial = `${file}.partial`;
  try {
    fs.copyFileSync(file + DB_BACKUP_SUFFIX, partial);
    assertHealthy(partial);
    keepAside(file);
    fs.renameSync(partial, file);
  } finally {
    fs.rmSync(partial, { force: true });
  }
}

/**
 * DB を開けなかったとき、どうするかを選んでもらい、選ばれた直し方を行う。
 * @returns もう一度開いてよければ true。起動をやめるなら false
 */
export async function askBrokenDb(dir: string, error: unknown): Promise<boolean> {
  const file = dbFileOf(dir);
  log.error('could not open the database:', file, error);
  // 画面を出せないので選べない。空の DB で起動すると、データが消えたように見える
  if (isHeadless) return false;

  const backupTime = fs.statSync(file + DB_BACKUP_SUFFIX, { throwIfNoEntry: false })?.mtime;
  const { response } = await dialog.showMessageBox({
    type: 'error',
    title: DIALOG_TITLE,
    message: 'ライブラリのデータベースを開けません',
    detail:
      `${file}\n理由: ${messageOf(error)}\n\n` +
      'ほかのアプリが使っているときや、ディスクの空きが無いときは、解消してから「もう一度試す」を押してください。\n\n' +
      (backupTime
        ? `「控えから戻す」を選ぶと、${backupTime.toLocaleString('ja-JP')} に取った控えの内容で起動します。それより後の変更は失われます。\n\n`
        : '') +
      '「新しく始める」を選ぶと、空のライブラリで起動します。動画のファイルは消えません。起動した後に「ライブラリを更新」を押すと、一覧に戻ります。' +
      'マイリストや再生履歴などは戻りません。\n\n' +
      '開けなかったデータベースは、同じフォルダに .bak として残します。',
    buttons: ['もう一度試す', ...(backupTime ? ['控えから戻す'] : []), '新しく始める', '終了'],
    defaultId: 0,
    cancelId: backupTime ? 3 : 2,
    noLink: true
  });
  const action = (backupTime ? ['retry', 'restore', 'new', 'quit'] : ['retry', 'new', 'quit'])[response];
  try {
    if (action === 'restore') restoreBackup(file);
    if (action === 'new') keepAside(file);
  } catch (e) {
    log.error(`could not ${action} the database:`, e);
    await dialog.showMessageBox({
      type: 'error',
      title: DIALOG_TITLE,
      message: action === 'restore' ? '控えから戻せませんでした' : '今のデータベースを別名にできませんでした',
      detail: messageOf(e)
    });
  }
  return action !== 'quit';
}

export function getSystemFolderStatus(): SystemFolderStatus {
  const from = currentDir();
  const to = wantedDir();
  return {
    enabled: getConfigStore().get('systemFolder').enabled,
    currentDir: from,
    pendingDir: isSamePath(from, to) ? null : to
  };
}

/**
 * 動画の保存先を videoDir にしたとき、DB を置いてよいか確かめる (必要なら利用者に尋ねる)。
 * @returns 進めてよければ、そこにある DB をそのまま使うか。やめるなら null
 */
async function confirmDbDir(win: BrowserWindow | null, videoDir: string): Promise<{ adopt: string } | null> {
  const ask = async (options: MessageBoxOptions): Promise<number> => {
    const full = { title: DIALOG_TITLE, noLink: true, ...options };
    return (win ? await dialog.showMessageBox(win, full) : await dialog.showMessageBox(full)).response;
  };
  const dir = systemDirIn(videoDir);
  if (isSamePath(dir, currentDir())) return { adopt: '' };

  const kind = inspectTarget(dir);
  if (kind === 'honke' || kind === 'unknown') {
    await ask({
      type: 'warning',
      message: kind === 'honke' ? '本家NNDDが使っているため設定できません' : 'ほかのデータベースがあるため設定できません',
      detail: `${dir}\n\nデータベースを置くには、別のフォルダを動画の保存先にしてください。`
    });
    return null;
  }
  if (isNetworkDir(videoDir)) {
    const response = await ask({
      type: 'warning',
      message: 'ネットワーク上の場所に、データベースを置きますか?',
      detail:
        `${dir}\n\n` +
        '通信が途切れると、データベースが壊れることがあります。動作も遅くなります。\n' +
        '複数のPCから同時に使うことはできません。必ず1台ずつ使ってください。',
      buttons: ['置く', 'キャンセル'],
      defaultId: 1,
      cancelId: 1
    });
    if (response !== 0) return null;
  }
  if (kind === 'ours') {
    const response = await ask({
      type: 'question',
      message: 'この場所には、NNDD-RE のデータベースがすでにあります',
      detail:
        `${dir}\n\n` +
        '「そこにあるデータを使う」: 再起動後は、その場所のデータに切り替わります。今のデータとは統合されません。今のデータは、今の場所に残ります。' +
        '動画が一覧に出ないときは、「ライブラリを更新」を押してください。\n\n' +
        '「今のデータで置き換える」: 今のデータをコピーします。そこにあったデータは、同じフォルダに .bak として残します。',
      buttons: ['そこにあるデータを使う', '今のデータで置き換える', 'キャンセル'],
      defaultId: 2,
      cancelId: 2
    });
    if (response === 2) return null;
    if (response === 0) return { adopt: dir };
  }
  return { adopt: '' };
}

/** 設定のオン・オフを切り替える (DB は次の起動で移す)。取りやめたら false */
export async function setSystemFolderEnabled(win: BrowserWindow | null, enabled: boolean): Promise<boolean> {
  const config = getConfigStore();
  let adopt = '';
  if (enabled) {
    const videoDir = videoDirOf(config.get('libraryRoot'));
    if (!fs.existsSync(videoDir)) throw new Error('動画の保存先を開けません。ドライブの接続を確認してください');
    const confirmed = await confirmDbDir(win, videoDir);
    if (!confirmed) return false;
    adopt = confirmed.adopt;
  }
  config.set('systemFolder', { ...config.get('systemFolder'), enabled, adopt });
  return true;
}

/** 動画の保存先を変える前に呼ぶ。DB も一緒に移るときは、移せる場所かを確かめる。取りやめるなら false */
export async function prepareVideoDirChange(win: BrowserWindow | null, libraryRoot: string): Promise<boolean> {
  const config = getConfigStore();
  if (!config.get('systemFolder').enabled) return true;
  const confirmed = await confirmDbDir(win, videoDirOf(libraryRoot));
  if (!confirmed) return false;
  config.set('systemFolder.adopt', confirmed.adopt);
  return true;
}
