import type { NNDDREVideo } from '@shared/types';
import { buildLocalUrl } from '@shared/constants';
import { extractBracketedVideoId } from '@shared/utils/videoId';

export type ViewMode = 'tag' | 'folder' | 'commentOnly';
export type LibraryDisplayMode = 'table' | 'grid';
export type SortCol = 'videoName' | 'time' | 'playCount' | 'pubDate' | 'creationDate';
export type SortDir = 'asc' | 'desc';

export interface LanVideo {
  videoId: string;
  filename: string;
  isEconomy: boolean;
}

/** 左ペインで「LANライブラリ」を選択中であることを表す selectedFolder の特別値 */
export const LAN_FOLDER = '__lan__';

/** ローカル動画一覧 (グリッド / テーブル) の各行に渡す操作 */
export interface LibraryItemHandlers {
  onClick: (v: NNDDREVideo, e: React.MouseEvent) => void;
  /** 省略時は再生操作 (ボタン・ダブルクリック・タイトルクリック) を出さない。動画ファイルが無い「コメントのみ」用 */
  onPlay?: (v: NNDDREVideo) => void;
  onDragStart: (e: React.DragEvent, v: NNDDREVideo) => void;
  onContextMenu: (e: React.MouseEvent, v: NNDDREVideo) => void;
  onToggleFavorite: (v: NNDDREVideo) => void;
  onOpenFolder: (v: NNDDREVideo) => void;
  onOpenNiconico: (v: NNDDREVideo) => void;
  onDelete: (v: NNDDREVideo) => void;
}

/** ライブラリ動画名 (`タイトル - [sm12345]`) から動画IDを取り出す。無ければ null */
export function extractVideoId(videoName: string): string | null {
  return extractBracketedVideoId(videoName);
}

/** ファイル名から「 - [動画ID]」と拡張子を除いたタイトル */
export function libraryTitle(fileName: string): string {
  const base = fileName.replace(/\.[^.]+$/, '');
  const id = extractVideoId(base);
  return id ? base.replace(new RegExp(`(?: - )?\\[${id}\\]`), '').trim() : base;
}

/** フォルダのパス (動画ファイルのあるフォルダ) */
export function dirOf(uri: string): string {
  return uri.replace(/[/\\][^/\\]+$/, '');
}

/** path が folder 自身か、その配下か */
export function isSameOrSubFolder(path: string, folder: string): boolean {
  const sep = folder.includes('\\') ? '\\' : '/';
  return path === folder || path.startsWith(folder + sep);
}

/** 差し替えた画像はパスが変わらないことがあるので、URL に番号を付けて読み直させる */
const thumbRevisions = new Map<string, number>();

/** 動画のサムネイルを差し替えたあとに呼ぶ */
export function bumpThumbRevision(uri: string): void {
  thumbRevisions.set(uri, (thumbRevisions.get(uri) ?? 0) + 1);
}

/** サムネイルの候補。`.jpg` は「動画を編集」で差し替えた画像で、使っているときは thumbUrl に入っている */
function thumbUrls(v: NNDDREVideo): string[] {
  const base = v.uri.replace(/\.[^.]+$/, '');
  const paths = [`${base}[ThumbImg].jpeg`, `${base}.jpg`];
  if (v.thumbUrl === paths[1]) paths.reverse();
  const rev = thumbRevisions.get(v.uri);
  return paths.map((p) => buildLocalUrl(p) + (rev ? `&rev=${rev}` : ''));
}

export function thumbPrimaryUrl(v: NNDDREVideo): string {
  return thumbUrls(v)[0];
}

/** サムネイルを読み込めなかったとき、別の形式の画像を1回だけ試し、それも無ければ枠を残して隠す (行の高さを揃えるため) */
export function handleThumbError(e: React.SyntheticEvent<HTMLImageElement>, v: NNDDREVideo): void {
  const img = e.currentTarget;
  const fallback = thumbUrls(v)[1];
  // img.src はブラウザが書き方を直した URL を返し、指定した文字列と一致しないことがある。比べ方を誤ると読み込みを繰り返し続ける
  if (img.getAttribute('src') !== fallback) img.src = fallback;
  else img.style.visibility = 'hidden';
}

export function isAudioOnlyVideo(v: NNDDREVideo): boolean {
  return v.uri.toLowerCase().endsWith('.m4a');
}

export function formatDuration(sec: number): string {
  if (!sec || sec <= 0) return '-';
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = Math.floor(sec % 60);
  if (h > 0) {
    return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  }
  return `${m}:${String(s).padStart(2, '0')}`;
}
