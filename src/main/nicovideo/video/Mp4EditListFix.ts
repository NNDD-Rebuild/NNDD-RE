import fs from 'node:fs';
import { createLogger } from '../../util/Logger';

const log = createLogger('Mp4EditListFix');

const CONTAINERS = new Set(['moov', 'trak', 'mdia', 'minf', 'stbl', 'edts']);

interface BoxInfo {
  type: string;
  start: number;
  end: number;
  /** ヘッダ長 (size + type = 8) */
  header: number;
}

function* childBoxes(buf: Buffer, start: number, end: number): Generator<BoxInfo> {
  let pos = start;
  while (pos + 8 <= end) {
    const size = buf.readUInt32BE(pos);
    if (size < 8 || pos + size > end) {
      throw new Error(`不正な box サイズ (offset=${pos}, size=${size})`);
    }
    yield { type: buf.toString('latin1', pos + 4, pos + 8), start: pos, end: pos + size, header: 8 };
    pos += size;
  }
}

function makeBox(type: string, payloads: Buffer[]): Buffer {
  const size = 8 + payloads.reduce((n, b) => n + b.length, 0);
  const head = Buffer.alloc(8);
  head.writeUInt32BE(size, 0);
  head.write(type, 4, 'latin1');
  return Buffer.concat([head, ...payloads]);
}

function findChild(buf: Buffer, parent: BoxInfo, type: string): BoxInfo | undefined {
  for (const c of childBoxes(buf, parent.start + parent.header, parent.end)) {
    if (c.type === type) return c;
  }
  return undefined;
}

/** trak 内の ctts の最小オフセット (負の値がなければ 0 を返す)。ctts が無い/version 0 なら null */
function readMinNegativeCtts(buf: Buffer, trak: BoxInfo): number | null {
  const mdia = findChild(buf, trak, 'mdia');
  const minf = mdia && findChild(buf, mdia, 'minf');
  const stbl = minf && findChild(buf, minf, 'stbl');
  const ctts = stbl && findChild(buf, stbl, 'ctts');
  if (!ctts) return null;
  const version = buf[ctts.start + 8];
  const count = buf.readUInt32BE(ctts.start + 12);
  if (version === 0) return 0;
  let min = 0;
  for (let i = 0; i < count; i++) {
    const off = buf.readInt32BE(ctts.start + 16 + i * 8 + 4);
    if (off < min) min = off;
  }
  return min;
}

interface TrakResult {
  buf: Buffer;
  /** 変換した場合の新しいトラック長 (mvhd タイムスケール) */
  newDuration: number | null;
}

/** これ以下の開始時刻の差 (秒) は、音ずれとして分からないので揃える。B-frame の並べ替えの遅れ (数フレーム) を含む */
const START_DIFF_TOLERANCE_SEC = 0.1;

interface EmptyEdit {
  edts: BoxInfo;
  /** 先頭の空 edit の長さ (mvhd タイムスケール) */
  emptyDuration: number;
  media: { duration: number; mediaTime: number };
}

/** 「先頭の空 edit (media_time=-1) + 本編」の 2 エントリの edit list を読む。それ以外の形なら null */
function readEmptyEdit(buf: Buffer, trak: BoxInfo): EmptyEdit | null {
  const edts = findChild(buf, trak, 'edts');
  const elst = edts && findChild(buf, edts, 'elst');
  if (!edts || !elst || buf.readUInt32BE(elst.start + 12) !== 2) return null;
  const version = buf[elst.start + 8];
  const readEntry = (i: number): { duration: number; mediaTime: number } => {
    const o = elst.start + 16 + i * (version === 1 ? 20 : 12);
    return version === 1
      ? { duration: Number(buf.readBigUInt64BE(o)), mediaTime: Number(buf.readBigInt64BE(o + 8)) }
      : { duration: buf.readUInt32BE(o), mediaTime: buf.readInt32BE(o + 4) };
  };
  const empty = readEntry(0);
  const media = readEntry(1);
  if (empty.mediaTime !== -1 || media.mediaTime < 0) return null;
  return { edts, emptyDuration: empty.duration, media };
}

