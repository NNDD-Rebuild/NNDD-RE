// 検索: snapshot API v2 (api.search.nicovideo.jp)
export interface NicoSnapshotV2Response {
  meta: { status: number; totalCount: number; id: string };
  data: NicoSnapshotV2Item[];
}

export interface NicoSnapshotV2Item {
  contentId: string;
  title: string;
  description: string;
  thumbnailUrl: string;
  lengthSeconds: number;
  viewCounter: number;
  commentCounter: number;
  mylistCounter: number;
  likeCounter: number;
  startTime: string;
  tags: string;
  channelId?: number | string | null;
  userId?: number | string | null;
}

// 検索: nvapi /v2/search/video
export interface NicoNvapiSearchResponse {
  meta: { status: number };
  data: {
    totalCount: number;
    items: NicoNvapiSearchItem[];
  };
}

export interface NicoNvapiSearchItem {
  id: string;
  title: string;
  shortDescription?: string;
  thumbnail: { url: string; middleUrl?: string };
  duration: number;
  registeredAt: string;
  count: { view: number; comment: number; mylist: number; like: number };
  isChannelVideo?: boolean;
  /** チャンネル入会や都度購入が必要な動画なら true */
  isPaymentRequired?: boolean;
  /** プレミアム会員向けの動画なら true。キー名は難読化されており仕様ではない (watch の payment.video.isPremium と一致することを実測) */
  acf68865?: boolean;
  owner?: {
    ownerType?: 'user' | 'channel' | string;
    id: string;
    name: string;
    iconUrl: string;
  } | null;
}

// ランキング: www.nicovideo.jp/ranking BFF (?responseType=json)
export interface NicoBffRankingItem {
  id: string;
  title: string;
  registeredAt?: string;
  duration?: number;
  thumbnail?: { url?: string; middleUrl?: string; largeUrl?: string };
  count?: { view?: number; comment?: number; mylist?: number; like?: number };
  shortDescription?: string;
  owner?: { id?: string; name?: string; iconUrl?: string; ownerType?: string };
  isChannelVideo?: boolean;
  /** プレミアム会員向けの動画なら true。キー名は難読化されており仕様ではない (watch の payment.video.isPremium と一致することを実測) */
  acf68865?: boolean;
  requireSensitiveMasking?: boolean;
}

export interface NicoBffFeaturedKeyItem {
  featuredKey: string;
  label: string;
  isEnabledTrendTag?: boolean;
  isTopLevel?: boolean;
  isImmoral?: boolean;
  isEnabled?: boolean;
}

export interface NicoBffRankingResponse {
  data?: {
    response?: {
      $getTeibanRanking?: {
        data?: {
          items?: NicoBffRankingItem[];
          hasNext?: boolean;
        };
      };
      $getTeibanRankingFeaturedKeyAndTrendTags?: {
        data?: {
          trendTags?: string[];
        };
      };
      $getTeibanRankingFeaturedKeys?: {
        data?: {
          items?: NicoBffFeaturedKeyItem[];
        };
      };
    };
  };
}

// フォロー: api.feed.nicovideo.jp (フィード)
export interface NicoFeedActor {
  id: string;
  type: 'user' | 'channel';
  name: string;
  iconUrl: string;
  url: string;
  isLive: boolean;
  isUnread?: boolean;
}

export interface NicoFeedActivity {
  id: string;
  kind: string;
  createdAt: string;
  sensitive: boolean;
  thumbnailUrl: string;
  message?: { text: string };
  label?: { text: string };
  content?: {
    type: string;
    id: string;
    title: string;
    url: string;
    startedAt?: string;
    video?: { duration: number };
  };
  actor?: NicoFeedActor;
}

export interface NicoFeedActivitiesResponse {
  code: string;
  activities: NicoFeedActivity[];
  nextCursor?: string;
  impressionId?: string;
}

// フォロー: nvapi フォロー中ユーザー・投稿動画一覧
export interface NicoNvapiUser {
  id: number | string;
  nickname?: string;
}

export interface NicoNvapiFollowingUser {
  id?: number | string;
  nickname?: string;
  icons?: { small?: string; large?: string };
}

export interface NicoNvapiFollowingResponse {
  meta?: { status?: number };
  data?: {
    items?: NicoNvapiFollowingUser[];
    summary?: {
      followees?: number;
      followers?: number;
      hasNext?: boolean;
      cursor?: string;
    };
  };
}

/** フォロー中チャンネル一覧 (public-api.ch.nicovideo.jp) */
export interface NicoFollowingChannelsResponse {
  meta?: { status?: number; total?: number; count?: number };
  data?: Array<{
    /** ch 接頭辞なしの数字 */
    id?: number;
    name?: string;
    thumbnailUrl?: string;
    thumbnailSmallUrl?: string;
  }>;
}

