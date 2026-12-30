import fs from 'node:fs';
import path from 'node:path';
import type { PlaylistItem } from '@shared/types';
import { buildLocalUrl } from '@shared/constants';
import { extractBracketedVideoId } from '@shared/utils/videoId';
import { isCommentOnlyUri } from '@shared/utils/commentOnly';
import type { LibraryManager } from '../db/LibraryManager';
import { thumbImageCandidates } from './thumbImage';
import { parseM3u, type HonkeM3uEntry } from '../import/honkeParsers';

/** 文字列に含まれる動画ID (前後が英数字のものは除く) */
export const VIDEO_ID_IN_TEXT = /(?<![A-Za-z0-9])((?:sm|nm|so|ss|ax|sd|ca|cd|cw|zb|ze|yo)\d+)(?![A-Za-z0-9])/;

/** これより大きいファイルは m3u ではないとみなす */
const MAX_M3U_BYTES = 10 * 1024 * 1024;

export interface PlaylistEntry {
  videoId: string;
  title: string;
  lengthSec: number;
}

/** m3u の 1 項目から動画IDを取り出す。ファイル名 → 題名の順に「[sm12345]」を探し、無ければ URL などに含まれる ID を使う */
function m3uEntryToPlaylistEntry(e: HonkeM3uEntry): PlaylistEntry | null {
  const base = path.basename(e.path.replace(/\\/g, '/'));
  const videoId = extractBracketedVideoId(base) ?? extractBracketedVideoId(e.title) ?? base.match(VIDEO_ID_IN_TEXT)?.[1];
  if (!videoId) return null;
  return { videoId, title: e.title || base.replace(/\.[^.]+$/, ''), lengthSec: e.lengthSec };
}

/** m3u の中身をプレイリストの項目にする。noId は動画IDを取り出せなかった件数 */
export function m3uToPlaylistEntries(text: string): { entries: PlaylistEntry[]; noId: number } {
  const entries: PlaylistEntry[] = [];
  let noId = 0;
  for (const e of parseM3u(text)) {
    const entry = m3uEntryToPlaylistEntry(e);
    if (entry) entries.push(entry);
    else noId++;
  }
  return { entries, noId };
}

/** ライブラリ動画のサムネを renderer で表示できる URL にする (ライブラリ画面と同じ画像を優先) */
export function localThumbUrl(videoUri: string, thumbUrl: string): string {
  if (/^https?:/.test(thumbUrl)) return thumbUrl;
  const base = videoUri.replace(/\.[^.]+$/, '');
  for (const p of [...thumbImageCandidates(base), thumbUrl]) {
    if (p && fs.existsSync(p)) return buildLocalUrl(p);
  }
  return '';
}

/** 題名の末尾に付く「 - [sm12345]」と、その後ろの拡張子を外す */
function stripIdSuffix(title: string, videoId: string): string {
  const at = title.lastIndexOf(`[${videoId}]`);
  if (at <= 0 || !/^(?:\.\w+)?$/.test(title.slice(at + videoId.length + 2))) return title;
  return title.slice(0, at).replace(/\s*-?\s*$/, '') || title;
}

/** ライブラリにある動画なら題名・サムネイル・長さをライブラリから取り、プレイリストに登録する形にする */
export function toPlaylistVideo(
  library: LibraryManager,
  e: PlaylistEntry
): { videoId: string; title: string; thumbnailUrl: string; lengthSec: number; inLibrary: boolean } {
  const local = library.videoDao.getByKey(e.videoId);
  return {
    videoId: e.videoId,
    // ライブラリの題名はファイル名のことがある
    title: local?.videoName ? stripIdSuffix(local.videoName, e.videoId) : e.title,
    thumbnailUrl: local ? localThumbUrl(local.uri, local.thumbUrl) : '',
    lengthSec: local?.time || e.lengthSec,
    inLibrary: !!local
  };
}

/** UTF-8 として読めなければ Shift_JIS とみなす (古いソフトが書いた m3u のため) */
function decodeM3u(buf: Buffer): string {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(buf);
  } catch {
    return new TextDecoder('shift_jis').decode(buf);
  }
}

/**
 * m3u ファイルを読む。動画IDを 1 件も取り出せなければ例外にする
 * @returns name はファイル名 (拡張子なし)
 */
export function readPlaylistM3u(filePath: string): { name: string; entries: PlaylistEntry[]; noId: number } {
  if (fs.statSync(filePath).size > MAX_M3U_BYTES) throw new Error('ファイルが大きすぎます。m3u ファイルか確認してください');
  const { entries, noId } = m3uToPlaylistEntries(decodeM3u(fs.readFileSync(filePath)));
  if (entries.length === 0) throw new Error('動画IDを取り出せる項目がありません');
  return {
    name: path.basename(filePath).replace(/\.m3u8?$/i, ''),
    entries: entries.map((e) => ({ ...e, title: stripIdSuffix(e.title, e.videoId) })),
    noId
  };
}

/**
 * 本家 NNDD と同じ形の m3u にする: 「パス (無ければ動画ページの URL)」→「#EXTINF:秒,題名 - [動画ID]」の順
 */
export function buildPlaylistM3u(library: LibraryManager, items: PlaylistItem[]): string {
  return items
    .map((it) => {
      const uri = library.videoDao.getByKey(it.videoId)?.uri;
      const target =
        uri && !isCommentOnlyUri(uri) && fs.existsSync(uri) ? uri : `http://www.nicovideo.jp/watch/${it.videoId}`;
      const title = stripIdSuffix(it.title, it.videoId).replace(/[\r\n]+/g, ' ');
      return `${target}\n#EXTINF:${Math.round(it.lengthSec) || 0},${title} - [${it.videoId}]\n`;
    })
    .join('');
}

/** プレイリスト名をファイル名の候補にする (使えない文字は _ にする) */
export function toM3uFileName(name: string): string {
  // eslint-disable-next-line no-control-regex
  const safe = name.replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_').replace(/[. ]+$/, '').trim();
  return `${safe || 'playlist'}.m3u`;
}