/**
 * edit list が「先頭の空 edit (media_time=-1) + 本編」の 2 エントリになっている trak を、
 * ffmpeg 出力と同じ「本編のみ 1 エントリ」に直す。
 * ただし他のトラックより遅れて始まる分 (keepEmpty) は、音ずれしないよう空 edit として残す。ctts が version 1 (負オフセット) なら
 * version 0 (非負) にして、減らした分は elst の media_time に載せる。
 */
function rewriteTrak(buf: Buffer, trak: BoxInfo, edit: EmptyEdit | null, keepEmpty: number): TrakResult {
  if (!edit) return { buf: buf.subarray(trak.start, trak.end), newDuration: null };
  const { media } = edit;

  const minCtts = readMinNegativeCtts(buf, trak);
  const shift = minCtts !== null && minCtts < 0 ? -minCtts : 0;

  // 空 edit をそのまま残し、ctts も直さなくてよいなら変更なし
  if (keepEmpty === edit.emptyDuration && shift === 0) {
    return { buf: buf.subarray(trak.start, trak.end), newDuration: null };
  }

  const entries = [{ duration: media.duration, mediaTime: media.mediaTime + shift }];
  if (keepEmpty > 0) entries.unshift({ duration: keepEmpty, mediaTime: -1 });
  const newDuration = keepEmpty + media.duration;
  const newElst = Buffer.alloc(16 + 12 * entries.length);
  newElst.writeUInt32BE(newElst.length, 0);
  newElst.write('elst', 4, 'latin1');
  newElst.writeUInt32BE(entries.length, 12);
  entries.forEach((e, i) => {
    newElst.writeUInt32BE(e.duration, 16 + i * 12);
    newElst.writeInt32BE(e.mediaTime, 20 + i * 12);
    newElst.writeUInt16BE(1, 24 + i * 12);
  });

  const rebuild = (parent: BoxInfo): Buffer => {
    const parts: Buffer[] = [];
    for (const c of childBoxes(buf, parent.start + parent.header, parent.end)) {
      if (parent.type === 'trak' && c.type === 'edts') {
        parts.push(makeBox('edts', [newElst]));
      } else if (parent.type === 'trak' && c.type === 'tkhd') {
        const tk = Buffer.from(buf.subarray(c.start, c.end));
        const durOff = tk[8] === 1 ? 36 : 28;
        if (tk[8] === 1) tk.writeBigUInt64BE(BigInt(newDuration), durOff);
        else tk.writeUInt32BE(newDuration, durOff);
        parts.push(tk);
      } else if (c.type === 'ctts' && shift > 0) {
        const ct = Buffer.from(buf.subarray(c.start, c.end));
        ct[8] = 0;
        const n = ct.readUInt32BE(12);
        for (let i = 0; i < n; i++) {
          const o = 16 + i * 8 + 4;
          ct.writeUInt32BE(ct.readInt32BE(o) + shift, o);
        }
        parts.push(ct);
      } else if (CONTAINERS.has(c.type)) {
        parts.push(rebuild(c));
      } else {
        parts.push(buf.subarray(c.start, c.end));
      }
    }
    return makeBox(parent.type, parts);
  };

  return { buf: rebuild(trak), newDuration };
}

