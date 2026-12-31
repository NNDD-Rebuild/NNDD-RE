import { GitHubApi } from '@shared/constants';
import type { GistRevision, GistSummary } from '@shared/types';
import { createLogger } from '../util/Logger';
import { GitHubAuthManager } from './GitHubAuthManager';

const log = createLogger('GistClient');

export interface GistDetail {
  id: string;
  htmlUrl: string;
  description: string;
  updatedAt: string;
  /** 最新の版の SHA */
  revision?: string;
  files: Record<string, { content: string }>;
}

interface RawGist {
  id: string;
  html_url: string;
  description: string | null;
  updated_at: string;
  history?: Array<{ version: string }>;
  files: Record<string, { content?: string; truncated?: boolean; raw_url?: string }>;
}

/** Gist が無い (削除された)、または別のアカウントのもので書き換えられない */
export class GistNotFoundError extends Error {
  constructor() {
    super('GitHub 上のバックアップ (Gist) が見つかりません。削除されたか、別の GitHub アカウントのものです');
  }
}

/**
 * GitHub Gist REST API クライアント。
 * https://docs.github.com/en/rest/gists/gists
 */
export class GistClient {
  constructor(private readonly token: string) {}

  private headers(): Record<string, string> {
    return {
      Authorization: `Bearer ${this.token}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': GitHubApi.API_VERSION,
      'Content-Type': 'application/json'
    };
  }

  private async request(url: string, init?: RequestInit): Promise<Response> {
    const res = await fetch(url, { ...init, headers: this.headers() });
    if (res.status === 401) {
      GitHubAuthManager.invalidate(this.token);
      throw new Error('GitHub認証が無効です。再ログインしてください。');
    }
    // 残り回数は成功した応答にも付く。最後の 1 回で成功したものを失敗にしない
    const limited = res.headers.get('X-RateLimit-Remaining') === '0' || res.headers.has('Retry-After');
    if ((res.status === 403 || res.status === 429) && limited) {
      throw new Error('GitHub APIのレート制限に達しました。しばらく待ってから再試行してください。');
    }
    if (res.status === 404) throw new GistNotFoundError();
    if (!res.ok) {
      throw new Error(`GitHub API エラー (HTTP ${res.status})`);
    }
    return res;
  }

  private static toDetail(raw: RawGist): GistDetail {
    const files: Record<string, { content: string }> = {};
    for (const [name, file] of Object.entries(raw.files)) {
      files[name] = { content: file.content ?? '' };
    }
    return {
      id: raw.id,
      htmlUrl: raw.html_url,
      description: raw.description ?? '',
      updatedAt: raw.updated_at,
      revision: raw.history?.[0]?.version,
      files
    };
  }

  /** @param sha 省略時は最新版。指定時はそのリビジョン時点の内容を取得する */
  async get(gistId: string, sha?: string): Promise<GistDetail> {
    const url = sha
      ? `${GitHubApi.GIST_API_BASE}/${gistId}/${sha}`
      : `${GitHubApi.GIST_API_BASE}/${gistId}`;
    const res = await this.request(url);
    const raw = (await res.json()) as RawGist;
    await this.fillTruncated(raw);
    return GistClient.toDetail(raw);
  }

  /** 最新の版と更新日時だけを取得する (内容の全体は取りに行かない) */
  async getLatest(gistId: string): Promise<Pick<GistDetail, 'revision' | 'updatedAt'>> {
    const res = await this.request(`${GitHubApi.GIST_API_BASE}/${gistId}`);
    return GistClient.toDetail((await res.json()) as RawGist);
  }

  async exists(gistId: string): Promise<boolean> {
    try {
      await this.getLatest(gistId);
      return true;
    } catch (e) {
      if (e instanceof GistNotFoundError) return false;
      throw e;
    }
  }

  /** API の応答には 1 ファイル 1MB までしか入らないため、切り詰められたファイルは raw_url から全体を取り直す */
  private async fillTruncated(raw: RawGist): Promise<void> {
    for (const [name, file] of Object.entries(raw.files)) {
      if (!file.truncated) continue;
      if (!file.raw_url) throw new Error(`Gist のファイル全体を取得できません: ${name}`);
      // raw_url は API とは別のホストで、URL だけで読める。トークンは送らない
      const res = await fetch(file.raw_url);
      if (!res.ok) throw new Error(`Gist のファイル全体を取得できません: ${name} (HTTP ${res.status})`);
      file.content = await res.text();
    }
  }

  /** Gist のリビジョン (世代) 一覧を新しい順で取得 (最大100件) */
  async listRevisions(gistId: string): Promise<GistRevision[]> {
    interface RawCommit {
      version: string;
      committed_at: string;
      change_status?: { total?: number; additions?: number; deletions?: number };
    }
    const res = await this.request(`${GitHubApi.GIST_API_BASE}/${gistId}/commits?per_page=100`);
    const raws = (await res.json()) as RawCommit[];
    return raws
      .map((r) => ({
        sha: r.version,
        committedAt: r.committed_at,
        totalChanges: r.change_status?.total ?? 0
      }))
      .sort((a, b) => Date.parse(b.committedAt) - Date.parse(a.committedAt));
  }

  async create(content: string, description: string): Promise<GistDetail> {
    const res = await this.request(GitHubApi.GIST_API_BASE, {
      method: 'POST',
      body: JSON.stringify({
        description,
        public: false,
        files: {
          [GitHubApi.BACKUP_FILE_NAME]: { content }
        }
      })
    });
    const raw = (await res.json()) as RawGist;
    log.verbose('gist created:', raw.id);
    return GistClient.toDetail(raw);
  }

  async update(gistId: string, content: string): Promise<GistDetail> {
    const res = await this.request(`${GitHubApi.GIST_API_BASE}/${gistId}`, {
      method: 'PATCH',
      body: JSON.stringify({
        files: {
          [GitHubApi.BACKUP_FILE_NAME]: { content }
        }
      })
    });
    const raw = (await res.json()) as RawGist;
    log.verbose('gist updated:', raw.id);
    return GistClient.toDetail(raw);
  }

  /** 自分の Gist のうち、NNDD-RE が作成したもの (description固定文字列プレフィックス) のみ返す */
  async listCandidates(): Promise<GistSummary[]> {
    const res = await this.request(`${GitHubApi.GIST_API_BASE}?per_page=100`);
    const raws = (await res.json()) as RawGist[];
    return raws
      .filter((r) => (r.description ?? '').startsWith(GitHubApi.BACKUP_DESCRIPTION_PREFIX))
      .map((r) => ({
        id: r.id,
        description: r.description ?? '',
        updatedAt: r.updated_at,
        htmlUrl: r.html_url
      }));
  }
}
