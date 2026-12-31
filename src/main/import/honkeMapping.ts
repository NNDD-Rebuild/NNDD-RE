import {
  NgListItemType,
  NNDDRESearchSortType,
  NNDDRESearchType,
  RssType,
  type NgListItemTypeValue,
  type NNDDRESearchSortTypeValue,
  type NNDDRESearchTypeValue,
  type RssTypeValue
} from '@shared/types';
import type { ConfigKey } from '../config/ConfigStore';

/**
 * 本家 config.xml のキーを RE の設定へ変換する。cfg は config.xml の全項目 (2つの項目を1つにまとめるとき用)。
 * 変換できない値は null、本家で設定していない (取り込む必要が無い) 値は undefined
 */
interface ConfigMapEntry {
  reKey: ConfigKey;
  convert: (raw: string, cfg: Record<string, string>) => unknown | null | undefined;
}

const toBool = (raw: string): boolean | null => {
  if (raw === 'true') return true;
  if (raw === 'false') return false;
  return null;
};

const toNumber = (raw: string): number | null => {
  const n = Number(raw);
  return raw.trim() !== '' && Number.isFinite(n) ? n : null;
};

const toPort = (raw: string): number | null => {
  const n = toNumber(raw);
  return n !== null && Number.isInteger(n) && n >= 1 && n <= 65535 ? n : null;
};

const clamp = (n: number, min: number, max: number): number => Math.min(max, Math.max(min, n));

/** ジャンプ命令。本家は「有効にする」と「確認する」(どちらも既定はON) の2項目、RE は1項目 */
const toJumpCommand = (_raw: string, cfg: Record<string, string>): string => {
  if (toBool(cfg.isEnableJump ?? '') === false) return 'off';
  return toBool(cfg.isAskToUserOnJump ?? '') === false ? 'auto' : 'ask';
};

/** 本家のライブラリの列 → RE の並び順。サムネイル・状態・保存場所の列は RE で並べ替えられない */
const HONKE_LIBRARY_SORT_COLS: Record<string, string> = {
  dataGridColumn_videoName: 'videoName',
  dataGridColumn_date: 'creationDate',
  dataGridColumn_pubdate: 'pubDate',
  dataGridColumn_count: 'playCount',
  dataGridColumn_time: 'time'
};

