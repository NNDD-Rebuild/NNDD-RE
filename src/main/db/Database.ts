import Database from 'better-sqlite3';
import path from 'node:path';
import fs from 'node:fs';
import { CREATE_TABLES, DB_SCHEMA_VERSION, Q } from './schema';
import { extractVideoIdFromPath, isLegacyVideoId, isVideoId } from '@shared/utils/videoId';
import { createLogger } from '../util/Logger';

const log = createLogger('DB');

/** 移行の前に取る控えの、ファイル名の末尾 */
export const DB_BACKUP_SUFFIX = '.before-migration.bak';

/**
 * better-sqlite3 ラッパー。
 * 元: src/org/mineap/nndd/library/sqlite/DbAccessHelper.as
 *
 * - 起動時にスキーマを生成 (CREATE TABLE IF NOT EXISTS)
 * - バージョン差分を検出した場合にマイグレーション (今後拡張)
 */
export class NnddDatabase {
  private db: Database.Database;

  constructor(private readonly dbPath: string, onNetwork = false) {
    const dir = path.dirname(dbPath);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
    this.db = new Database(dbPath);
    try {
      // WAL は、ネットワーク上のファイルでは正しく働かない
      this.db.pragma(`journal_mode = ${onNetwork ? 'DELETE' : 'WAL'}`);
      this.db.pragma('foreign_keys = ON');
      this.backupBeforeMigration();
      this.initialize();
    } catch (e) {
      // 開いたままだと、Windows では壊れたファイルを別名にして残せない
      this.db.close();
      throw e;
    }
  }

  private initialize(): void {
    this.db.transaction(() => {
      for (const sql of CREATE_TABLES) {
        this.db.exec(sql);
      }
      const current = this.db.prepare(Q.SELECT_VERSION).get() as
        | { version: string }
        | undefined;
      if (!current) {
        this.db.prepare(Q.INSERT_VERSION).run(DB_SCHEMA_VERSION);
      } else if (current.version !== DB_SCHEMA_VERSION) {
        this.migrate(current.version, DB_SCHEMA_VERSION);
        this.db.prepare(Q.INSERT_VERSION).run(DB_SCHEMA_VERSION);
      }
      // 登録キーの一意制約。カラムの追加 (migrate) の後でないと既存 DB で失敗するので、ここで作る
      this.db.exec(
        `CREATE UNIQUE INDEX IF NOT EXISTS playlist_sync_key_idx ON playlist (syncKey) WHERE syncKey IS NOT NULL;`
      );
    })();
  }

