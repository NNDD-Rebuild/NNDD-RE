import fs from 'node:fs';
import type { NNDDREComment, WatchPageInfo } from '@shared/types';
import { createLogger } from '../../util/Logger';
import { LocalFileHandler } from '../video/LocalFileHandler';
import { CommentXmlReader } from './CommentXmlReader';

const log = createLogger('CommentXmlStore');

type CommentFileKind = 'main' | 'owner';

/** コメントXMLの fork を API と同じ名前に揃える。本家のXMLには fork が無い・数値のものがある */
function normalizeFork(fork: string | undefined, kind: CommentFileKind): string {
  if (!fork) return kind;
  return { '0': 'main', '1': 'owner', '2': 'easy' }[fork] ?? fork;
}

/**
 * 既存のコメントに新しく取得したコメントを加える。
 * main / owner / easy は同じスレッドIDで番号だけが別々に振られるため、fork も含めて同じコメントかを判定する。
 * 両方にあるコメントは、ニコる数などが新しい取得側を残す。
 */
export function mergeComments(
  existing: NNDDREComment[],
  fresh: NNDDREComment[],
  kind: CommentFileKind
): { merged: NNDDREComment[]; added: number } {
  const byKey = new Map<string, NNDDREComment>();
  const keyOf = (c: NNDDREComment): string => `${c.thread}:${normalizeFork(c.fork, kind)}:${c.no}`;
  for (const c of existing) byKey.set(keyOf(c), c);
  const before = byKey.size;
  for (const c of fresh) byKey.set(keyOf(c), c);
  return { merged: [...byKey.values()].sort((a, b) => a.no - b.no), added: byKey.size - before };
}

/** 既存のコメントXMLを読む。中身があるのにコメントXMLとして読めないときは、上書きで失わないよう例外にする */
function readExisting(filePath: string): NNDDREComment[] {
  const comments = CommentXmlReader.readFile(filePath);
  if (comments.length === 0 && fs.existsSync(filePath)) {
    const xml = fs.readFileSync(filePath, 'utf-8');
    if (xml.trim() && !xml.includes('<packet')) {
      throw new Error(`既存のコメントXMLを読めないため、上書きを中止しました: ${filePath}`);
    }
  }
  return comments;
}

function threadIdOf(watch: WatchPageInfo, kind: CommentFileKind): string {
  const id = watch.commentThreads.find((t) => t.fork === kind)?.id;
  return id ?? (kind === 'main' ? watch.commentThreads[0]?.id : undefined) ?? '';
}

/**
 * 取得したコメントを、通常コメントXMLと投稿者コメントXMLに分けて保存する。
 *
 * @param replace true なら既存の内容を置き換える (全件を最後まで取得できたとき)。
 *   false なら既存のコメントを残して追記する (一部しか取得していないとき)。
 *   置き換えの指定でも、取得が0件のファイルは既存の内容を残す
 * @returns 新たに加わったコメント件数 (通常 + 投稿者)。置き換えたファイルは数えない
 */
export function saveComments(
  watch: WatchPageInfo,
  paths: { commentXml: string; ownerXml: string },
  comments: NNDDREComment[],
  opts: { replace: boolean }
): { added: number } {
  let total = 0;
  const save = (filePath: string, fresh: NNDDREComment[], kind: CommentFileKind): void => {
    const threadId = threadIdOf(watch, kind);
    if (!fs.existsSync(filePath) || (opts.replace && fresh.length > 0)) {
      LocalFileHandler.writeCommentXml(filePath, fresh, threadId, watch.videoId, kind);
      if (!opts.replace) total += fresh.length;
      return;
    }
    if (fresh.length === 0) return;
    const { merged, added } = mergeComments(readExisting(filePath), fresh, kind);
    total += added;
    // 増えていなければファイルを触らない
    if (added === 0) return;
    LocalFileHandler.writeCommentXml(filePath, merged, threadId, watch.videoId, kind);
    log.verbose(`merged ${kind} comments: +${added} (${merged.length} total, ${watch.videoId})`);
  };
  save(paths.commentXml, comments.filter((c) => c.fork !== 'owner'), 'main');
  save(paths.ownerXml, comments.filter((c) => c.fork === 'owner'), 'owner');
  return { added: total };
}
