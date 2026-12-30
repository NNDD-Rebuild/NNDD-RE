import type { MyListItem } from '@shared/types';
import type { RelatedSort } from '@shared/config/nnddConfig';

export const RELATED_SORT_OPTIONS: { key: RelatedSort['key']; label: string }[] = [
  { key: 'recommend', label: 'オススメ度' },
  { key: 'commentCount', label: 'コメント数' },
  { key: 'viewCount', label: '再生数' },
  { key: 'pubDate', label: '投稿日' }
];

/** 関連動画を並べ替えた配列を返す。ニコニコはオススメ度の高い順に返すので、recommend の降順は受け取った順のまま */
export function sortRelated(items: MyListItem[], { key, desc }: RelatedSort): MyListItem[] {
  if (key === 'recommend') return desc ? items : [...items].reverse();
  const valueOf = (it: MyListItem): number => (key === 'pubDate' ? new Date(it.pubDate).getTime() || 0 : it[key]);
  return [...items].sort((a, b) => (desc ? valueOf(b) - valueOf(a) : valueOf(a) - valueOf(b)));
}