  private migrate(from: string, _to: string): void {
    log.info(`migrating from ${from}`);
    // v4 → v5: isEconomy カラム削除 (SQLite 3.35+)
    if (Number(from) <= 4 && this.columns('NNDDREVideo').has('isEconomy')) {
      this.db.exec(`ALTER TABLE NNDDREVideo DROP COLUMN isEconomy;`);
      log.info('dropped isEconomy column');
    }
    // v5 → v6: mylist / playlist に icon、v6 → v7: NNDDREVideo に description (オフライン全文検索用) を追加
    if (Number(from) <= 6) {
      this.addColumn('mylist', 'icon', 'TEXT');
      this.addColumn('playlist', 'icon', 'TEXT');
      this.addColumn('NNDDREVideo', 'isFavorite', 'INTEGER DEFAULT 0');
      this.addColumn('NNDDREVideo', 'description', 'TEXT');
    }
    // v7 → v8: history に watchSeconds カラム追加 (実測視聴時間)
    if (Number(from) <= 7) this.addColumn('history', 'watchSeconds', 'REAL DEFAULT 0');
    // v9 → v10: schedule に targetType / targetId カラム追加 (シリーズ/フォロー投稿者自動DL対応)
    if (Number(from) <= 9) {
      this.addColumn('schedule', 'targetType', "TEXT DEFAULT 'mylist'");
      this.addColumn('schedule', 'targetId', 'TEXT');
    }
    // v10 → v11: mylist に parentUrl カラム追加 (フォルダ階層)
    if (Number(from) <= 10) this.addColumn('mylist', 'parentUrl', 'TEXT');
    // v11 → v12: 欠番 (マイリストの同期フラグは廃止。自分のマイリストは所有確認だけで書き込めるため)
    // v12 → v13: playlist に serverMylistId カラム追加 (ニコニコ側マイリストとの同期)
    if (Number(from) <= 12) this.addColumn('playlist', 'serverMylistId', 'TEXT');
    // v13 → v14: playlist に syncKey カラム追加 (別の PC でも同じプレイリストだと見分ける登録キー)
    if (Number(from) <= 13) this.addColumn('playlist', 'syncKey', 'TEXT');
    // v14 → v15: nico_watch_history を (videoId, watchedAt) 単位に変更 (同じ動画を複数回見た履歴を本家と同じく別項目で持つ)。
    // 本家は保存期間 (一般30日 / プレミアム180日) を過ぎた履歴を消すので、ローカルにしか無い古い履歴を失わないよう既存行は引き継ぐ
    if (Number(from) <= 14) {
      const cols = this.columns('nico_watch_history');
      if (cols.size > 0 && !cols.has('id')) {
        this.db.exec(`ALTER TABLE nico_watch_history RENAME TO nico_watch_history_old;`);
        const create = CREATE_TABLES.find((sql) => sql.includes('CREATE TABLE IF NOT EXISTS nico_watch_history'));
        if (create) this.db.exec(create);
        this.db.exec(
          `INSERT OR IGNORE INTO nico_watch_history (videoId, title, thumbnailUrl, watchedAt, fetchedAt)
           SELECT videoId, title, thumbnailUrl, COALESCE(watchedAt, 0), fetchedAt FROM nico_watch_history_old;`
        );
        this.db.exec(`DROP TABLE nico_watch_history_old;`);
        log.info('migrated nico_watch_history to (videoId, watchedAt) key');
      }
    }
    // v15 → v16: schedule に makeSubfolder カラム追加 (自動DLで対象名のサブフォルダを作る)
    if (Number(from) <= 15) this.addColumn('schedule', 'makeSubfolder', 'INTEGER DEFAULT 0');
    // v16 → v17: saved_search に parentId / isDir カラム追加 (保存検索のフォルダ分け)
    if (Number(from) <= 16) {
      this.addColumn('saved_search', 'parentId', 'TEXT');
      this.addColumn('saved_search', 'isDir', 'INTEGER DEFAULT 0');
    }
    // v17 → v18: マルチアカウント対応。マイリスト・マイリスト履歴・プレイリスト・スケジュールをアカウントごとに持つ。
    // 既存の行は account='' (未割り当て) にして、最初にログインしたアカウントへ後で引き継ぐ (LibraryManager.adoptUnscopedData)
    if (Number(from) <= 17) {
      // url / id の一意制約を account 付きにするため、SQLite では表を作り直すしかない
      for (const table of ['mylist', 'mylist_history', 'playlist_sync_dismissed', 'schedule']) {
        this.rebuildWithAccount(table);
      }
      // playlist は playlist_item などが id で参照するので、表は作り直さず列だけ足す
      this.addColumn('playlist', 'account', "TEXT NOT NULL DEFAULT ''");
      log.info('added account scope to mylist / mylist_history / playlist / playlist_sync_dismissed / schedule');
    }
    // v18 → v19: コメントNGとニコ動視聴履歴もアカウントごとにする (サーバー側のNG・履歴と同期するため)。
    // 既存の行は account='' にして、ログインしたアカウントへ後で引き継ぐ (LibraryManager.adoptUnscopedData)
    if (Number(from) <= 18) {
      for (const table of ['ng_list', 'nico_watch_history']) {
        this.rebuildWithAccount(table);
      }
      log.info('added account scope to ng_list / nico_watch_history');
    }
    // v19 → v20: schedule に activeSince カラム追加 (これより前の設定時刻は、取り逃がしとして実行しない)
    if (Number(from) <= 19) {
      this.addColumn('schedule', 'activeSince', 'REAL');
      this.db.prepare(`UPDATE schedule SET activeSince = ? WHERE activeSince IS NULL;`).run(Date.now() / 1000);
    }
    // v20 → v21: フォルダ名の [sm9] などを動画のキーにしていた行を直す
    if (Number(from) <= 20) this.fixVideoKeys();
    // v21 → v22: ショート動画 (ss) を動画IDとして扱う前に、パスをキーにして登録していた行を直す
    if (Number(from) <= 21) this.fixVideoKeys((key) => /^ss\d+$/.test(key));
    // v22 → v23: mylist に videoIds カラム追加 (未再生の件数を数えるため、中の動画を覚えておく)
    if (Number(from) <= 22) this.addColumn('mylist', 'videoIds', 'TEXT');
    // v23 → v24: 昔の種類と数字だけの ID を動画IDとして扱う前に、パスをキーにして登録していた行を直す
    if (Number(from) <= 23) this.fixVideoKeys(isLegacyVideoId);
    // v24 → v25: 題名の中の [sm9] などを動画のキーにしていた行を直す
    if (Number(from) <= 24) this.fixVideoKeys(isVideoId);
  }

