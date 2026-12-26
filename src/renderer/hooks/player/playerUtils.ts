import type {
  DomandStreamCandidate,
  NNDDREComment,
  NgUpReplacement,
  OpenPlayerParams,
  WatchPageInfo
} from '@shared/types';
import { filterNowComments, type NowCommentId } from '@shared/utils/nowComment';
import { ensureCommandResolved } from '../../util/commentCommands';

/** プレイヤー起動パラメータ (main の PlayerManager から `nndd:player:init` で届く) */
export type InitParams = OpenPlayerParams;

/** VIDEO_GET_STREAM_URL の戻り値 */
export interface StreamUrlResult {
  contentUrl: string | null;
  isDMS: boolean;
  isHls?: boolean;
  ffplay?: boolean;
  niconico?: boolean;
  error?: string;
}

/** 再生中の動画の識別情報 (履歴・Discord・コメントウィンドウ等で参照) */
export interface PlayInfo {
  videoId: string;
  title: string;
  thumbnailUrl: string;
  /** Discord Rich Presence送信用。nndd-re-local://はDiscordから解決できないため、ImageCache適用前の生URLを別途保持 */
  discordThumbnailUrl?: string;
  isLocal: boolean;
  /**
   * ニコニコ動画の再生か (Discord Rich Presence の送信対象)。ストリーミングと、ライブラリのDL済みファイル
   * (ファイル名に動画ID・保存した生放送の番組IDがあるもの) が true。動画IDの無いローカルファイルとLANライブラリは false。
   */
  isNiconicoVideo?: boolean;
}

/** 次動画のプリロード結果。videoId のみの場合は取得中 */
export interface PreloadEntry {
  videoId: string;
  watchInfo?: WatchPageInfo;
  stream?: StreamUrlResult;
  /** 音声のみの URL か */
  audioOnly: boolean;
  /** 取得を始めた時刻 */
  startedAt: number;
}

/** プリロードした結果を使う期限。配信 URL には有効期限があるため、古いものは取り直す */
const PRELOAD_MAX_AGE_MS = 10 * 60 * 1000;

/** プリロードした結果 (取得中を含む) を、今から開く動画に使えるか */
export function isPreloadUsable(entry: PreloadEntry, audioOnly: boolean): boolean {
  return entry.audioOnly === audioOnly && Date.now() - entry.startedAt < PRELOAD_MAX_AGE_MS;
}

/**
 * 設定の defaultQuality に従って画質候補から初期選択IDを決める。
 * available は qualityLevel (height) 降順ソート済みの前提。
 *   - 'highest': 先頭 (最高画質)
 *   - number: 指定高さ以下で最大のもの。該当なしなら最高画質にフォールバック
 */
export function pickDefaultQualityId(
  available: DomandStreamCandidate[],
  preset: 'highest' | number
): string | null {
  if (available.length === 0) return null;
  if (preset === 'highest') return available[0].id;
  const fit = available.find((v) => (v.height ?? 0) <= preset);
  return (fit ?? available[0]).id;
}

/**
 * 任意の 3 秒ウィンドウ内に同時表示されるコメントを maxCount 件に制限する。
 * スライディングウィンドウ (O(n)) で処理するため 10 万件でも高速。
 * maxCount=0 の場合は全件返す。
 */
export function limitSimultaneousComments(comments: NNDDREComment[], maxCount: number): NNDDREComment[] {
  if (maxCount <= 0 || comments.length === 0) return comments;
  const SHOW_MS = 3000; // NiconiComments デフォルト表示時間に合わせる
  // vposMs 昇順ソート (既にソート済みの場合はほぼコスト 0)
  const sorted = [...comments].sort((a, b) => a.vposMs - b.vposMs);
  const result: NNDDREComment[] = [];
  let winStart = 0; // result 内のウィンドウ先頭インデックス

  for (const c of sorted) {
    // ウィンドウ先頭を進める (表示期限切れコメントを除外)
    while (winStart < result.length && result[winStart].vposMs < c.vposMs - SHOW_MS) {
      winStart++;
    }
    const concurrent = result.length - winStart;
    if (concurrent < maxCount) {
      result.push(c);
    }
  }
  return result;
}

/**
 * ローカル再生時のコメントXML (+ 投稿者コメントXML) を読み込み、表示用のコメント配列を返す。
 * コメントXMLが無い場合は null (コメントを更新しない)。
 */
export async function readLocalComments(
  files: InitParams['localFiles'],
  isLive = false
): Promise<NNDDREComment[] | null> {
  if (!files?.commentXml) return null;
  const cs = await window.nndd.invoke<NNDDREComment[]>(
    window.nndd.channels.COMMENT_READ_LOCAL,
    files.commentXml
  );
  // ownerコメントXML (fork='1') を読んでマージ。@ジャンプ等で全件必要なのでサンプリングしない
  let ownerCs: NNDDREComment[] = [];
  if (files?.ownerCommentXml) {
    ownerCs = await window.nndd
      .invoke<NNDDREComment[]>(window.nndd.channels.COMMENT_READ_LOCAL, files.ownerCommentXml)
      .catch(() => []);
    // fork 属性が無い古いXML (本家NNDD等) でも投稿者コメントとして扱う (ニコスクリプト処理に必要)
    ownerCs = ownerCs.map((c) => (c.fork ? c : { ...c, fork: '1' }));
  }
  // 投稿者フィルター (投稿者コメントXMLの <ngups>)。本文が完全一致するコメントに置換語を付けておき、ON/OFFは描画側で切り替える
  const ngUps = files?.ownerCommentXml
    ? await window.nndd
        .invoke<NgUpReplacement[]>(window.nndd.channels.COMMENT_READ_NGUPS, files.ownerCommentXml)
        .catch(() => [] as NgUpReplacement[])
    : [];
  if (ngUps.length > 0) {
    const map = new Map(ngUps.map((n) => [n.ngWord, n.changeValue]));
    for (const c of cs) {
      const replaced = map.get(c.text);
      if (replaced !== undefined) c.ngUpText = replaced;
    }
  }
  if (files?.nowCommentJson) {
    const ids = await window.nndd.invoke<NowCommentId[]>(
      window.nndd.channels.COMMENT_NOW_IDS_READ,
      files.nowCommentJson
    );
    return [...filterNowComments(cs, ids), ...ownerCs].map(ensureCommandResolved);
  }
  const MAX_COMMENTS = 1000;
  const sorted = [...cs].sort((a, b) => a.vposMs - b.vposMs);
  // 生放送は過去コメ/今コメの区別がないので間引かず全件出す
  const sampled = isLive || sorted.length <= MAX_COMMENTS
    ? sorted
    : Array.from(
        { length: MAX_COMMENTS },
        (_, i) => sorted[Math.floor(i * sorted.length / MAX_COMMENTS)]
      );
  return [...sampled, ...ownerCs].map(ensureCommandResolved);
}
