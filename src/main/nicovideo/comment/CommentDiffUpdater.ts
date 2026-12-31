import path from 'node:path';
import type { NNDDREComment, WatchPageInfo } from '@shared/types';
import { VideoFileSuffix } from '@shared/constants/paths';
import { toNowCommentIds } from '@shared/utils/nowComment';
import { getConfigStore } from '../../config/ConfigStore';
import { createLogger } from '../../util/Logger';
import { LocalFileHandler } from '../video/LocalFileHandler';
import { CommentClient } from './CommentClient';
import { CommentXmlReader } from './CommentXmlReader';
import { canAppendAsComplete, isEasyComment, readCompleteUntil, saveComments } from './CommentXmlStore';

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

    const common = {
      includeEasy,
      comment429RetryWaitSec: config.get('comment429RetryWaitSec') ?? 60,
      refreshWatch: opts.refreshWatch,
      signal: opts.signal,
      onProgress: opts.onProgress
    };
    // かんたんコメントの取得を後から ON にしたときは、保存済みの位置で止めず、最初まで取得する
    const needsAllEasy = includeEasy && existingMain.length > 0 && !existingMain.some(isEasyComment);
    const fresh = await CommentClient.fetchAllComments(watch, {
      ...common,
      includeEasy: includeEasy && !needsAllEasy,
      stopAtUnixSec,
      onIncomplete: () => {
        complete = false;
      }
    });
    let easyComplete = true;
    if (needsAllEasy && !opts.signal?.aborted) {
      const easy = await CommentClient.fetchAllComments(watch, {
        ...common,
        forks: ['easy'],
        onIncomplete: () => {
          easyComplete = false;
        }
      }).catch((e: unknown) => {
        log.warn('easy comment fetch failed (continuing):', e);
        easyComplete = false;
        return [];
      });
      // 途中までの分を保存すると、次からは差分だけになって抜けが残る。保存せず、次の更新で取り直す
      if (easyComplete) fresh.push(...easy);
    }

    if (opts.signal?.aborted) throw new Error('aborted');

    const { added } = saveComments(watch, paths, fresh, { replace: false, complete, includesEasy: includeEasy });
    log.verbose(`comment diff: +${added} (${watch.videoId})`);
    return { added, incomplete: !complete || !easyComplete };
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
