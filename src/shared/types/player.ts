/** ローカル再生時の付帯ファイル群 (コメントXML, サムネ画像など) */
export interface PlayerLocalFiles {
  commentXml?: string;
  ownerCommentXml?: string;
  thumbInfoXml?: string;
  thumbImage?: string;
  /** ニコニコ市場情報HTML (廃止済み、旧NNDDからの互換ファイル) */
  ichibaHtml?: string;
  /** 今コメント no 配列JSON (ストリーミング時と同等の今コメ再現用) */
  nowCommentJson?: string;
  /** ユーザーニコ割SWF (`[id][Nicowari][nm12345].swf`)。投稿者コメントの ＠CM で再生する */
  nicowari?: string[];
}

/**
 * 動画プレイヤー起動情報 (main → プレイヤーウィンドウの `nndd:player:init` で渡す)。
 *  - videoId 指定: ニコニコの動画をストリーミングする (master.m3u8経由)
 *  - localPath 指定: ローカルファイルを再生
 */
export interface OpenPlayerParams {
  /** ニコニコ動画ID (sm12345 等) — オンライン再生時のみ */
  videoId?: string;
  /** true なら、videoId の動画がライブラリにあっても、保存したファイルを使わずストリーミングする */
  preferStream?: boolean;
  /** ローカル動画ファイルパス — ローカル再生時 */
  localPath?: string;
  /**
   * localPath が、拡張子と中身が違う旧ファイルを正しい拡張子で複製したキャッシュのとき、元のファイルのパス。
   * 動画ID・タイトル・フォルダ内の位置は元のファイルで判断する
   */
  originalPath?: string;
  /** フォルダ連続再生用: ソート済みローカルパス一覧 */
  folderPlaylist?: string[];
  /** 検索結果連続再生用: videoId の配列 */
  searchPlaylist?: string[];
  /** searchPlaylist の動画の題名 (videoId → 題名)。プレイヤーの「プレイリスト」タブに出す */
  searchPlaylistTitles?: Record<string, string>;
  /** LANライブラリのHTTPストリーミングURL (例: http://192.168.x.x:12345/NNDDServer/sm123) */
  streamUrl?: string;
  localFiles?: PlayerLocalFiles;
  /** フォルダ内連続再生を有効にして開く (ライブラリの連続再生ボタン用。設定の保存はしない) */
  enableFolderAutoNext?: boolean;
  /**
   * フォルダ内連続再生を無効にして開く (設定の保存はしない)。
   * 検索・ランキング等から動画IDで開き、ライブラリの DL 済みファイルに解決された場合に付く。
   * ライブラリ以外の画面での連続再生 (検索結果・シリーズ等) が、フォルダ内の次の動画に取られないようにする。
   */
  disableFolderAutoNext?: boolean;
  /** 前へ / 次への操作による遷移か。フォルダ内連続再生の状態を、設定に戻さず引き継ぐ */
  keepFolderAutoNext?: boolean;
  /** 自動再生による遷移か (true なら最小化中のウィンドウを前面に出さない) */
  autoNext?: boolean;
  /** 音声のみ再生モード */
  audioOnly?: boolean;
  /** audioOnly が拡張子 (.m4a) から自動判定されたものか (連続再生・スキップで次の動画へ引き継がない) */
  audioOnlyDetected?: boolean;
  /** レジューム再生開始秒数 (VIDEO_OPEN_PLAYER ハンドラが DB から解決してセット) */
  resumeSec?: number;
}