  /**
   * 動画のキーを、ファイル名の ID から付け直す。正しいキーの行が既にあれば、誤っている方を消す。
   * 同じフォルダの動画が 1 件にまとめられて消えた分は、次のスキャンで登録される
   * @param only 付け直した後のキーで対象を絞る (省略時はすべて)
   */
  private fixVideoKeys(only: (newKey: string) => boolean = () => true): void {
    const rows = this.db.prepare(`SELECT id, key, uri FROM NNDDREVideo;`).all() as { id: number; key: string; uri: string }[];
    const wrong = rows
      .map((r) => ({ ...r, newKey: extractVideoIdFromPath(r.uri) ?? r.uri }))
      .filter((r) => r.newKey !== r.key && only(r.newKey));
    // 直す行どうしでキーが重ならないよう、先に一時的なキーへ移す
    for (const r of wrong) this.db.prepare(`UPDATE NNDDREVideo SET key = ? WHERE id = ?;`).run(`fix:${r.id}`, r.id);
    for (const r of wrong) {
      if (this.db.prepare(`SELECT 1 FROM NNDDREVideo WHERE key = ?;`).get(r.newKey)) {
        this.db.prepare(Q.DELETE_VIDEO_TAGS).run(r.id);
        this.db.prepare(Q.DELETE_VIDEO).run(r.id);
      } else {
        this.db.prepare(`UPDATE NNDDREVideo SET key = ? WHERE id = ?;`).run(r.newKey, r.id);
      }
    }
    if (wrong.length > 0) log.info(`fixed ${wrong.length} video key(s)`);
  }

  private columns(table: string): Set<string> {
    const rows = this.db.prepare(`PRAGMA table_info(${table});`).all() as { name: string }[];
    return new Set(rows.map((c) => c.name));
  }

  /**
   * 列が無ければ追加する。ディスク不足などの失敗は例外のまま投げ、移行全体を巻き戻す
   * (握り潰して版番号だけ進めると、列が無いまま二度と追加されない)
   */
  private addColumn(table: string, column: string, definition: string): void {
    if (this.columns(table).has(column)) return;
    this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition};`);
    log.info(`added ${table}.${column} column`);
  }

  /** 古い版の DB なら、移行する前に控えを取る (1 世代だけ。取れなくても移行は続ける) */
  private backupBeforeMigration(): void {
    if (!this.columns('version').has('version')) return;
    const current = this.db.prepare(Q.SELECT_VERSION).get() as { version: string } | undefined;
    if (!current || current.version === DB_SCHEMA_VERSION) return;
    const dest = this.dbPath + DB_BACKUP_SUFFIX;
    try {
      // WAL に残っている分を本体へ書き込んでから写す
      this.db.pragma('wal_checkpoint(TRUNCATE)');
      fs.copyFileSync(this.dbPath, dest);
      log.info(`backed up DB v${current.version} to ${dest}`);
    } catch (e) {
      log.warn('DB backup before migration failed:', e);
    }
  }

  /** account カラムを持つ定義で表を作り直し、既存の行は account='' で引き継ぐ (既に account があれば何もしない) */
  private rebuildWithAccount(table: string): void {
    const oldCols = this.columns(table);
    if (oldCols.size === 0 || oldCols.has('account')) return;
    const create = CREATE_TABLES.find((sql) => sql.includes(`CREATE TABLE IF NOT EXISTS ${table} (`));
    if (!create) throw new Error(`CREATE TABLE definition not found: ${table}`);
    this.db.exec(`ALTER TABLE ${table} RENAME TO ${table}_old;`);
    this.db.exec(create);
    const newCols = this.columns(table);
    const list = [...oldCols].filter((n) => newCols.has(n)).join(', ');
    this.db.exec(`INSERT OR IGNORE INTO ${table} (${list}) SELECT ${list} FROM ${table}_old;`);
    this.db.exec(`DROP TABLE ${table}_old;`);
  }

  /** プリペアドステートメントの取得 */
  prepare(sql: string): Database.Statement {
    return this.db.prepare(sql);
  }

  /** トランザクション実行 */
  transaction<T>(fn: () => T): T {
    return this.db.transaction(fn)();
  }

  /** 接続を閉じる */
  close(): void {
    this.db.close();
  }

  /** 内部の better-sqlite3 インスタンス (上級者用) */
  get raw(): Database.Database {
    return this.db;
  }
}