export interface NicoNvapiVideoEssential {
  id?: string;
  title?: string;
  thumbnail?: { url?: string; middleUrl?: string };
  registeredAt?: string;
  count?: { view?: number; comment?: number; mylist?: number; like?: number };
  duration?: number;
}

export interface NicoNvapiVideoItem {
  essential?: NicoNvapiVideoEssential;
}

export interface NicoNvapiVideosResponse {
  meta?: { status?: number };
  data?: {
    items?: NicoNvapiVideoItem[];
    totalCount?: number;
  };
}

// コメント: nv-comment V3 API
export interface NicoV3CommentResponse {
  data?: {
    threads?: Array<{
      id: string;
      fork: string;
      commentCount?: number;
      comments?: NicoV3CommentItem[];
    }>;
  };
  meta?: {
    status: number;
    errorCode?: string;
  };
}

export interface NicoV3CommentItem {
  id: string;
  no: number;
  vposMs: number;
  body: string;
  commands?: string[];
  userId: string;
  isPremium?: boolean;
  isMyPost?: boolean;
  nicoruCount?: number;
  score?: number;
  postedAt?: string;
  source?: string;
}

// 視聴履歴: nvapi /v2/users/me/watch/history
export interface NicoNvapiWatchHistoryResponse {
  meta?: { status?: number; errorCode?: string };
  data?: {
    items?: Array<{
      viewedAt?: string;
      /** 削除・非公開になった動画では欠けることがある */
      video?: {
        id: string;
        title: string;
        thumbnail?: { url?: string };
      };
    }>;
    nextCursor?: string;
  };
}

// マイリスト: nvapi /v2/mylists
export interface NicoNvapiMylistResponse {
  meta?: { status?: number; errorCode?: string };
  data?: {
    mylist?: {
      id: string;
      name: string;
      description?: string;
      /** 自分のマイリストのみ (更新 PUT は全項目を送り直す必要があるため読み取る) */
      isPublic?: boolean;
      defaultSortKey?: string;
      defaultSortOrder?: string;
      items?: NicoNvapiMylistItem[];
      totalItemCount?: number;
    };
    // 一部レスポンスは items を data 直下に持つ
    items?: NicoNvapiMylistItem[];
    // あとで見る (/v1/users/me/watch-later) は watchLater 配下に入る
    watchLater?: {
      items?: NicoNvapiMylistItem[];
      totalCount?: number;
      hasNext?: boolean;
    };
  };
}

export interface NicoNvapiMylistItem {
  watchId: string;
  itemId: number;
  description?: string;
  /** あとで見るのメモ (マイリストの description に相当) */
  memo?: string;
  video: {
    id: string;
    title: string;
    duration: number;
    thumbnail: { url: string };
    count: { view: number; comment: number; mylist: number; like?: number };
    registeredAt: string;
    isChannelVideo?: boolean;
  };
}

// シリーズ: nvapi /v2/series
export interface NicoSeriesVideo {
  id: string;
  title: string;
  thumbnail?: { url?: string | { listingMedium?: string } };
  duration?: number;
  count?: { view?: number; comment?: number; mylist?: number; like?: number };
  registeredAt?: string;
}

export interface NicoSeriesResponse {
  meta?: { status?: number };
  data?: {
    detail?: { title?: string; description?: string };
    totalCount?: number;
    items?: Array<{ video: NicoSeriesVideo }>;
  };
}

// 共通: エラーレスポンス body の meta
/**
 * ニコニコAPIがエラーレスポンス (4xx) の body に埋め込む meta 情報。
 * 例: { meta: { status: 404, errorCode: "NOT_FOUND" } }
 */
export interface NicoApiErrorBody {
  meta?: {
    status?: number;
    errorCode?: string;
    errorMessage?: string;
  };
}


// 生放送: フォロー中 (live.nicovideo.jp/front/api/pages/follow) とカテゴリ別放送中 (recent) API の番組
export interface NicoLiveFollowProgram {
  id?: string;
  title?: string;
  listingThumbnail?: string;
  liveCycle?: string;
  beginAt?: number;
  endAt?: number;
  statistics?: { watchCount?: number; commentCount?: number };
  socialGroup?: { id?: string; name?: string; thumbnailUrl?: string };
  programProvider?: { name?: string; icon?: string };
  providerType?: string;
  isFollowerOnly?: boolean;
  isPayProgram?: boolean;
  timeshift?: { isPlayable?: boolean };
}

export interface NicoLiveFollowResponse {
  data?: { programs?: NicoLiveFollowProgram[]; total?: number };
}

export interface NicoLiveRecentResponse {
  meta?: { totalCount?: number };
  data?: NicoLiveFollowProgram[];
}

