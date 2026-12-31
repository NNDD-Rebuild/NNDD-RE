import type { NNDDREVideo } from '@shared/types';
import { extractVideoIdFromPath } from '@shared/utils/videoId';
import { isCommentOnlyUri } from '@shared/utils/commentOnly';
import { NnddDatabase } from '../Database';
import { Q } from '../schema';

interface VideoRow {
  id: number;
  key: string | null;
  uri: string;
  videoName: string;
  modificationDate: number;
  creationDate: number;
  thumbUrl: string;
  playCount: number;
  time: number;
  lastPlayDate: number | null;
  yetReading: number;
  pubDate: number | null;
  isFavorite: number;
  description: string | null;
}

export interface ScanSnapshotRow {
  id: number;
  key: string | null;
  uri: string;
  modificationDate: number;
  thumbUrl: string;
  time: number;
}

interface MovedRow {
  id: number;
  key: string;
  uri: string;
}

/**
 * NNDDREVideo DAO
 * 元: src/org/mineap/nndd/library/sqlite/dao/NNDDREVideoDao.as
 */
export class VideoDao {
  constructor(private readonly db: NnddDatabase) {}

  /** 動画ファイルを持つ動画の一覧 (「コメントのみ」登録は含まない) */
  list(): NNDDREVideo[] {
    const rows = this.db.prepare(Q.SELECT_VIDEO_ALL).all() as VideoRow[];
    return rows.filter((r) => !isCommentOnlyUri(r.uri)).map((r) => this.rowToVideo(r, []));
  }

  /** 動画ファイルを持つ動画の key (動画ID。ファイル名に ID が無ければ uri) の集合。DL済みかをまとめて調べるときに使う */
  listKeys(): Set<string> {
    const rows = this.db.prepare(Q.SELECT_VIDEO_KEYS).all() as { key: string | null; uri: string }[];
    return new Set(rows.filter((r) => !isCommentOnlyUri(r.uri)).map((r) => r.key ?? r.uri));
  }

  /**
   * 全動画を取得し、それぞれにタグも結合して返す。
   * 大量データ向けに JOIN ではなく後段でまとめてバルクロードする。
   */
  listWithTags(): NNDDREVideo[] {
    return this.withTags((r) => !isCommentOnlyUri(r.uri));
  }

  /** 「コメントのみ」で取得した (動画ファイルを持たない) 動画の一覧。タグ付き */
  listCommentOnly(): NNDDREVideo[] {
    return this.withTags((r) => isCommentOnlyUri(r.uri));
  }

  private withTags(pick: (r: VideoRow) => boolean): NNDDREVideo[] {
    const rows = (this.db.prepare(Q.SELECT_VIDEO_ALL).all() as VideoRow[]).filter(pick);
    const result: NNDDREVideo[] = [];
    const tagStmt = this.db.prepare(Q.SELECT_TAGS_BY_VIDEO);
    for (const r of rows) {
      const tags = (tagStmt.all(r.id) as { tag: string }[]).map((t) => t.tag);
      result.push(this.rowToVideo(r, tags));
    }
    return result;
  }

  /**
   * @param includeCommentOnly 「コメントのみ」登録 (uri が .xml) も返すか。
   *   既定は動画ファイルを持つ動画だけ (DL済み判定・再生・スキャンはこちら)
   */
  getByKey(key: string, includeCommentOnly = false): NNDDREVideo | null {
    const row = this.db.prepare(Q.SELECT_VIDEO_BY_KEY).get(key) as
      | VideoRow
      | undefined;
    if (!row) return null;
    if (!includeCommentOnly && isCommentOnlyUri(row.uri)) return null;
    const tags = (
      this.db.prepare(Q.SELECT_TAGS_BY_VIDEO).all(row.id) as { tag: string }[]
    ).map((t) => t.tag);
    return this.rowToVideo(row, tags);
  }

  getById(id: number): NNDDREVideo | null {
    const row = this.db.prepare(Q.SELECT_VIDEO_BY_ID).get(id) as
      | VideoRow
      | undefined;
    if (!row) return null;
    const tags = (
      this.db.prepare(Q.SELECT_TAGS_BY_VIDEO).all(row.id) as { tag: string }[]
    ).map((t) => t.tag);
    return this.rowToVideo(row, tags);
  }

