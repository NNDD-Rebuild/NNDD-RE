import { useCallback, useEffect, useRef } from 'react';
import type { NNDDREComment } from '@shared/types';

/** 投稿してから、流れてきた自分のコメントを探す時間 (ms) */
const MATCH_WINDOW_MS = 30_000;
/** 本文が一致するコメントが見つかってから、同じ本文の別人がいないかを確かめる時間 (ms) */
const CONFIRM_MS = 3_000;

interface PostedComment {
  text: string;
  at: number;
  /** 本文が一致した匿名ユーザーID */
  candidates: Set<string>;
  timer: number | null;
}

/**
 * 184 で投稿した本文と、流れてきた匿名コメントを照らし合わせて、自分の匿名ユーザーIDを知るフック
 * (以降の 184 コメントも枠で囲める)。
 * 「8888」のように何人もが同じ本文を書いたときは、どれが自分か決められないので覚えず、次の投稿で判断する。
 */
export function useMyAnonymousId(onFound: (userId: string) => void): {
  notePosted: (text: string) => void;
  matchComments: (comments: readonly NNDDREComment[]) => void;
} {
  const postedRef = useRef<PostedComment[]>([]);
  const onFoundRef = useRef(onFound);
  onFoundRef.current = onFound;

  const notePosted = useCallback((text: string): void => {
    postedRef.current.push({ text: text.trim(), at: Date.now(), candidates: new Set(), timer: null });
  }, []);

  const matchComments = useCallback((comments: readonly NNDDREComment[]): void => {
    if (postedRef.current.length === 0) return;
    const now = Date.now();
    postedRef.current = postedRef.current.filter((p) => p.timer !== null || now - p.at < MATCH_WINDOW_MS);
    for (const c of comments) {
      if (!c.isAnonymity || !c.userId) continue;
      const text = c.text.trim();
      for (const p of postedRef.current) {
        if (p.text !== text) continue;
        p.candidates.add(c.userId);
        p.timer ??= window.setTimeout(() => {
          postedRef.current = postedRef.current.filter((x) => x !== p);
          if (p.candidates.size === 1) onFoundRef.current([...p.candidates][0]);
        }, CONFIRM_MS);
      }
    }
  }, []);

  useEffect(
    () => () => {
      for (const p of postedRef.current) if (p.timer !== null) window.clearTimeout(p.timer);
      postedRef.current = [];
    },
    []
  );

  return { notePosted, matchComments };
}
