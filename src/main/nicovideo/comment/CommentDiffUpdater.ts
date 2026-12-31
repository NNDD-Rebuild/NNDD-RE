import path from 'node:path';
import type { NNDDREComment, WatchPageInfo } from '@shared/types';
import { VideoFileSuffix } from '@shared/constants/paths';
import { toNowCommentIds } from '@shared/utils/nowComment';
import { getConfigStore } from '../../config/ConfigStore';
import { createLogger } from '../../util/Logger';
import { LocalFileHandler } from '../video/LocalFileHandler';
import { CommentClient } from './CommentClient';
import { CommentXmlReader } from './CommentXmlReader';
import { canAppendAsComplete, readCompleteUntil, saveComments } from './CommentXmlStore';

const log = createLogger('CommentDiffUpdater');

export interface CommentDiffPaths {
  /** 通常コメント XML (`.xml`) */
  commentXml: string;
  /** 投稿者コメント XML (`[Owner].xml`) */
  ownerXml: string;
  /** 今コメの ID 一覧 (`[NowComment].json`) */
  nowJson: string;
}

export interface CommentDiffOptions {
  /** threadKey 期限切れ時に視聴情報を取り直す関数 */
  refreshWatch?: () => Promise<WatchPageInfo>;
  signal?: AbortSignal;
  onProgress?: (msg: string) => void;
}

/**
 * DL済み動画のコメントを差分だけ取得して、ローカルのコメントXMLに追記する。
 *
 * - 今コメ ([NowComment].json) を取り直して上書きする
 * - 既存の通常コメントXMLの最新投稿時刻に届くまで過去へ遡る (設定「全コメントDL」には従わない)
 * - 既存XMLのコメントは (thread, fork, no) で重複排除して残す
 */
export class CommentDiffUpdater {
  /** 通常コメントXMLのパスから、同じ動画の関連ファイルのパスを導く */
  static pathsFromCommentXml(commentXml: string): CommentDiffPaths {
    const base = commentXml.slice(0, commentXml.length - path.extname(commentXml).length);
    return {
      commentXml,
      ownerXml: `${base}${VideoFileSuffix.OWNER_COMMENT_XML}`,
      nowJson: `${base}${VideoFileSuffix.NOW_COMMENT_JSON}`
    };
  }

  /** @returns added: 新たに追記したコメント件数 (通常 + 投稿者)。incomplete: 途中で切れ、一部しか取得できなかった */
  static async update(
    watch: WatchPageInfo,
    paths: CommentDiffPaths,
    opts: CommentDiffOptions = {}
  ): Promise<{ added: number; incomplete: boolean }> {
    const config = getConfigStore();
    const includeEasy = config.get('downloadEasyComments') ?? false;
    const existingMain = CommentXmlReader.readFile(paths.commentXml);
    // 前回の取得が途中で切れていたら、最新のコメントではなく、途切れずそろっている位置まで遡る
    const stopAtUnixSec = readCompleteUntil(paths.commentXml, existingMain) || undefined;
    let complete = true;

    // 今コメは全量取得より先に取る (全量取得は時間がかかり、その間に threadKey が切れうる)
    try {
      const now = await CommentClient.fetchComments(watch);
      LocalFileHandler.writeNowCommentJson(paths.nowJson, toNowCommentIds(now));
    } catch (e) {
      log.warn('now comment fetch failed (continuing):', e);
    }

    const fresh = await CommentClient.fetchAllComments(watch, {
      includeEasy,
      comment429RetryWaitSec: config.get('comment429RetryWaitSec') ?? 60,
      stopAtUnixSec,
      onIncomplete: () => {
        complete = false;
      },
      refreshWatch: opts.refreshWatch,
      signal: opts.signal,
      onProgress: opts.onProgress
    });

    if (opts.signal?.aborted) throw new Error('aborted');

    const { added } = saveComments(watch, paths, fresh, { replace: false, complete, includesEasy: includeEasy });
    log.verbose(`comment diff: +${added} (${watch.videoId})`);
    return { added, incomplete: !complete };
  }

  /**
   * 指定した日時から過去へ遡って取得したコメントを、ローカルのコメントXMLに追記する。
   * 保存済みのコメントは残し、今コメの一覧は変えない
   */
  static appendPastLog(
    watch: WatchPageInfo,
    paths: CommentDiffPaths,
    comments: NNDDREComment[],
    whenUnixSec: number
  ): { added: number } {
    if (comments.length === 0) return { added: 0 };
    return saveComments(watch, paths, comments, {
      replace: false,
      includesEasy: true, // 追記なので、どちらでも保存済みの分は残る
      complete: canAppendAsComplete(paths.commentXml, comments, whenUnixSec)
    });
  }
}
