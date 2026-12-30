import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { app } from 'electron';
import type { LiveProgramInfo, NNDDREComment } from '@shared/types';
import { createLogger } from '../../util/Logger';

const log = createLogger('RecordingStore');

export const RECORDING_MANIFEST_FILE = 'recording.json';
const COMMENTS_FILE = 'comments.json';
const INIT_FILE = 'init.mp4';
const SEGMENT_RE = /^\d+\.m4s$/;

/** 録画の途中経過。結合できていない録画を、あとから (アプリの再起動後も) 保存し直すために残す */
export interface RecordingManifest {
  version: 1;
  /** 録画したアプリのデータフォルダ。一時フォルダは開発版などと共用になるため、他の録画に触れないよう区別する */
  owner: string;
  program: LiveProgramInfo;
  programId: string;
  saveDir: string;
  thumbnailUrl: string;
  /** 録画の先頭の時刻 (unix ms) */
  startTimeMs: number;
  /** 録画の終わりの時刻 (unix ms)。以前の版で録画したものには無い */
  endTimeMs?: number;
  /** 録画できた映像の長さ (秒) */
  durationSec: number;
}

export interface RecordedSegments {
  videoInitPath: string;
  videoSegmentPaths: string[];
  audioInitPath: string;
  audioSegmentPaths: string[];
}

/** 録画の中間ファイルを置く場所 (この下に録画ジョブIDごとのフォルダを作る) */
export function recordingTempRoot(): string {
  return path.join(os.tmpdir(), 'nndd-live-dl');
}

async function writeJson(filePath: string, data: unknown): Promise<void> {
  // 書き込み中に終了しても前回の内容が残るよう、別名で書いてから置き換える
  const tmp = `${filePath}.tmp`;
  await fs.promises.writeFile(tmp, JSON.stringify(data), 'utf-8');
  await fs.promises.rename(tmp, filePath);
}

export async function writeManifest(dir: string, manifest: Omit<RecordingManifest, 'version' | 'owner'>): Promise<void> {
  await writeJson(path.join(dir, RECORDING_MANIFEST_FILE), { version: 1, owner: app.getPath('userData'), ...manifest });
}

export async function writeRecordedComments(dir: string, comments: NNDDREComment[]): Promise<void> {
  await writeJson(path.join(dir, COMMENTS_FILE), comments);
}

export function readManifest(dir: string): RecordingManifest | null {
  try {
    const m = JSON.parse(fs.readFileSync(path.join(dir, RECORDING_MANIFEST_FILE), 'utf-8')) as RecordingManifest;
    return m.version === 1 && m.owner === app.getPath('userData') && m.programId && m.program && m.saveDir ? m : null;
  } catch {
    return null;
  }
}

export function readRecordedComments(dir: string): NNDDREComment[] {
  try {
    const list = JSON.parse(fs.readFileSync(path.join(dir, COMMENTS_FILE), 'utf-8')) as NNDDREComment[];
    return Array.isArray(list) ? list : [];
  } catch (e) {
    log.warn('recorded comments are not readable:', e);
    return [];
  }
}

/** セグメント (fMP4) が最後まで書かれているか。書き込み中に終了したものは、箱の長さの合計がファイルの長さと合わない */
function isCompleteMp4(filePath: string): boolean {
  let fd: number | null = null;
  try {
    const size = fs.statSync(filePath).size;
    fd = fs.openSync(filePath, 'r');
    const head = Buffer.alloc(16);
    let pos = 0;
    while (pos < size) {
      const read = fs.readSync(fd, head, 0, 16, pos);
      if (read < 8) return false;
      let boxSize = head.readUInt32BE(0);
      if (boxSize === 1) {
        if (read < 16) return false;
        boxSize = Number(head.readBigUInt64BE(8));
      }
      if (boxSize < 8) return false;
      pos += boxSize;
    }
    return size > 0 && pos === size;
  } catch {
    return false;
  } finally {
    if (fd !== null) fs.closeSync(fd);
  }
}

function listTrack(dir: string): { init: string; segments: string[] } | null {
  const init = path.join(dir, INIT_FILE);
  if (!isCompleteMp4(init)) return null;
  const segments = fs
    .readdirSync(dir)
    .filter((name) => SEGMENT_RE.test(name))
    .sort()
    .map((name) => path.join(dir, name))
    .filter((file) => {
      const ok = isCompleteMp4(file);
      if (!ok) log.warn('incomplete segment skipped:', file);
      return ok;
    });
  return segments.length > 0 ? { init, segments } : null;
}

/** 中間フォルダに残っている録画のセグメント。結合できるだけのものが無ければ null */
export function listRecordedSegments(dir: string): RecordedSegments | null {
  const video = listTrack(path.join(dir, 'video'));
  const audio = video && listTrack(path.join(dir, 'audio'));
  if (!video || !audio) return null;
  return {
    videoInitPath: video.init,
    videoSegmentPaths: video.segments,
    audioInitPath: audio.init,
    audioSegmentPaths: audio.segments
  };
}

/** 結合して保存し直せる録画が残っているか */
export function isRecoverable(dir: string): boolean {
  return readManifest(dir) !== null && listRecordedSegments(dir) !== null;
}

/**
 * 強制終了などで残った一時フォルダを消す (起動時に呼ぶ)。
 * 一時フォルダは別の環境 (開発版など) と共用なので、1 日以上更新が無いものに限る。録画の情報があるものと、
 * keepIds (これから続きを取得する項目) のものは残す
 */
export function cleanupStaleTempDirs(roots: string[], keepIds: ReadonlySet<string>): void {
  const limit = Date.now() - 24 * 60 * 60_000;
  const mtime = (p: string): number => fs.statSync(p).mtimeMs;
  for (const root of roots) {
    let names: string[];
    try {
      names = fs.readdirSync(root);
    } catch {
      continue;
    }
    for (const name of names) {
      if (keepIds.has(name)) continue;
      const dir = path.join(root, name);
      try {
        const children = fs.readdirSync(dir);
        if (children.includes(RECORDING_MANIFEST_FILE)) continue;
        if (Math.max(mtime(dir), ...children.map((c) => mtime(path.join(dir, c)))) > limit) continue;
      } catch {
        continue;
      }
      log.info(`stale temp dir removed: ${dir}`);
      fs.promises.rm(dir, { recursive: true, force: true }).catch((e) => log.warn('cleanup failed:', e));
    }
  }
}

/** 前回までに保存できなかった録画 (アプリの終了・結合の失敗で残ったもの) */
export function findUnsavedRecordings(): Array<{ id: string; manifest: RecordingManifest }> {
  const root = recordingTempRoot();
  let names: string[];
  try {
    names = fs.readdirSync(root);
  } catch {
    return [];
  }
  const out: Array<{ id: string; manifest: RecordingManifest }> = [];
  for (const id of names) {
    const dir = path.join(root, id);
    const manifest = readManifest(dir);
    if (!manifest) continue;
    if (listRecordedSegments(dir)) {
      out.push({ id, manifest });
    } else {
      log.info(`recording without usable segments, removed: ${manifest.programId}`);
      fs.promises.rm(dir, { recursive: true, force: true }).catch((e) => log.warn('cleanup failed:', e));
    }
  }
  return out;
}
