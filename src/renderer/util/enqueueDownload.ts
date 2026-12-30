import type { DownloadKind, EnqueueResponse } from '@shared/types/download';
import { toUserFriendlyErrorMessage } from '@shared/utils/errorMessage';

/** 同じ内容が登録済みだったときの通知 */
export const ALREADY_QUEUED_MESSAGE = 'すでにDLリストにあります';

/**
 * 動画カードの DL ボタンからダウンロードをキューに積む。
 * kind 省略 (「DL」本体ボタン) は、未DLなら通常DL、DL済みならコメントのみ再取得。
 * 返り値はトースト表示用メッセージ。積めなかったときも例外にせず、その理由を返す。
 */
export async function enqueueDownload(videoId: string, isDownloaded: boolean, kind?: DownloadKind): Promise<string> {
  const audioOnly = kind === 'audio';
  const commentDiff = kind === 'commentDiff';
  const videoOnly = kind === 'video';
  const commentOnly = kind === 'comment' || commentDiff || (!kind && isDownloaded);
  try {
    const r = await window.nndd.invoke<EnqueueResponse>(window.nndd.channels.DOWNLOAD_ENQUEUE, {
      videoId,
      commentOnly,
      commentDiff,
      audioOnly,
      videoOnly
    });
    if (r.alreadyQueued) return ALREADY_QUEUED_MESSAGE;
  } catch (e) {
    return `DLリストに追加できませんでした: ${toUserFriendlyErrorMessage(e)}`;
  }
  if (videoOnly) return '動画のみDLリストに追加しました';
  if (audioOnly) return '音声のみDLリストに追加しました';
  if (commentDiff) return 'コメント差分取得をDLリストに追加しました';
  if (commentOnly) return 'コメントのみDLリストに追加しました';
  return 'DLリストに追加しました';
}

export interface EnqueueManyResult {
  added: number;
  /** すでに登録済みで、追加しなかった件数 */
  already: number;
  failed: number;
  /** 最初の失敗の理由。失敗が無ければ null */
  error: string | null;
}

/** 複数の動画をまとめてキューに積む。途中で追加できない動画があっても、残りの追加を続ける */
export function enqueueMany(videoIds: string[], subDir?: string): Promise<EnqueueManyResult> {
  return enqueueAll(videoIds.map((videoId) => ({ videoId, subDir })));
}

/**
 * ライブラリの動画の取り直し方 (元: 本家のライブラリの「更新:」)
 * - comment: コメントの差分を取得して追記する
 * - exceptVideo: 動画以外 (コメント・サムネイル・動画情報) を取り直す
 * - all: 動画も含めて取り直す
 */
export type LibraryRenewKind = 'comment' | 'exceptVideo' | 'all';

/** ライブラリの動画をまとめて取り直す。保存先とファイル名は今のまま変えない */
export function enqueueRenew(
  videos: { videoId: string; title: string; audioOnly: boolean }[],
  kind: LibraryRenewKind
): Promise<EnqueueManyResult> {
  return enqueueAll(
    videos.map(({ videoId, title, audioOnly }) => ({
      videoId,
      title,
      ...(kind === 'all'
        ? { keepFileName: true, audioOnly }
        : { commentOnly: true, commentDiff: kind === 'comment' })
    }))
  );
}

async function enqueueAll(requests: ({ videoId: string } & Record<string, unknown>)[]): Promise<EnqueueManyResult> {
  const result: EnqueueManyResult = { added: 0, already: 0, failed: 0, error: null };
  for (const request of requests) {
    try {
      const r = await window.nndd.invoke<EnqueueResponse>(window.nndd.channels.DOWNLOAD_ENQUEUE, request);
      if (r.alreadyQueued) result.already++;
      else result.added++;
    } catch (e) {
      result.failed++;
      result.error ??= toUserFriendlyErrorMessage(e);
    }
  }
  return result;
}

/**
 * まとめて追加した結果の通知文。例: 「12件をDLリストに追加しました (3件はすでにDLリストにあります)」
 * @param notes 括弧の中に続けて書く、ほかの補足
 */
