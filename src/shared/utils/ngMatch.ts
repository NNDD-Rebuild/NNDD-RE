import { NgListItemType, type NgListItem, type NgListItemTypeValue } from '../types';

export type NgStrength = 'weak' | 'medium' | 'strong';

export interface CompiledNg {
  type: NgListItemTypeValue;
  /** WORD / WORD_EXACT / COMMAND は正規化済み、USER_ID は原文 */
  value: string;
  /** COMMAND のとき、value を空白で区切った語 */
  tokens?: string[];
}

export interface NgTarget {
  text: string;
  mail: string;
  userId: string;
  /** 投稿者コメントなら 'owner' (ストリーミング) / '1' (ローカルXML)。NG の対象にせず、常に表示する */
  fork?: string;
  /** mail に描画用の色を足してあるときの、元のコマンド欄 */
  ngMail?: string;
}

/** NGコマンド「ALL」でも消さないコマンド (匿名と投稿した端末の印。見た目を変えない) */
const NG_ALL_EXEMPT = new Set(['184', 'iphone', 'docomo', 'device:3ds', 'device:wiiu', 'device:switch']);

/**
 * NG ワード照合用の正規化。全角/半角 (英数・記号・半角カナ)・大文字小文字・
 * ひらがな/カタカナの違いを吸収する。
 */
export function normalizeNgText(s: string): string {
  return s
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[ァ-ヶ]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0x60));
}

/** コマンド欄を語に分ける */
function splitCommands(mail: string): string[] {
  return mail.split(/\s+/).filter(Boolean);
}

/** NG リストを照合用に正規化する。リスト変更時に1回だけ呼び、結果を使い回す */
export function compileNgList(ngList: readonly NgListItem[]): CompiledNg[] {
  const out: CompiledNg[] = [];
  for (const ng of ngList) {
    const value =
      ng.type === NgListItemType.USER_ID || ng.type === NgListItemType.PERMIT_ID
        ? ng.value : normalizeNgText(ng.value);
    if (value === '') continue; // 空文字は includes が常に真になり全コメントが消える
    if (ng.type === NgListItemType.COMMAND) {
      const tokens = splitCommands(value);
      if (tokens.length > 0) out.push({ type: ng.type, value, tokens });
      continue;
    }
    out.push({ type: ng.type, value });
  }
  return out;
}

/**
 * コメントに当てはまる NG を返す。無ければ null。投稿者コメントは、本家と同じく NG の対象にしない。
 * permitOnly が真なら、許可ID以外のコメントを NG とみなす。弱 (weak) では部分一致の NG ワードも完全一致のときだけ適用する。
 */
export function findNg(
  target: NgTarget,
  compiled: readonly CompiledNg[],
  strength: NgStrength = 'medium',
  permitOnly = false
): CompiledNg | 'notPermitted' | null {
  if (target.fork === 'owner' || target.fork === '1') return null;
  if (permitOnly) {
    // 許可IDのみ表示: 許可IDのユーザーと投稿者のコメントだけを残す (通常のNG判定は行わない)
    return compiled.some((ng) => ng.type === NgListItemType.PERMIT_ID && ng.value === target.userId)
      ? null
      : 'notPermitted';
  }
  let text: string | null = null;
  let mail: string[] | null = null;
  for (const ng of compiled) {
    switch (ng.type) {
      case NgListItemType.USER_ID:
        if (target.userId === ng.value) return ng;
        break;
      case NgListItemType.WORD:
        text ??= normalizeNgText(target.text);
        if (strength === 'weak' ? text === ng.value : text.includes(ng.value)) return ng;
        break;
      case NgListItemType.WORD_EXACT:
        text ??= normalizeNgText(target.text);
        if (text === ng.value) return ng;
        break;
      case NgListItemType.COMMAND:
        // 語の完全一致で比べる (部分一致だと ue で blue まで消える)。複数の語はすべて含むときだけ
        mail ??= splitCommands(normalizeNgText(target.ngMail ?? target.mail));
        if (ng.tokens?.every((t) => mail?.includes(t))) return ng;
        // 「ALL」は、色・大きさ・位置などのコマンドが1つでも付いているコメントすべて
        if (ng.value === 'all' && mail.some((t) => !NG_ALL_EXEMPT.has(t))) return ng;
        break;
    }
  }
  return null;
}

/** コメントが NG にマッチするか。引数は findNg と同じ */
export function matchesNg(...args: Parameters<typeof findNg>): boolean {
  return findNg(...args) !== null;
}

/** 連投スパムのユーザーのコメントか (その動画の投稿者でもある場合、投稿者コメントは残す) */
export function isSpamComment(c: { userId: string; fork?: string }, spamUserIds: Set<string> | null): boolean {
  return !!spamUserIds?.has(c.userId) && c.fork !== 'owner' && c.fork !== '1';
}

const SPAM_WINDOW_MS = 10_000;
const SPAM_THRESHOLD = 5;

/**
 * strong モード用: 同一ユーザーが SPAM_WINDOW_MS 以内に SPAM_THRESHOLD 件以上
 * 投稿している場合、そのユーザーの全コメントを連投スパムとして扱う。
 * 投稿者コメント (字幕など) と、誰のものか分からないコメントは対象にしない。
 */
export function detectSpamUsers(comments: readonly { userId: string; vposMs: number; fork?: string }[]): Set<string> {
  const byUser = new Map<string, number[]>();
  for (const c of comments) {
    if (!c.userId || c.fork === 'owner' || c.fork === '1') continue;
    let arr = byUser.get(c.userId);
    if (!arr) {
      arr = [];
      byUser.set(c.userId, arr);
    }
    arr.push(c.vposMs);
  }
  const spam = new Set<string>();
  for (const [userId, times] of byUser) {
    if (times.length < SPAM_THRESHOLD) continue;
    times.sort((x, y) => x - y);
    for (let i = 0; i + SPAM_THRESHOLD - 1 < times.length; i++) {
      if (times[i + SPAM_THRESHOLD - 1] - times[i] <= SPAM_WINDOW_MS) {
        spam.add(userId);
        break;
      }
    }
  }
  return spam;
}
