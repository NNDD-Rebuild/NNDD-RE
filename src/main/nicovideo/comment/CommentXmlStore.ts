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

/** 通常コメントXMLの中の、かんたんコメントか */
export const isEasyComment = (c: NNDDREComment): boolean => normalizeFork(c.fork, 'main') === 'easy';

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

/**
 * コメントが途切れなくそろっている最後の時刻 (Unix秒)。記録が無ければ、最も新しいコメントまでそろっているとみなす。
 * 取得は新しい方から過去へ遡るため、途中で切れると「最新側だけ」が加わり、保存済みの分との間に穴ができる。
 * 差分取得の打ち切り位置に最新の時刻を使うと、その穴に気付けない
 */
export function readCompleteUntil(filePath: string, existing: NNDDREComment[]): number {
  const newest = existing.reduce((m, c) => Math.max(m, c.date), 0);
  const mark = readMark(filePath);
  return mark === undefined ? newest : Math.min(mark, newest);
}

/**
 * 直近だけ取得したコメントが、保存済みのコメントに途切れなくつながるか。
 * 保存済みのコメントが無ければ、つなぐ相手が無いので true。
 * チャンネル動画などは main のスレッドが複数あり、コメントの少ないスレッドだけがつながることがあるため、スレッドごとに確かめる
 */
export function connectsToSaved(filePath: string, fresh: NNDDREComment[]): boolean {
  const existing = CommentXmlReader.readFile(filePath);
  if (existing.length === 0) return true;
  const completeUntil = readCompleteUntil(filePath, existing);
  const mainThreads = new Map<string, { newestSaved: number; oldestFresh: number }>();
  for (const c of existing) {
    if (normalizeFork(c.fork, 'main') !== 'main') continue;
    const t = mainThreads.get(c.thread);
    if (t) t.newestSaved = Math.max(t.newestSaved, c.date);
    else mainThreads.set(c.thread, { newestSaved: c.date, oldestFresh: Infinity });
  }
  for (const c of fresh) {
    if (c.fork !== 'main') continue;
    const t = mainThreads.get(c.thread);
    if (t) t.oldestFresh = Math.min(t.oldestFresh, c.date);
  }
  return mainThreads.size > 0 && [...mainThreads.values()].every((t) => t.oldestFresh <= Math.min(completeUntil, t.newestSaved));
}

/**
 * 指定した日時から遡って取得したコメントを加えたあと、最も新しいコメントまで途切れなくそろうか。
 * 保存済みの最新より前の日時から取得したときは、それより新しい側の抜けが残っていることがあるので false
 */
export function canAppendAsComplete(filePath: string, fresh: NNDDREComment[], whenUnixSec: number): boolean {
  const newest = CommentXmlReader.readFile(filePath).reduce((m, c) => Math.max(m, c.date), 0);
  return whenUnixSec >= newest && connectsToSaved(filePath, fresh);
}

function readMark(filePath: string): number | undefined {
  if (!fs.existsSync(filePath)) return undefined;
  const m = /<!--NNDDRE-CompleteUntil=(\d+)-->/.exec(fs.readFileSync(filePath, 'utf-8'));
  return m ? Number(m[1]) : undefined;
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
 * @param includesEasy 取得にかんたんコメントを含むか。含まなければ、置き換えの指定でも保存済みのかんたんコメントは残す
 * @param complete 取得した範囲が、保存済みのコメントに途切れなくつながっているか。
 *   false のときは抜けがありうる位置を XML に記録し、次の差分取得でそこまで遡る
 * @returns 新たに加わったコメント件数 (通常 + 投稿者)。置き換えたファイルは数えない
 */
export function saveComments(
  watch: WatchPageInfo,
  paths: { commentXml: string; ownerXml: string },
  comments: NNDDREComment[],
  opts: { replace: boolean; complete: boolean; includesEasy: boolean }
): { added: number } {
  let total = 0;
  const save = (filePath: string, fresh: NNDDREComment[], kind: CommentFileKind): void => {
    const threadId = threadIdOf(watch, kind);
    if (!fs.existsSync(filePath) || (opts.replace && fresh.length > 0)) {
      // 新しく作るファイルで途中までしか取れていなければ、次の差分取得で最初まで遡る
      const mark = kind === 'main' && !opts.replace && !opts.complete && fresh.length > 0 ? 0 : undefined;
      const savedEasy =
        kind === 'main' && !opts.includesEasy
          ? CommentXmlReader.readFile(filePath).filter(isEasyComment)
          : [];
      const comments = savedEasy.length > 0 ? mergeComments(savedEasy, fresh, kind).merged : fresh;
      LocalFileHandler.writeCommentXml(filePath, comments, threadId, watch.videoId, kind, mark);
      if (!opts.replace) total += fresh.length;
      return;
    }
    if (fresh.length === 0) return;
    const existing = readExisting(filePath);
    const { merged, added } = mergeComments(existing, fresh, kind);
    total += added;
    const oldMark = kind === 'main' ? readMark(filePath) : undefined;
    let mark: number | undefined;
    if (kind === 'main' && !opts.complete) {
      mark = added > 0 ? readCompleteUntil(filePath, existing) : oldMark;
    }
    // 増えていなければファイルを触らない
    if (added === 0 && mark === oldMark) return;
    LocalFileHandler.writeCommentXml(filePath, merged, threadId, watch.videoId, kind, mark);
    log.verbose(`merged ${kind} comments: +${added} (${merged.length} total, ${watch.videoId})`);
  };
  save(paths.commentXml, comments.filter((c) => c.fork !== 'owner'), 'main');
  save(paths.ownerXml, comments.filter((c) => c.fork === 'owner'), 'owner');
  return { added: total };
}