  insertOrUpdate(video: NNDDREVideo, dirpathId: number | null): number {
    const key = this.extractKey(video.uri);
    return this.db.transaction(() => {
      // INSERT OR REPLACE は既存行を丸ごと入れ替えるため、お気に入り状態を
      // 明示的に引き継がないとライブラリ再スキャンのたびにリセットされてしまう。
      const existing = this.db.prepare(Q.SELECT_VIDEO_FAVORITE_BY_KEY).get(key) as
        | { id: number; isFavorite: number }
        | undefined;
      // 置換で id が変わるため、旧 id に紐づくタグ関連が孤児として残らないよう先に消す。
      if (existing) this.db.prepare(Q.DELETE_VIDEO_TAGS).run(existing.id);
      const stmt = this.db.prepare(Q.INSERT_VIDEO);
      const info = stmt.run(
        key,
        video.uri,
        dirpathId,
        video.videoName,
        video.modificationDate.getTime() / 1000,
        video.creationDate.getTime() / 1000,
        video.thumbUrl,
        video.playCount,
        video.time,
        video.lastPlayDate ? video.lastPlayDate.getTime() / 1000 : null,
        video.yetReading ? 1 : 0,
        video.pubDate ? video.pubDate.getTime() / 1000 : null,
        existing?.isFavorite ?? 0,
        video.description
      );
      const id = Number(info.lastInsertRowid);
      this.setTags(id, video.tagStrings);
      return id;
    });
  }

  /**
   * ライブラリスキャンの差分判定用に、全動画 (「コメントのみ」含む) の軽量な行を返す。
   * modificationDate は秒 (REAL)。
   */
  listScanSnapshot(): ScanSnapshotRow[] {
    return this.db.prepare(Q.SELECT_VIDEO_SCAN_SNAPSHOT).all() as ScanSnapshotRow[];
  }

  /** 複数の書き込みを1トランザクションにまとめる (同期処理のみ。await をまたがないこと) */
  runInTransaction<T>(fn: () => T): T {
    return this.db.transaction(fn);
  }

  setFavorite(id: number, isFavorite: boolean): void {
    this.db.prepare(Q.UPDATE_VIDEO_FAVORITE).run(isFavorite ? 1 : 0, id);
  }

  delete(id: number): void {
    this.db.transaction(() => {
      this.db.prepare(Q.DELETE_VIDEO_TAGS).run(id);
      this.db.prepare(Q.DELETE_VIDEO).run(id);
    });
  }

  /**
   * 動画に紐づくタグを設定 (既存タグはまとめて置換)
   */
  setTags(videoId: number, tags: string[]): void {
    this.db.transaction(() => {
      this.db.prepare(Q.DELETE_VIDEO_TAGS).run(videoId);
      const insertTag = this.db.prepare(Q.INSERT_TAG);
      const selectTagId = this.db.prepare(Q.SELECT_TAG_ID);
      const insertVideoTag = this.db.prepare(Q.INSERT_VIDEO_TAG);
      for (const t of tags) {
        if (!t) continue;
        insertTag.run(t);
        const row = selectTagId.get(t) as { id: number } | undefined;
        if (row) insertVideoTag.run(videoId, row.id);
      }
    });
  }

  /**
   * dirpath (動画格納先) を挿入し、ID を返す。
   */
  ensureFileDir(dirpath: string): number {
    return this.db.transaction(() => {
      this.db.prepare(Q.INSERT_FILE).run(dirpath);
      const row = this.db.prepare(Q.SELECT_FILE_ID).get(dirpath) as
        | { id: number }
        | undefined;
      return row?.id ?? 0;
    });
  }

  /**
   * 不要な file レコードを掃除。
   */
  cleanupOrphanFiles(): void {
    this.db.prepare(Q.DELETE_UNUSED_FILE).run();
  }

  /**
   * 動画を別のフォルダへ移したときに、場所 (uri / dirpath_id) とサムネイルのパスを更新する。
   */
  relocateVideo(id: number, newUri: string, thumbUrl: string): void {
    this.db.transaction(() => {
      const row = this.db.prepare('SELECT id, key, uri FROM NNDDREVideo WHERE id = ?').get(id) as MovedRow | undefined;
      if (row) this.moveRow(row, newUri, thumbUrl);
    });
  }

