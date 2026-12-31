import fs from 'node:fs';
import path from 'node:path';
import { app } from 'electron';
import { createLogger } from '../../util/Logger';
import { getConfigStore } from '../../config/ConfigStore';

const log = createLogger('MovieCache');

/**
 * 動画キャッシュのフォルダの管理。
 * 中身は LocalTranscodeCache が作る変換結果と、以前のバージョンが yt-dlp でのストリーミング再生のために保存した動画
 * (今は新しく作らないが、残っていれば再生に使う)。
 */
export class MovieCache {

  /** ストリーミングキャッシュのサイズ上限 (固定値) */
  private static readonly MAX_SIZE_MB = 2000;

  /**
   * ストリーミングキャッシュの保存先。
   * 以前は `app.getPath('temp')/nndd-stream` (アプリ起動/終了で全消去) だったが、
   * 「キャッシュとして残してシーク可能に」という要件のため、
   * `app.getPath('userData')/cache/movie` に永続化する。
   */
  static cacheDir(): string {
    const custom = getConfigStore().get('cacheRoot');
    if (custom) {
      const dir = path.join(custom, 'cache', 'movie');
      try {
        fs.mkdirSync(dir, { recursive: true });
        return dir;
      } catch (e) {
        // ドライブが外れているなど。キャッシュが使えないだけで、再生まで失敗させない
        if (!this.warnedCustomDir) log.warn('the cache folder is not available, using the default:', dir, e);
        this.warnedCustomDir = true;
      }
    }
    const dir = path.join(app.getPath('userData'), 'nndd-cache', 'movie');
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  }
  /** 保存先を使えないことをログに残したか (再生のたびに残さない) */
  private static warnedCustomDir = false;

  /**
   * 全キャッシュファイルを削除 (ユーザー操作によるキャッシュクリア用)。
   * 自動では呼ばない。
   */
  static cleanupAll(): void {
    for (const { path: p } of this.entries()) {
      try {
        fs.unlinkSync(p);
      } catch (e) {
        log.warn('cleanup failed', p, e);
      }
    }
  }

  /**
   * キャッシュ内の全ファイル (transcoded などのサブフォルダも含む)。
   * 元の動画と実体を共有しているハードリンクは、消しても空きが増えないので 0 バイトと数える
   */
  private static entries(): { path: string; size: number; mtime: number }[] {
    const dir = this.cacheDir();
    const out: { path: string; size: number; mtime: number }[] = [];
    let names: string[];
    try {
      names = fs.readdirSync(dir, { recursive: true, encoding: 'utf8' });
    } catch (e) {
      log.warn('cache dir read failed', e);
      return out;
    }
    for (const name of names) {
      const p = path.join(dir, name);
      try {
        const stat = fs.statSync(p);
        if (stat.isFile()) out.push({ path: p, size: stat.nlink > 1 ? 0 : stat.size, mtime: stat.mtimeMs });
      } catch {
        // 集計中に消えたファイルは数えない
      }
    }
    return out;
  }

  /** キャッシュのファイル数と合計サイズ (バイト) */
  static usage(): { fileCount: number; sizeBytes: number } {
    const entries = this.entries();
    return { fileCount: entries.length, sizeBytes: entries.reduce((s, e) => s + e.size, 0) };
  }

  /**
   * 既存キャッシュのパスを返す。なければ null。
   */
  static getCachedPath(videoId: string): string | null {
    const dir = this.cacheDir();
    const existing = fs.readdirSync(dir).find(
      (f) => f === `${videoId}.mp4` || f.startsWith(`${videoId}_`)
    );
    const cached = existing ? path.join(dir, existing) : null;
    this.evictIfNeeded(cached);
    return cached;
  }

  /** 上限 (MAX_SIZE_MB) 超過時に古いファイルから削除する。これから使う keep は残す */
  static evictIfNeeded(keep: string | null = null): void {
    const maxBytes = this.MAX_SIZE_MB * 1024 * 1024;
    const entries = this.entries().sort((a, b) => a.mtime - b.mtime);
    let total = entries.reduce((s, e) => s + e.size, 0);
    for (const entry of entries) {
      if (total <= maxBytes) break;
      if (entry.size === 0 || entry.path === keep) continue;
      try {
        fs.unlinkSync(entry.path);
        total -= entry.size;
      } catch (e) {
        log.warn('evict failed', entry.path, e);
      }
    }
  }
}
