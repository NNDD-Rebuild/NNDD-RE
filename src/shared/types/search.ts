/**
 * 検索種別
 * 元: src/org/mineap/nndd/model/NNDDRESearchType.as
 */
export const NNDDRESearchType = {
  /** キーワード検索 */
  TAG: 'tag',
  KEYWORD: 'keyword'
} as const;

export type NNDDRESearchTypeValue =
  typeof NNDDRESearchType[keyof typeof NNDDRESearchType];

/**
 * 検索ソート種別
 * 元: src/org/mineap/nndd/model/NNDDRESearchSortType.as
 */
export const NNDDRESearchSortType = {
  /** 投稿日時 新しい順 */
  REGISTERED_AT_DESC: 'registeredAt_desc',
  REGISTERED_AT_ASC: 'registeredAt_asc',
  /** 再生数 多い順 */
  VIEW_COUNT_DESC: 'viewCount_desc',
  VIEW_COUNT_ASC: 'viewCount_asc',
  /** コメント数 多い順 */
  COMMENT_COUNT_DESC: 'commentCount_desc',
  COMMENT_COUNT_ASC: 'commentCount_asc',
  /** マイリスト数 多い順 */
  MYLIST_COUNT_DESC: 'mylistCount_desc',
  MYLIST_COUNT_ASC: 'mylistCount_asc',
  /** いいね数 多い順 */
  LIKE_COUNT_DESC: 'likeCount_desc',
  /** コメント日時 新しい順 (最新のコメントが付いた順) */
  LAST_COMMENT_DESC: 'lastCommentTime_desc',
  LAST_COMMENT_ASC: 'lastCommentTime_asc',
  /** 長さ 短い順 */
  LENGTH_ASC: 'length_asc',
  LENGTH_DESC: 'length_desc'
} as const;

export type NNDDRESearchSortTypeValue =
  typeof NNDDRESearchSortType[keyof typeof NNDDRESearchSortType];

/**
 * 検索結果項目
 * 元: nicovideo4as/src/org/mineap/nicovideo4as/model/search/SearchResultItem.as
 */
export interface SearchResultItem {
  videoId: string;
  title: string;
  description: string;
  thumbnailUrl: string;
  length: number;
  viewCount: number;
  commentCount: number;
  mylistCount: number;
  likeCount: number;
  registeredAt: Date;
  tags: string[];
  /** 投稿者情報 (フォロー新着など、投稿者が特定できる場合のみ) */
  author?: {
    id: string;
    nickname: string;
    iconUrl: string;
  };
  /** チャンネル動画かどうか (未加入だと再生できない場合がある) */
  isChannelVideo?: boolean;
  /** プレミアム会員向けの動画か (チャンネル動画のうちプレミアム会員が視聴できるもの。一覧から分かる場合のみ) */
  isPremiumVideo?: boolean;
  /** 有料 (チャンネル入会や都度購入が必要) か。判定できる API (nvapi) の結果にのみ入る */
  isPaymentRequired?: boolean;
}

/** 検索に使う API (snapshot = スナップショット検索 v2) */
export type SearchApiMode = 'snapshot' | 'nvapi';

/** SEARCH_EXECUTE の戻り値 (1ページ分) */
export interface SearchResponse {
  items: SearchResultItem[];
  /** API 上の総件数 (除外前) */
  totalCount: number;
  /** ページを送って取得できる件数。API には、先頭から取得できる件数に上限がある */
  reachableCount: number;
  /** 次のページの取得開始位置 (API 上の位置) */
  nextOffset: number;
  /** このページを作る途中で除外した件数 */
  excludedCount: number;
  /** スナップショット検索につながらず、nvapi で検索し直した結果か */
  fellBack?: boolean;
  /** 検索語の動画ID (または URL) で見つかった、その動画だけの結果か */
  foundById?: boolean;
}

/**
 * 保存検索項目
 * 元: src/org/mineap/nndd/model/SearchItem.as
 */
export interface SearchItem {
  id: string;
  name: string;
  word: string;
  type: NNDDRESearchTypeValue;
  sortType: NNDDRESearchSortTypeValue;
  /** 所属フォルダの id。ルート直下は null / 未指定 */
  parentId?: string | null;
  /** フォルダのとき true (word / type / sortType は使わない) */
  isDir?: boolean;
}
