import { useMemo } from 'react';
import type { NNDDREComment, NgListItem } from '@shared/types';
import { applyDefaultColors, isNicoScriptText } from '@shared/utils/nicoScript';
import type { CommentRenderConfig } from '../../components/player/CommentRenderer';
import { useConfig } from '../useConfig';
import { usePermitOnly } from './usePermitOnly';
import { limitSimultaneousComments } from './playerUtils';

/**
 * コメント描画設定 (player.comment* 等) を読み込み、動画上に流すコメント配列と描画設定を返す。
 */
export function useCommentRenderSettings({
  comments,
  pastComments,
  showComments,
  showPastComments,
  ngList
}: {
  ngList: NgListItem[];
  comments: NNDDREComment[];
  pastComments: NNDDREComment[];
  showComments: boolean;
  showPastComments: boolean;
}): {
  renderedComments: NNDDREComment[];
  commentConfig: Partial<CommentRenderConfig>;
} {
  const [ngStrength] = useConfig('player.ngStrength');
  const [commentOpacity] = useConfig('player.commentOpacity');
  const [commentSizeScale] = useConfig('player.commentSizeScale');
  const [commentShowSec] = useConfig('player.commentShowSeconds');
  const [commentFontFamily] = useConfig('player.commentFontFamily');
  const [commentDropShadow] = useConfig('player.commentDropShadow');
  const [commentOutlineIntensity] = useConfig('player.commentOutlineIntensity');
  const [commentKeepCA] = useConfig('player.commentKeepCA');
  /** 過去コメント時の同時描画制限 (0=無制限) */
  const [pastCommentMaxCount] = useConfig('player.pastCommentMaxCount');
  /** 投稿者フィルター: 投稿者が設定した置換語で本文を置き換える */
  const [ngUpEnabled] = useConfig('player.ngUpEnabled');
  /** 許可IDのみ表示 */
  const [permitOnly] = usePermitOnly();

  /** 過去コメント同時表示制限付きコメント配列をメモ化 (不要な rebuildEngine を防ぐ) */
  const renderedComments = useMemo<NNDDREComment[]>(() => {
    const base = showPastComments
      ? limitSimultaneousComments(pastComments, pastCommentMaxCount)
      : comments;
    // 投稿者の命令コメント (@ジャンプ / ＠デフォルト / ＠CM / ニワン語 等) は画面に流さない (視聴者の「@CM…」などは普通のコメント)
    // ＠デフォルト の既定色は本編の投稿者コメントから集めて適用する
    const filtered = base.filter(
      (c) => !((c.fork === 'owner' || c.fork === '1') && isNicoScriptText(c.text ?? ''))
    );
    const replaced = ngUpEnabled
      ? filtered.map((c) => (c.ngUpText !== undefined ? { ...c, text: c.ngUpText } : c))
      : filtered;
    return applyDefaultColors(replaced, comments);
  }, [showPastComments, pastComments, pastCommentMaxCount, comments, ngUpEnabled]);

  const commentConfig = useMemo<Partial<CommentRenderConfig>>(
    () => ({
      // off はコメント配列を空にせず描画側で止める (配列を変えるとエンジン再構築でちらつく)
      enabled: showComments,
      opacity: commentOpacity,
      sizeScale: commentSizeScale,
      showSecNaka: commentShowSec,
      fontFamily: commentFontFamily,
      dropShadow: commentDropShadow,
      outlineIntensity: commentOutlineIntensity,
      keepCA: commentKeepCA,
      ngStrength,
      ngList,
      permitOnly
    }),
    [
      showComments,
      commentOpacity,
      commentSizeScale,
      commentShowSec,
      commentFontFamily,
      commentDropShadow,
      commentOutlineIntensity,
      commentKeepCA,
      ngStrength,
      ngList,
      permitOnly
    ]
  );

  return { renderedComments, commentConfig };
}