export function describeEnqueueMany(r: Pick<EnqueueManyResult, 'added' | 'already'>, notes: string[] = []): string {
  if (r.added === 0 && r.already > 0) {
    const rest = notes.length > 0 ? ` (${notes.join('、')})` : '';
    return `${r.already}件はすでにDLリストにあります${rest}`;
  }
  const all = [...(r.already > 0 ? [`${r.already}件はすでにDLリストにあります`] : []), ...notes];
  return `${r.added}件をDLリストに追加しました${all.length > 0 ? ` (${all.join('、')})` : ''}`;
}

/**
 * DL済みでない動画だけを、まとめてキューに積む。
 * 返り値はトースト表示用のメッセージと、読み終えられるように長く出すときの表示時間
 */
export async function enqueueNotDownloaded(
  videoIds: string[],
  downloadedIds: ReadonlySet<string>,
  subDir?: string
): Promise<{ message: string; durationMs?: number }> {
  const targets = videoIds.filter((id) => !downloadedIds.has(id));
  if (targets.length === 0) return { message: '選択した動画は全てDL済みです' };
  const skipped = videoIds.length - targets.length;
  const r = await enqueueMany(targets, subDir);
  const message = describeEnqueueMany(r, skipped > 0 ? [`DL済み${skipped}件はスキップ`] : []);
  if (r.failed === 0) return { message };
  return { message: `${message}。${r.failed}件は追加できませんでした: ${r.error}`, durationMs: 6000 };
}

/**
 * 生放送のタイムシフトをダウンロードキューに積む。確認ダイアログで了承された場合のみ追加する。
 * 未予約・未視聴だと予約と視聴開始が必要で、視聴開始で視聴期限のカウントが始まり取り消せないため、
 * 了承された場合だけ activateTimeshift を付けて自動で行う。
 * 返り値はトースト表示用メッセージ。取りやめた場合は null
 */
export async function enqueueLiveDownload(
  programId: string,
  title: string,
  thumbnailUrl?: string
): Promise<string | null> {
  const ok = window.confirm(
    `「${title}」のタイムシフトをダウンロードします。\n\n` +
      '未予約・未視聴の場合は、予約と視聴開始を自動で行います。視聴開始すると視聴期限のカウントが始まります (取り消せません)。\n' +
      'よろしいですか？'
  );
  if (!ok) return null;
  const r = await window.nndd.invoke<EnqueueResponse>(window.nndd.channels.DOWNLOAD_ENQUEUE, {
    videoId: programId,
    title,
    activateTimeshift: true,
    thumbnailUrl: thumbnailUrl || undefined
  });
  return r.alreadyQueued ? ALREADY_QUEUED_MESSAGE : 'DLリストに追加しました';
}

/**
 * 放送中の生放送を録画としてキューに積む。番組の終了か、DLリストの「録画停止」まで続く。
 * プレミアム会員で最初から録画できる番組は、開始前に確認ダイアログで選ばせる。
 * 返り値はトースト表示用メッセージ。取りやめた場合は null
 * @param thumbnailUrl 一覧で見えているサムネイル (番組情報から取れない放送中の番組の代わりに使う)
 */
export async function enqueueLiveRecord(programId: string, thumbnailUrl?: string): Promise<string | null> {
  const choice = await window.nndd.invoke<'fromStart' | 'now' | 'cancel'>(window.nndd.channels.LIVE_RECORD_ASK, programId);
  if (choice === 'cancel') return null;
  const item = await window.nndd.invoke<EnqueueResponse>(window.nndd.channels.DOWNLOAD_ENQUEUE, {
    videoId: programId,
    record: true,
    fromStart: choice === 'fromStart',
    thumbnailUrl: thumbnailUrl || undefined
  });
  // 録画中の番組は重ねて登録されず、進行中の録画が返る
  if (choice === 'fromStart' && !item.recordFromStart) {
    throw new Error('すでに録画中のため、最初からの録画を始められません。DLリストで今の録画を停止してから、もう一度お試しください');
  }
  if (item.alreadyQueued) return 'すでに録画中です (DLリストで停止できます)';
  return choice === 'fromStart'
    ? '放送開始からの録画を開始しました (DLリストで停止できます)'
    : '録画を開始しました (DLリストで停止できます)';
}