/** moov を作り直して返す。変更が無ければ null */
function rewriteMoov(moovBuf: Buffer): Buffer | null {
  const parts: Buffer[] = [];
  let changed = false;
  const trackDurations: number[] = [];
  let mvhdIndex = -1;
  const top = [...childBoxes(moovBuf, 8, moovBuf.length)];
  const mvhd = top.find((c) => c.type === 'mvhd');
  const timescale = mvhd ? moovBuf.readUInt32BE(mvhd.start + (moovBuf[mvhd.start + 8] === 1 ? 28 : 20)) : 0;
  const edits = new Map(top.filter((c) => c.type === 'trak').map((c) => [c, readEmptyEdit(moovBuf, c)]));
  // 全トラックに共通する分だけを取り除く (トラックごとに取り除くと、開始の差が失われて音ずれする)
  const common = Math.min(...[...edits.values()].map((e) => e?.emptyDuration ?? 0));
  const keepEmptyOf = (e: EmptyEdit | null): number => {
    const diff = (e?.emptyDuration ?? 0) - common;
    return diff > START_DIFF_TOLERANCE_SEC * timescale ? diff : 0;
  };
  for (const c of top) {
    if (c.type === 'trak') {
      const edit = edits.get(c) ?? null;
      const r = rewriteTrak(moovBuf, c, edit, keepEmptyOf(edit));
      if (r.newDuration !== null) changed = true;
      const tkhdStart = findChild(moovBuf, c, 'tkhd');
      if (r.newDuration !== null) {
        trackDurations.push(r.newDuration);
      } else if (tkhdStart) {
        const v = moovBuf[tkhdStart.start + 8];
        trackDurations.push(
          v === 1
            ? Number(moovBuf.readBigUInt64BE(tkhdStart.start + 36))
            : moovBuf.readUInt32BE(tkhdStart.start + 28)
        );
      }
      parts.push(r.buf);
    } else {
      if (c.type === 'mvhd') mvhdIndex = parts.length;
      parts.push(moovBuf.subarray(c.start, c.end));
    }
  }
  if (!changed) return null;
  if (mvhdIndex >= 0 && trackDurations.length > 0) {
    const mv = Buffer.from(parts[mvhdIndex]);
    const maxDur = Math.max(...trackDurations);
    if (mv[8] === 1) mv.writeBigUInt64BE(BigInt(maxDur), 32);
    else mv.writeUInt32BE(maxDur, 24);
    parts[mvhdIndex] = mv;
  }
  return makeBox('moov', parts);
}

/**
 * mediabunny が書いた MP4 の edit list を ffmpeg 出力と同じ形に直す。
 *
 * mediabunny は、トラックの先頭タイムスタンプが正だと「空 edit (media_time=-1) + 本編」の
 * 2 エントリを書き、B-frame の映像では ctts を version 1 (負オフセット) にする。
 * Chromium は読めるが、本家 NNDD (AIR / Flash の NetStream) は再生できない。
 *
 * moov が縮んだ分は直後に free box を置いて埋めるので、ファイル全体のサイズと mdat の
 * 位置は変わらない (stco / co64 の書き換えは不要)。
 * ファイルの更新日時 (atime / mtime) は書き換え前の値に戻す。
 * 失敗しても元ファイルは壊さない (書き込みは moov 部分のみ・最後に 1 回)。
 *
 * @param dryRun true なら書き換えず、補正が必要かだけを返す
 * @returns 書き換えた (dryRun なら書き換えが必要な) 場合 true
 */
export function normalizeMp4EditLists(filePath: string, dryRun = false): boolean {
  const fd = fs.openSync(filePath, dryRun ? 'r' : 'r+');
  try {
    const stat = fs.fstatSync(fd);
    const fileSize = stat.size;
    const head = Buffer.alloc(16);
    let pos = 0;
    while (pos + 8 <= fileSize) {
      fs.readSync(fd, head, 0, 16, pos);
      let size = head.readUInt32BE(0);
      const type = head.toString('latin1', 4, 8);
      if (size === 1) size = Number(head.readBigUInt64BE(8));
      else if (size === 0) size = fileSize - pos;
      if (size < 8) break;
      if (type === 'moov') {
        if (head.readUInt32BE(0) === 1 || size > 256 * 1024 * 1024) {
          log.warn('moov が大きすぎる/64bit サイズのため edit list の補正をスキップ');
          return false;
        }
        const moovBuf = Buffer.alloc(size);
        fs.readSync(fd, moovBuf, 0, size, pos);
        const rewritten = rewriteMoov(moovBuf);
        if (!rewritten) return false;
        if (dryRun) return true;
        const pad = size - rewritten.length;
        if (pad < 0 || (pad > 0 && pad < 8)) {
          log.warn('moov のサイズ差が想定外のため edit list の補正をスキップ', { pad });
          return false;
        }
        const out = pad > 0 ? Buffer.concat([rewritten, makeBox('free', [Buffer.alloc(pad - 8)])]) : rewritten;
        fs.writeSync(fd, out, 0, out.length, pos);
        // 修復でファイルの更新日時が変わらないよう、書き込み前の atime / mtime に戻す
        fs.futimesSync(fd, stat.atime, stat.mtime);
        log.info('edit list を補正しました', { before: size, after: rewritten.length });
        return true;
      }
      pos += size;
    }
    return false;
  } finally {
    fs.closeSync(fd);
  }
}