  /** 1 件の場所を変える。トランザクションの中で呼ぶこと */
  private moveRow(row: MovedRow, newUri: string, thumbUrl: string | null): void {
    // 動画IDの無い動画はパスをキーにしているので、キーと、パスで残している再生位置・再生履歴も新しいパスにする
    const newKey = row.key === row.uri ? newUri : row.key;
    if (newKey !== row.key) {
      // 移動先に、もう無いファイルの登録が残っていることがある (キーは重複できない)
      for (const stale of this.db.prepare('SELECT id FROM NNDDREVideo WHERE key = ? AND id <> ?').all(newKey, row.id) as { id: number }[]) {
        this.delete(stale.id);
      }
      this.db.prepare('UPDATE OR REPLACE resume_position SET videoKey = ? WHERE videoKey = ?').run(newKey, row.key);
      this.db.prepare('UPDATE history SET videoId = ? WHERE videoId = ?').run(newKey, row.key);
    }
    this.db
      .prepare('UPDATE NNDDREVideo SET key = ?, uri = ?, thumbUrl = ?, dirpath_id = ? WHERE id = ?')
      .run(newKey, newUri, thumbUrl, this.ensureFileDir(newUri.replace(/[\\/][^\\/]+$/, '')), row.id);
  }

  /** 動画ファイルの名前や場所が変わったときに、一覧の名前とサムネイルのパスも合わせて更新する */
  updateLocation(id: number, newUri: string, thumbUrl: string): void {
    this.db.transaction(() => {
      this.relocateVideo(id, newUri, thumbUrl);
      this.db
        .prepare('UPDATE NNDDREVideo SET key = ?, videoName = ? WHERE id = ?')
        .run(this.extractKey(newUri), newUri.replace(/^.*[\\/]/, ''), id);
    });
  }

  /**
   * フォルダの移動・名前変更に合わせて、配下の動画の uri / thumbUrl の先頭部分を付け替える。
   * @returns 付け替えた動画の数
   */
  relocateFolder(oldDir: string, newDir: string): number {
    const norm = (p: string): string => p.replace(/\\/g, '/').replace(/\/+$/, '');
    const oldNorm = norm(oldDir);
    const sep = oldDir.includes('\\') ? '\\' : '/';
    const swap = (value: string): string | null => {
      const v = norm(value);
      if (v !== oldNorm && !v.startsWith(oldNorm + '/')) return null;
      const rest = v.slice(oldNorm.length).split('/').join(sep);
      return newDir.replace(/[\\/]+$/, '') + rest;
    };
    return this.db.transaction(() => {
      const rows = this.db.prepare('SELECT id, key, uri, thumbUrl FROM NNDDREVideo').all() as (MovedRow & {
        thumbUrl: string | null;
      })[];
      let count = 0;
      for (const r of rows) {
        const uri = swap(r.uri);
        if (uri === null) continue;
        const thumb = r.thumbUrl ? swap(r.thumbUrl) : null;
        this.moveRow(r, uri, thumb ?? r.thumbUrl);
        count++;
      }
      this.cleanupOrphanFiles();
      return count;
    });
  }

  /**
   * 再生回数を +1 し lastPlayDate を更新。
   * key はファイル名の `[sm12345]` から抽出した動画ID。
   */
  incrementPlayCount(key: string): void {
    this.db.prepare(Q.INCREMENT_PLAY_COUNT).run(Date.now() / 1000, key);
  }

  private rowToVideo(r: VideoRow, tags: string[]): NNDDREVideo {
    return {
      id: r.id,
      uri: r.uri,
      videoName: r.videoName,
      tagStrings: tags,
      modificationDate: new Date(r.modificationDate * 1000),
      creationDate: new Date(r.creationDate * 1000),
      thumbUrl: r.thumbUrl,
      playCount: r.playCount,
      time: r.time,
      lastPlayDate: r.lastPlayDate ? new Date(r.lastPlayDate * 1000) : null,
      yetReading: r.yetReading === 1,
      pubDate: r.pubDate ? new Date(r.pubDate * 1000) : null,
      isFavorite: r.isFavorite === 1,
      description: r.description ?? ''
    };
  }

  /**
   * URI からキー(ニコニコ動画ID部分)を抽出。
   * 元: NamedArrayLibraryManager で `[sm12345]` 形式から抽出していた。
   */
  private extractKey(uri: string): string {
    return extractVideoIdFromPath(uri) ?? uri;
  }
}