export const HONKE_CONFIG_MAP: Record<string, ConfigMapEntry> = {
  volume: {
    reKey: 'player.volume',
    convert: (raw) => {
      const n = toNumber(raw);
      return n === null ? null : Math.min(1, Math.max(0, n));
    }
  },
  commentAlpha: {
    reKey: 'player.commentOpacity',
    convert: (raw) => {
      const n = toNumber(raw);
      return n === null ? null : Math.min(1, Math.max(0.01, n / 100));
    }
  },
  fontFamily: { reKey: 'player.commentFontFamily', convert: (raw) => (raw ? raw : null) },
  // 本家の画質は 2(通常)/3(高画質) の2段階。通常は RE の画質指定に対応する値が無いため取り込まない
  playerQuality: { reKey: 'player.defaultQuality', convert: (raw) => (raw === '3' ? 'highest' : null) },
  downloadRetryMaxCount: {
    reKey: 'downloadRetryCount',
    convert: (raw) => {
      const n = toNumber(raw);
      return n === null || n < 0 ? null : Math.floor(n);
    }
  },
  isSaveSearchHistory: { reKey: 'saveSearchHistory', convert: toBool },
  isSaveMyListHistory: { reKey: 'saveMyListHistory', convert: toBool },
  isRepeat: { reKey: 'player.repeat', convert: toBool },
  isNgUpEnable: { reKey: 'player.ngUpEnabled', convert: toBool },
  isShowOnlyPermissionComment: { reKey: 'player.permitOnly', convert: toBool },
  isIgnoreJumpOnPlayList: { reKey: 'player.ignoreJumpOnPlaylist', convert: toBool },
  // 本家は「再生しない」、RE は「再生する」
  isNotPlayNicowari: {
    reKey: 'player.nicowariEnabled',
    convert: (raw) => {
      const notPlay = toBool(raw);
      return notPlay === null ? null : !notPlay;
    }
  },
  isEnableJump: { reKey: 'player.jumpCommand', convert: toJumpCommand },
  isAskToUserOnJump: { reKey: 'player.jumpCommand', convert: toJumpCommand },
  commentScale: {
    reKey: 'player.commentSizeScale',
    convert: (raw) => {
      const n = toNumber(raw);
      return n === null ? null : clamp(n, 0.5, 2);
    }
  },
  // 実行ファイルを指定していなければ、有効にしても再生できないため取り込まない
  isEnableNativePlayer: {
    reKey: 'externalPlayer.enabled',
    convert: (raw, cfg) => (cfg.nativePlayerPath ? toBool(raw) : undefined)
  },
  nativePlayerPath: { reKey: 'externalPlayer.path', convert: (raw) => raw || undefined },
  // 本家の「ウィンドウを閉じても終了しない」
  isDisEnableAutoExit: { reKey: 'tray.minimizeToTray', convert: toBool },
  isVersionCheckEnable: {
    reKey: 'update.mode',
    convert: (raw) => {
      const enabled = toBool(raw);
      return enabled === null ? null : enabled ? 'ask' : 'off';
    }
  },
  libraryDataGridSortFieldName: {
    reKey: 'ui.librarySortCol',
    convert: (raw) => (raw ? (HONKE_LIBRARY_SORT_COLS[raw] ?? null) : undefined)
  },
  libraryDataGridSortDescending: {
    reKey: 'ui.librarySortDir',
    convert: (raw, cfg) => {
      if (!HONKE_LIBRARY_SORT_COLS[cfg.libraryDataGridSortFieldName ?? '']) return undefined;
      const desc = toBool(raw);
      return desc === null ? null : desc ? 'desc' : 'asc';
    }
  },
  // マイリストの自動更新。間隔は分、マイリストごとの待ち時間は本家がミリ秒、RE が秒
  mylistRenewOnScheduleEnable: {
    reKey: 'mylistRenew.mode',
    convert: (raw) => {
      const enabled = toBool(raw);
      return enabled === null ? null : enabled ? 'interval' : 'off';
    }
  },
  myListRenewScheduleTime: {
    reKey: 'mylistRenew.intervalMin',
    convert: (raw) => {
      const n = toNumber(raw);
      return n === null ? null : clamp(Math.round(n), 15, 1440);
    }
  },
  myListRenewDelayOfMylist: {
    reKey: 'mylistRenew.listDelaySec',
    convert: (raw) => {
      const n = toNumber(raw);
      return n === null ? null : clamp(Math.ceil(n / 1000), 1, 600);
    }
  },
  isShowAlwaysNicowariArea: { reKey: 'player.nicowariAreaAlways', convert: toBool },
  isShowComment: { reKey: 'player.showComments', convert: toBool },
  isCommentFontBold: { reKey: 'player.commentBold', convert: toBool },
  isAntiAlias: { reKey: 'player.commentAntiAlias', convert: toBool },
  showCommentSec: {
    reKey: 'player.commentShowSeconds',
    convert: (raw) => {
      const n = toNumber(raw);
      return n === null || n <= 0 ? null : n;
    }
  },
  // 本家のサーバー機能 → RE 内蔵HTTPサーバー。LAN公開 (allowExternal) は意図しない公開を避けるため取り込まない
  allowOtherNNDDConnection: { reKey: 'httpServer.enabled', convert: toBool },
  localPort: { reKey: 'httpServer.port', convert: toPort },
  enableShareVideoInfo: { reKey: 'httpServer.allowVideo', convert: toBool },
  enableShareMyListInfo: { reKey: 'httpServer.allowMyList', convert: toBool },
  allowGetOtherNNDDInfo: { reKey: 'remoteNndd.enabled', convert: toBool },
  remoteNNDDAddress: { reKey: 'remoteNndd.address', convert: (raw) => (raw ? raw : null) },
  remoteNNDDPort: { reKey: 'remoteNndd.port', convert: toPort }
};

