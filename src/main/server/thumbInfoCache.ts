import fs from 'node:fs';
import { ThumbInfoXmlReader } from '../nicovideo/video/ThumbInfoXmlReader';
import { mapLimit } from '../util/concurrency';

/** ライブラリ配信の一覧に載せる、[ThumbInfo].xml の項目 */
export interface ThumbInfoSummary {
  description: string;
  viewCount: number;
  commentCount: number;
  mylistCount: number;
  ownerNickname: string;
  ownerIconUrl: string;
}

interface Entry {
  mtimeMs: number;
  size: number;
  info: ThumbInfoSummary | null;
}

const IO_CONCURRENCY = 16;

/**
 * [ThumbInfo].xml の読み込み結果。一覧を返すたびに全件を読み直さないよう、更新日時とサイズが変わるまで使い回す。
 * 読み込みは非同期で行い、件数が多くてもアプリの操作や配信を止めない
 */
export class ThumbInfoCache {
  private entries = new Map<string, Entry>();

  /** paths と同じ順で返す。ファイルが無い・読めないものは null */
  async loadAll(paths: readonly string[]): Promise<(ThumbInfoSummary | null)[]> {
    const next = new Map<string, Entry>();
    const result = new Array<ThumbInfoSummary | null>(paths.length).fill(null);
    await mapLimit(paths, IO_CONCURRENCY, async (p, i) => {
      const entry = await this.read(p);
      if (!entry) return;
      next.set(p, entry);
      result[i] = entry.info;
    });
    // 一覧から消えた動画の分は残さない
    this.entries = next;
    return result;
  }

  async load(filePath: string): Promise<ThumbInfoSummary | null> {
    const entry = await this.read(filePath);
    if (entry) this.entries.set(filePath, entry);
    return entry?.info ?? null;
  }

  private async read(filePath: string): Promise<Entry | null> {
    try {
      const { mtimeMs, size } = await fs.promises.stat(filePath);
      const cached = this.entries.get(filePath);
      if (cached && cached.mtimeMs === mtimeMs && cached.size === size) return cached;
      const parsed = ThumbInfoXmlReader.parse(await fs.promises.readFile(filePath, 'utf-8'));
      const info = parsed && {
        description: parsed.description,
        viewCount: parsed.viewCount,
        commentCount: parsed.commentCount,
        mylistCount: parsed.mylistCount,
        ownerNickname: parsed.ownerNickname,
        ownerIconUrl: parsed.ownerIconUrl
      };
      return { mtimeMs, size, info };
    } catch {
      return null;
    }
  }
}