// 生放送: 番組検索 (api.cas.nicovideo.jp) API
export interface NicoLiveSearchItem {
  id?: string;
  title?: string;
  listingThumbnailUrl?: { middle?: string };
  thumbnailUrl?: { listingMiddle?: string; normal?: string };
  liveScreenshotThumbnailUrls?: { middle?: string };
  liveCycle?: string;
  onAirTime?: { beginAt?: unknown; endAt?: unknown };
  beginAt?: unknown;
  endAt?: unknown;
  viewCount?: number;
  commentCount?: number;
  contentOwner?: { name?: string; icon?: string };
  providerType?: string;
  isMemberOnly?: boolean;
  isPayProgram?: boolean;
}

export interface NicoLiveSearchResponse {
  meta?: { totalCount?: number };
  data?: NicoLiveSearchItem[];
}

// 生放送: live.nicovideo.jp ページ埋め込みデータ (#embedded-data) の番組 (タイムシフト予約一覧・ランキング等で共通)
export interface NicoLiveEmbeddedProgram {
  nicoliveProgramId?: string;
  title?: string;
  listingThumbnail?: string;
  status?: string;
  beginTime?: unknown;
  endTime?: unknown;
  statistics?: { watchCount?: number; commentCount?: number };
  supplier?: { name?: string; icons?: { uri50x50?: string; uri150x150?: string } };
  socialGroup?: { id?: string; name?: string; thumbnailUrl?: string };
  providerType?: string;
  isFollowerOnly?: boolean;
  payment?: unknown;
  timeshift?: { isPlayable?: boolean; isReservable?: boolean };
  /** タイムシフトの公開・視聴回数設定 (タイムシフト予約一覧で確認済み。未設定ならタイムシフト非対応) */
  timeshiftSetting?: {
    /** BEFORE_OPEN (公開前) / OPENED / CLOSED (公開終了) */
    status?: string;
    /** UNLIMITED (何回でも) / ONCE (1回のみ。視聴開始後は視聴チケットの期限まで) */
    watchLimit?: string;
    /** 公開終了日時 (ISO 8601)。無期限なら null */
    endTime?: string | null;
  };
  /** タイムシフト視聴チケット。視聴を開始すると expireTimeMs (unix ms) が入る */
  timeshiftTicket?: { expireTimeMs?: number; reserveTimeMs?: number };
}

// 生放送: ランキングの要素 ({ type, value } 形式。value が無ければ番組そのもの)
export type NicoLiveRankingItem = NicoLiveEmbeddedProgram & { value?: NicoLiveEmbeddedProgram };

// 生放送: フォロー中 (放送予定) の要素 (ランキングと同じ { type, value } 形式と、フォロー API と同じ形式が混在する)
export type NicoLiveFollowedProgramItem = NicoLiveEmbeddedProgram &
  NicoLiveFollowProgram & { value?: NicoLiveEmbeddedProgram & NicoLiveFollowProgram };

// 生放送: live.nicovideo.jp の #embedded-data (data-props) のうち番組一覧系ページで読む部分
export interface NicoLiveEmbeddedData {
  followedPrograms?: {
    comingsoonProgramListState?: {
      domain?: { items?: NicoLiveFollowedProgramItem[] };
      totalProgramsCount?: number;
    };
  };
  reservations?: { reservations?: NicoLiveEmbeddedProgram[] };
  ranking?: {
    officialAndChannelPrograms?: NicoLiveRankingItem[];
    userPrograms?: NicoLiveRankingItem[];
  };
}

// 生放送: 視聴ページ埋め込みデータの program.supplier
export interface NicoLiveSupplierNode {
  supplierType?: unknown;
  programProviderId?: unknown;
  name?: unknown;
  icons?: { uri150x150?: unknown; uri50x50?: unknown };
  pageUrl?: unknown;
  level?: unknown;
}

// 動画視聴ページ: www.nicovideo.jp/watch の $watchV4 data (値が number/string どちらもあり得るものは unknown)
export interface NicoWatchVideoNode {
  id?: unknown;
  title?: unknown;
  description?: unknown;
  duration?: unknown;
  registeredAt?: unknown;
  isDeleted?: unknown;
  thumbnail?: NicoWatchThumbnailNode;
  count?: NicoWatchCountNode;
}

export interface NicoWatchThumbnailNode {
  url?: unknown;
  largeUrl?: unknown;
  middleUrl?: unknown;
}

export interface NicoWatchCountNode {
  view?: unknown;
  comment?: unknown;
  mylist?: unknown;
  like?: unknown;
}

export interface NicoWatchOwnerNode {
  id?: unknown;
  nickname?: unknown;
  iconUrl?: unknown;
}

export interface NicoWatchChannelNode {
  id?: unknown;
  name?: unknown;
  isOfficialAnime?: unknown;
}