/** 認証情報など、本家側で暗号化ストアにありインポートできないことが分かっているキー */
export const HONKE_CONFIG_NEVER_IMPORT = new Set(['userName', 'password']);

/** NG 種別 (本家 Comments.NG_KIND_ARRAY) */
export function mapNgKind(kind: string): NgListItemTypeValue | null {
  switch (kind) {
    case '単語':
      return NgListItemType.WORD;
    case 'コマンド':
      return NgListItemType.COMMAND;
    case '許可ID':
      return NgListItemType.PERMIT_ID;
    case 'ID':
    default:
      return NgListItemType.USER_ID;
  }
}

export function mapMyListType(type: string): RssTypeValue {
  switch (type) {
    case 'CHANNEL':
      return RssType.CHANNEL;
    case 'COMMUNITY':
      return RssType.COMMUNITY;
    case 'USER_UPLOAD_VIDEO':
      return RssType.USER_UPLOAD_VIDEO;
    case 'MY_LIST':
    default:
      return RssType.MY_LIST;
  }
}

export function mapSearchType(searchType: number): NNDDRESearchTypeValue {
  return searchType === 1 ? NNDDRESearchType.TAG : NNDDRESearchType.KEYWORD;
}

/** 本家が起動時に自動で追加する初期の検索項目 (SearchItemManager.DEF_SEARCH_ITEMS) の検索語。ユーザーの保存検索ではない */
const HONKE_DEFAULT_SEARCH_WORDS: ReadonlySet<string> = new Set([
  '音楽', 'エンターテイメント', 'アニメ', 'ゲーム', 'ラジオ', 'スポーツ', '科学', '料理', '政治', '動物', '歴史', '自然',
  'ニコニコ動画講座', '演奏してみた', '歌ってみた', '踊ってみた', '投稿者コメント', '日記', 'アンケート', 'チャット',
  'テスト', 'ニコニ・コモンズ', 'ひとこと動画', 'その他', 'R-18'
]);

/**
 * 本家の初期項目そのもの (フォルダ直下・タグ検索・名前が #検索語・コメント数の多い順) か。
 * 並び順や名前を変えたものはユーザーの編集とみなして false
 */
export function isHonkeDefaultSearchItem(item: {
  name: string;
  word: string;
  searchType: number;
  sortType: number;
  parent: number;
}): boolean {
  return (
    item.parent === -1 &&
    item.searchType === 1 &&
    item.sortType === 4 &&
    item.name === `#${item.word}` &&
    HONKE_DEFAULT_SEARCH_WORDS.has(item.word)
  );
}

/**
 * 本家の sortType (= sort*2 + order) を RE のソート種別へ。
 * sort: 0投稿日 1再生数 2コメント数 3コメント日時 4マイリスト数 5再生時間 / order: 0降順 1昇順。
 * 範囲外の値は投稿日の新しい順にフォールバックし、fallback=true を返す。
 */
export function mapSortType(sortType: number): { value: NNDDRESearchSortTypeValue; fallback: boolean } {
  const sort = Math.floor(sortType / 2);
  const asc = sortType % 2 === 1;
  const S = NNDDRESearchSortType;
  switch (sort) {
    case 0:
      return { value: asc ? S.REGISTERED_AT_ASC : S.REGISTERED_AT_DESC, fallback: false };
    case 1:
      return { value: asc ? S.VIEW_COUNT_ASC : S.VIEW_COUNT_DESC, fallback: false };
    case 2:
      return { value: asc ? S.COMMENT_COUNT_ASC : S.COMMENT_COUNT_DESC, fallback: false };
    case 3:
      return { value: asc ? S.LAST_COMMENT_ASC : S.LAST_COMMENT_DESC, fallback: false };
    case 4:
      return { value: asc ? S.MYLIST_COUNT_ASC : S.MYLIST_COUNT_DESC, fallback: false };
    case 5:
      return { value: asc ? S.LENGTH_ASC : S.LENGTH_DESC, fallback: false };
    default:
      return { value: S.REGISTERED_AT_DESC, fallback: true };
  }
}