/** watch API の payment.video。視聴に必要な会員種別・課金の区分 */
export interface NicoWatchPaymentNode {
  video?: {
    isPremium?: unknown;
    isAdmission?: unknown;
    isPpv?: unknown;
    billingType?: unknown;
    watchableUserType?: unknown;
  };
}

export interface NicoWatchSeriesNode {
  id?: unknown;
  title?: unknown;
}

export interface NicoWatchDomandStreamNode {
  id?: unknown;
  isAvailable?: unknown;
  qualityLevel?: unknown;
  label?: unknown;
  bitRate?: unknown;
  width?: unknown;
  height?: unknown;
}

export interface NicoWatchMediaNode {
  domand?: {
    accessRightKey?: unknown;
    videos?: NicoWatchDomandStreamNode[];
    audios?: NicoWatchDomandStreamNode[];
  };
  delivery?: {
    encryption?: unknown;
    movie?: { session?: unknown };
  };
}

export interface NicoWatchCommentThreadNode {
  id?: unknown;
  fork?: unknown;
  isActive?: unknown;
  isDefaultPostTarget?: unknown;
  isEasyCommentPostTarget?: unknown;
  isLeafRequired?: unknown;
  isOwnerThread?: unknown;
  isThreadkeyRequired?: unknown;
  threadkey?: unknown;
  is184Forced?: unknown;
  label?: unknown;
}

export interface NicoWatchCommentNode {
  threads?: NicoWatchCommentThreadNode[];
  threadKey?: unknown;
  nvComment?: {
    threadKey?: unknown;
    server?: unknown;
    params?: {
      targets?: Array<{ id?: unknown; fork?: unknown }>;
      language?: unknown;
    };
  };
  keys?: { userKey?: unknown };
}

export interface NicoWatchTagNode {
  items?: Array<{ name?: unknown }>;
}

export interface NicoWatchClientNode {
  watchTrackId?: unknown;
}

export interface NicoWatchV4Data {
  video?: NicoWatchVideoNode;
  owner?: NicoWatchOwnerNode | null;
  channel?: NicoWatchChannelNode | null;
  series?: NicoWatchSeriesNode | null;
  media?: NicoWatchMediaNode;
  comment?: NicoWatchCommentNode;
  tag?: NicoWatchTagNode;
  client?: NicoWatchClientNode;
  /** 視聴に必要な会員種別・課金の区分 */
  payment?: NicoWatchPaymentNode | null;
  /** 視聴者自身の情報 (会員種別のみ使う) */
  viewer?: { id?: unknown; isPremium?: unknown } | null;
  /** 視聴できる理由。`PURELY` は制限なし、`PAYMENT_PREVIEW_SUPPORTED` は購入/会員でないためプレビューのみ */
  okReason?: unknown;
  lazy?: { authKey?: unknown };
}

// 動画視聴ページ: 埋め込みJSON (data.response.$watchV4.data) のルート
export interface NicoWatchV4Root {
  data?: { response?: { $watchV4?: { data?: NicoWatchV4PageData } } };
}

/**
 * 新ウォッチページ ($watchV4) の埋め込みデータのうち、v3 API と形が違う部分。
 * owner / channel / series は含まれず、lazy API で取得する。
 */
export interface NicoWatchV4PageData {
  video?: Omit<NicoWatchVideoNode, 'thumbnail'> & {
    thumbnail?: { normal?: unknown; middle?: unknown; large?: unknown };
    permission?: { isDeleted?: unknown };
  };
  media?: {
    accessRightKey?: unknown;
    contents?: { videos?: NicoWatchDomandStreamNode[]; audios?: NicoWatchDomandStreamNode[] };
  } | null;
  comment?: Omit<NicoWatchCommentNode, 'threads'> & {
    threads?: Array<NicoWatchCommentThreadNode & { isPostTarget?: unknown }>;
  };
  tags?: NicoWatchTagNode;
  client?: NicoWatchClientNode;
  payment?: {
    premium?: { isEnabled?: unknown };
    admission?: { isEnabled?: unknown };
    ppv?: { isEnabled?: unknown };
    billingType?: unknown;
    watchableUserType?: unknown;
  } | null;
  viewer?: NicoWatchV4Data['viewer'];
  okReason?: unknown;
  lazy?: { authKey?: unknown };
}

/** POST /v4/watch/lazy/{id} の応答。owner は投稿者がチャンネルなら type が channel */
export interface NicoWatchLazyResponse {
  data?: {
    owner?: {
      type?: unknown;
      id?: unknown;
      nickname?: unknown;
      icon?: { url?: unknown };
      name?: unknown;
      isOfficialAnime?: unknown;
    } | null;
    series?: NicoWatchSeriesNode | null;
  };
}
