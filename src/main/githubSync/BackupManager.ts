import { randomUUID, createHash } from 'node:crypto';
import path from 'node:path';
import { app } from 'electron';
import { GitHubApi } from '@shared/constants';
import type { BackupAccountData, BackupPayload, BackupResult, DataScope, GistRevision, GistSummary, SyncProfile } from '@shared/types';
import { BACKUP_SCHEMA_VERSION, DEFAULT_DATA_SCOPE } from '@shared/types';
import { LibraryManager } from '../db/LibraryManager';
import { fillConfigDefaults, getConfigStore, type NnddConfig } from '../config/ConfigStore';
import { applyConfigToMain } from '../config/applyConfig';
import { GitHubAuthManager } from '../github/GitHubAuthManager';
import { GistClient, GistNotFoundError, type GistDetail } from '../github/GistClient';
import { toPortableImageUrl } from '../util/imageOrigin';
import { runExclusive } from '../util/KeyedMutex';
import { createLogger } from '../util/Logger';
import { AccountManager } from '../nicovideo/auth/AccountManager';
import { toUserFriendlyErrorMessage } from '@shared/utils/errorMessage';

const log = createLogger('BackupManager');

/** 版を記録していない (古いアプリで同期した) プロファイルで、Gist の更新日時と比べるときに許す時計のずれ */
const CLOCK_SKEW_MS = 5 * 60_000;

/**
 * GitHub との同期を 1 つずつ行うためのキー。
 * 重なると、送信中の内容を「届いていない」と判断して、自分が送った版を別の PC のものと取り違える
 */
const SYNC_LOCK = 'github-sync';

const RESTORED_PAST_MESSAGE =
  '過去の版を復元したため、自動アップロードを止めています。今の内容を最新の版にするにはアップロード、復元をやめて最新の版に戻すにはダウンロードを行ってください';

/**
 * バックアップに含める設定キーのホワイトリスト。
 * 機微情報 (auth.*, developer.*, githubSync.*) と端末固有パス (libraryRoot 等)、
 * モニタ構成依存 (ui.window) は意図的に除外する。
 */
const SYNCABLE_CONFIG_KEYS: (keyof NnddConfig)[] = [
  'maxConcurrentDownloads',
  'downloadRetryCount',
  'downloadCooldownMs',
  'downloadEasyComments',
  'downloadAllComments',
  'downloadLiveToSubfolder',
  'comment429RetryWaitSec',
  'hideWatchHistory',
  'openLinksInApp',
  'player',
  'httpServer',
  'remoteNndd',
  'tray',
  'imageCache',
  'logLevel'
];

/**
 * GitHub Gist を使ったバックアップ・同期の中核ロジック。
 * プロファイル管理 + バックアップペイロードの構築・適用 + アップロード/ダウンロード実行。
 */
export class BackupManager {
  constructor(private readonly library: LibraryManager) {}

  // --- プロファイル CRUD ---

  listProfiles(): SyncProfile[] {
    return getConfigStore().get('githubSync').profiles;
  }

  getActiveProfileId(): string | null {
    return getConfigStore().get('githubSync').activeProfileId;
  }

  addProfile(name: string): SyncProfile {
    const profile: SyncProfile = {
      id: randomUUID(),
      name,
      gistId: null,
      dataScope: { ...DEFAULT_DATA_SCOPE },
      lastSyncedAt: null,
      lastSyncDirection: null,
      autoUploadEnabled: false
    };
    const cfg = getConfigStore().get('githubSync');
    getConfigStore().set('githubSync', { ...cfg, profiles: [...cfg.profiles, profile] });
    return profile;
  }

  updateProfile(id: string, patch: Partial<SyncProfile>): SyncProfile {
    const cfg = getConfigStore().get('githubSync');
    let updated: SyncProfile | undefined;
    const profiles = cfg.profiles.map((p) => {
      if (p.id !== id) return p;
      updated = { ...p, ...patch, id: p.id };
      return updated;
    });
    if (!updated) throw new Error('プロファイルが見つかりません');
    getConfigStore().set('githubSync', { ...cfg, profiles });
    return updated;
  }

  removeProfile(id: string): void {
    const cfg = getConfigStore().get('githubSync');
    const profiles = cfg.profiles.filter((p) => p.id !== id);
    const activeProfileId = cfg.activeProfileId === id ? null : cfg.activeProfileId;
    const gistId = cfg.profiles.find((p) => p.id === id)?.gistId;
    const ignoredGistIds = [...new Set([...(cfg.ignoredGistIds ?? []), ...(gistId ? [gistId] : [])])];
    getConfigStore().set('githubSync', { ...cfg, profiles, activeProfileId, ignoredGistIds });
  }

  setActiveProfile(id: string | null): void {
    const cfg = getConfigStore().get('githubSync');
    getConfigStore().set('githubSync', { ...cfg, activeProfileId: id });
  }

  linkExistingGist(profileId: string, gistId: string): SyncProfile {
    const cfg = getConfigStore().get('githubSync');
    const ignoredGistIds = (cfg.ignoredGistIds ?? []).filter((id) => id !== gistId);
    getConfigStore().set('githubSync', { ...cfg, ignoredGistIds });
    // 別の Gist との同期の記録は引き継がない
    return this.updateProfile(profileId, {
      gistId,
      lastSyncedAt: null,
      lastSyncDirection: null,
      lastUploadedContentHash: undefined,
      pendingUploadHash: undefined,
      lastSyncedRevision: undefined,
      restoredPastRevision: undefined,
      autoUploadBlocked: undefined
    });
  }

  /**
   * GitHubログイン直後などに呼び、GitHub上にある自アプリ作成のGistのうち
   * まだどのローカルプロファイルにも紐付いていないものを新規プロファイルとして取り込む (この PC で削除したものを除く)。
   * 別端末で作成したバックアップを、ログインしただけで一覧に反映させるための補助。
   */
  importProfilesFromGitHub(): Promise<SyncProfile[]> {
    return runExclusive(SYNC_LOCK, () => this.importUnlinkedGists());
  }

  private async importUnlinkedGists(): Promise<SyncProfile[]> {
    const token = GitHubAuthManager.getToken();
    if (!token) return [];

    let candidates: GistSummary[];
    try {
      // 応答を受け取れなかった新規作成の Gist を、別のプロファイルとして取り込まないよう、先に元のプロファイルへ紐付ける
      for (const p of this.listProfiles()) if (!p.gistId) await this.settlePendingUpload(token, p);
      candidates = await new GistClient(token).listCandidates();
    } catch (e) {
      log.warn('import profiles from github failed:', e);
      return [];
    }

    const cfg = getConfigStore().get('githubSync');
    const linkedGistIds = new Set(
      cfg.profiles.map((p) => p.gistId).filter((id): id is string => !!id)
    );
    const ignored = new Set(cfg.ignoredGistIds ?? []);
    const unlinked = candidates.filter((g) => !linkedGistIds.has(g.id) && !ignored.has(g.id));
    if (unlinked.length === 0) return [];

    const imported: SyncProfile[] = unlinked.map((g) => ({
      id: randomUUID(),
      name: this.profileNameFromGistDescription(g.description),
      gistId: g.id,
      dataScope: { ...DEFAULT_DATA_SCOPE },
      lastSyncedAt: null,
      lastSyncDirection: null,
      autoUploadEnabled: false
    }));

    getConfigStore().set('githubSync', { ...cfg, profiles: [...cfg.profiles, ...imported] });
    log.info(`imported ${imported.length} profile(s) from GitHub Gist`);
    return imported;
  }

  private profileNameFromGistDescription(description: string): string {
    const prefix = `${GitHubApi.BACKUP_DESCRIPTION_PREFIX}: `;
    const name = description.startsWith(prefix) ? description.slice(prefix.length).trim() : '';
    return name || 'インポート済みプロファイル';
  }

  private getProfile(profileId: string): SyncProfile {
    const profile = this.listProfiles().find((p) => p.id === profileId);
    if (!profile) throw new Error('プロファイルが見つかりません');
    return profile;
  }

  // --- ペイロード構築・適用 ---

  buildPayload(scope: DataScope): BackupPayload {
    const payload: BackupPayload = {
      schemaVersion: BACKUP_SCHEMA_VERSION,
      exportedAt: new Date().toISOString(),
      appVersion: app.getVersion(),
      scope
    };

    if (scope.config) {
      const store = getConfigStore();
      const config: Record<string, unknown> = {};
      for (const key of SYNCABLE_CONFIG_KEYS) {
        config[key] = store.get(key);
      }
      // 公開範囲に関わる設定は端末固有。他端末へ同期しない
      const {
        allowedHosts: _ah,
        bindMode: _bm,
        allowExternal: _ae,
        shareAccountCookies: _sc,
        ...httpSync
      } = store.get('httpServer');
      config['httpServer'] = httpSync;
      // ウィンドウの位置はモニタの構成によるため、同期しない
      const { commentWindowBounds: _cb, windowBounds: _wb, ...playerSync } = store.get('player');
      config['player'] = playerSync;
      payload.config = config;
    }

    if (scope.ngList) {
      payload.ngList = {
        comments: this.library.ngListDao.listComment(AccountManager.key),
        tags: this.library.ngListDao.listTags(),
        ups: this.library.ngListDao.listUps()
      };
    }

    // マイリスト・スケジュール・プレイリスト・コメントNGはアカウントごと。データのあるアカウントすべてを accounts に入れ、
    // 形式 1 のアプリでも読めるよう、今のアカウント分は従来の myList / schedule / playlist にも重ねる
    if (scope.myList || scope.schedule || scope.playlist || scope.ngList) {
      const current = AccountManager.key;
      const keys = new Set([
        ...this.library.listAccountsWithData(),
        ...(scope.ngList ? this.library.ngListDao.listAccounts() : []),
        current
      ]);
      const accounts: Record<string, BackupAccountData> = {};
      for (const account of keys) accounts[account] = this.buildAccountData(account, scope);
      payload.accounts = accounts;
      const own = accounts[current];
      if (scope.myList) payload.myList = own?.myList ?? [];
      if (scope.schedule) payload.schedule = own?.schedule ?? [];
      if (scope.playlist) payload.playlist = own?.playlist ?? [];
    }

    if (scope.savedSearch) {
      payload.savedSearch = this.library.searchDao.list();
    }

    if (scope.history) {
      // 動画IDの無いローカルファイルの履歴は、videoId がファイルのパスになっている。別の PC では使えず、ユーザー名も含むので送らない
      const portable = this.library.historyDao
        .listAll()
        .filter((h) => !path.win32.isAbsolute(h.videoId) && !path.posix.isAbsolute(h.videoId));
      payload.history = portable.map((h) => ({
        videoId: h.videoId,
        title: h.title,
        thumbnailUrl: toPortableImageUrl(h.thumbnailUrl),
        watchedAt: h.watchedAt.toISOString(),
        isLocal: h.isLocal,
        watchSeconds: h.watchSeconds
      }));
    }

    return payload;
  }

  /** 1 アカウント分のマイリスト・スケジュール・プレイリスト・コメントNG */
  private buildAccountData(account: string, scope: DataScope): BackupAccountData {
    const data: BackupAccountData = {};
    if (scope.ngList) data.ngComments = this.library.ngListDao.listComment(account);
    if (scope.myList) {
      data.myList = this.library.myListDao.list(account).map((m) => ({
        url: m.myListUrl,
        name: m.myListName,
        type: m.type,
        isDir: m.isDir,
        parentUrl: m.parentUrl ?? null,
        icon: m.icon ?? null
      }));
    }
    if (scope.schedule) {
      data.schedule = this.library.scheduleDao.list(account).map((s) => ({
        id: s.id,
        name: s.name,
        targetType: s.targetType,
        targetMyListUrl: s.targetMyListUrl,
        targetId: s.targetId,
        daysOfWeek: s.daysOfWeek,
        time: s.time,
        enabled: s.enabled,
        makeSubfolder: s.makeSubfolder
      }));
    }
    if (scope.playlist) {
      data.playlist = this.library.playlistDao.list(account).map((p) => ({
        name: p.name,
        icon: p.icon ?? null,
        serverMylistId: p.serverMylistId ?? null,
        syncKey: p.syncKey ?? null,
        items: this.library.playlistDao.getItems(p.id).map((it) => ({
          videoId: it.videoId,
          title: it.title,
          thumbnailUrl: toPortableImageUrl(it.thumbnailUrl),
          lengthSec: it.lengthSec
        }))
      }));
    }
    return data;
  }

  /** 1 アカウント分を置き換える。呼び出し側でトランザクションに入れること */
  private applyAccountData(account: string, data: BackupAccountData, scope: DataScope, applied: DataScope): void {
    if (scope.ngList && data.ngComments) {
      this.library.ngListDao.clearComments(account);
      for (const c of data.ngComments) this.library.ngListDao.addComment(account, c);
      applied.ngList = true;
    }
    if (scope.myList && data.myList) {
      // 残るものは消さずに上書きする (消すと、中の動画の記録がなくなり未再生の件数が出なくなる)
      const urls = new Set(data.myList.map((m) => m.url));
      const icons = new Map<string, string | null | undefined>();
      for (const m of this.library.myListDao.list(account)) {
        icons.set(m.myListUrl, m.icon);
        if (!urls.has(m.myListUrl)) this.library.myListDao.remove(account, m.myListUrl);
      }
      for (const m of data.myList) {
        this.library.myListDao.upsert(account, {
          myListUrl: m.url,
          myListName: m.name,
          type: m.type,
          isDir: m.isDir,
          parentUrl: m.parentUrl ?? null,
          // アイコンの入っていないバックアップ (古いアプリで作成) では、今のアイコンを残す
          icon: m.icon === undefined ? icons.get(m.url) : m.icon,
          unPlayVideoCount: 0,
          myListVideoIds: {}
        });
      }
      applied.myList = true;
    }
    if (scope.schedule && data.schedule) {
      const dao = this.library.scheduleDao;
      // 残っているものは実行の記録を引き継ぐ (消すと、起動していなかった間の分を拾えない・同じ日に二重に実行する)
      const current = new Map(dao.list(account).map((s) => [s.id, s]));
      const ids = new Set(data.schedule.map((s) => s.id));
      for (const id of current.keys()) if (!ids.has(id)) dao.remove(account, id);
      for (const s of data.schedule) {
        dao.upsert(account, {
          id: s.id,
          name: s.name,
          targetType: s.targetType || 'mylist',
          targetMyListUrl: s.targetMyListUrl,
          targetId: s.targetId || '',
          daysOfWeek: s.daysOfWeek,
          time: s.time,
          enabled: s.enabled,
          makeSubfolder: s.makeSubfolder ?? false,
          lastRun: current.get(s.id)?.lastRun ?? null
        });
      }
      applied.schedule = true;
    }
    if (scope.playlist && data.playlist) {
      const dao = this.library.playlistDao;
      // 同期の情報が無いバックアップ (古いアプリで作成・同期を始める前) では、今の同名のプレイリストの同期とアイコンを引き継ぐ。
      // 同期が外れると、もう一度同期したときにニコニコ側へ同じマイリストが重複して作られる
      const playlists = dao.list(account);
      const current = new Map(playlists.map((p) => [p.name, p]));
      // ライブラリ内のサムネイルはバックアップに入らないので、今の項目から引き継ぐ
      const thumbnails = new Map<string, string>();
      for (const p of playlists) {
        for (const it of dao.getItems(p.id)) if (it.thumbnailUrl) thumbnails.set(it.videoId, it.thumbnailUrl);
      }
      dao.clearAll(account);
      for (const p of data.playlist) {
        const created = dao.create(account, p.name);
        const before = current.get(p.name);
        const icon = p.icon ?? before?.icon;
        if (icon) dao.updateIcon(created.id, icon);
        const link = p.syncKey && p.serverMylistId ? p : before;
        if (link?.syncKey && link.serverMylistId) dao.restoreLink(created.id, account, link.serverMylistId, link.syncKey);
        for (const item of p.items) {
          dao.addVideo(created.id, { ...item, thumbnailUrl: item.thumbnailUrl || (thumbnails.get(item.videoId) ?? '') });
        }
      }
      applied.playlist = true;
    }
  }

  /** ローカルデータへ全置換 (ミラー) 適用。視聴履歴だけは追加。呼び出し前に破壊的操作であることをUI側で確認済みとする。 */
  applyPayload(payload: BackupPayload, scope: DataScope): DataScope {
    const applied: DataScope = {
      config: false,
      ngList: false,
      myList: false,
      schedule: false,
      savedSearch: false,
      playlist: false,
      history: false
    };

    if (scope.config && payload.config) {
      const store = getConfigStore();
      for (const key of SYNCABLE_CONFIG_KEYS) {
        if (key in payload.config) {
          if (key === 'httpServer') {
            // 復元で公開範囲の設定が黙って変わらないよう、ローカルの値を保持する
            const local = store.get('httpServer');
            const incoming = payload.config[key] as Record<string, unknown>;
            store.set('httpServer', {
              ...incoming,
              // 過去のバックアップに含まれていても、Cookie 共有はローカルの値を保持する
              shareAccountCookies: local.shareAccountCookies,
              allowedHosts: local.allowedHosts,
              bindMode: local.bindMode,
              // bindMode が無い設定では allowExternal が公開範囲を決めるため、これもローカルの値を保持する
              allowExternal: local.allowExternal
            } as never);
          } else if (key === 'player') {
            const incoming = payload.config[key] as Record<string, unknown>;
            const { commentWindowBounds, windowBounds } = store.get('player');
            const { commentWindowBounds: _cb, windowBounds: _wb, ...rest } = incoming;
            store.set('player', {
              ...rest,
              ...(commentWindowBounds ? { commentWindowBounds } : {}),
              ...(windowBounds ? { windowBounds } : {})
            } as never);
          } else {
            store.set(key, payload.config[key] as never);
          }
        }
      }
      // 古い版で作ったバックアップには、後から増えた項目が無い
      fillConfigDefaults();
      applyConfigToMain();
      applied.config = true;
    }

    if (scope.ngList && payload.ngList) {
      const ngList = payload.ngList;
      this.library.db.transaction(() => {
        // コメントNGはアカウントごとのデータ (accounts) から復元する。それが無い古いバックアップだけ、今のアカウントの分とみなす
        if (!Object.values(payload.accounts ?? {}).some((a) => a.ngComments)) {
          const account = AccountManager.key;
          this.library.ngListDao.clearComments(account);
          for (const c of ngList.comments) this.library.ngListDao.addComment(account, c);
        }
        this.library.ngListDao.clearTagsAndUps();
        for (const t of ngList.tags) this.library.ngListDao.addTag(t);
        for (const u of ngList.ups) this.library.ngListDao.addUp(u);
      });
      applied.ngList = true;
    }

    // マイリスト・スケジュール・プレイリスト・コメントNG: accounts があればアカウントごとに、
    // 無ければ (形式 1 のバックアップ) 今のアカウントの分として復元する。バックアップに無いアカウントは触らない
    if (scope.myList || scope.schedule || scope.playlist || scope.ngList) {
      const buckets: Record<string, BackupAccountData> = payload.accounts ?? {
        [AccountManager.key]: { myList: payload.myList, schedule: payload.schedule, playlist: payload.playlist }
      };
      this.library.db.transaction(() => {
        for (const [account, data] of Object.entries(buckets)) {
          this.applyAccountData(account, data, scope, applied);
        }
      });
    }

    if (scope.savedSearch && payload.savedSearch) {
      const savedSearch = payload.savedSearch;
      this.library.db.transaction(() => {
        this.library.searchDao.clearAll();
        for (const s of savedSearch) this.library.searchDao.upsert(s);
      });
      applied.savedSearch = true;
    }

    if (scope.history && payload.history) {
      const history = payload.history;
      this.library.db.transaction(() => {
        // バックアップには新しい方から一定の件数しか入っていないので、置き換えずに、無いものだけ追加する
        this.library.historyDao.addMissing(
          history.map((h) => ({
            videoId: h.videoId,
            title: h.title,
            thumbnailUrl: h.thumbnailUrl,
            watchedAt: new Date(h.watchedAt),
            isLocal: h.isLocal,
            watchSeconds: h.watchSeconds ?? 0
          }))
        );
      });
      applied.history = true;
    }

    return applied;
  }

  // --- 同期実行 ---

  /** buildPayload() の出力からメタデータ(schemaVersion/exportedAt/appVersion)を除いた本体のみをハッシュ化 (変更検知用) */
  private computeContentHash(payload: BackupPayload): string {
    const { config, ngList, accounts, myList, schedule, savedSearch, playlist, history } = payload;
    const body = { config, ngList, accounts, myList, schedule, savedSearch, playlist, history };
    return createHash('sha256').update(JSON.stringify(body)).digest('hex');
  }

  /** @param recreate 紐付いている Gist が GitHub 側で削除されていたら、新しく作って紐付け直すか */
  private async uploadPayload(
    token: string,
    profile: SyncProfile,
    payload: BackupPayload,
    hash: string,
    recreate: boolean
  ): Promise<BackupResult> {
    const content = JSON.stringify(payload, null, 2);
    const client = new GistClient(token);

    this.updateProfile(profile.id, { pendingUploadHash: hash });
    try {
      const gist =
        profile.gistId && !(recreate && !(await client.exists(profile.gistId)))
          ? await client.update(profile.gistId, content)
          : await client.create(content, this.gistDescription(profile));
      this.updateProfile(profile.id, {
        gistId: gist.id,
        lastSyncedAt: new Date().toISOString(),
        lastSyncDirection: 'upload',
        lastUploadedContentHash: hash,
        pendingUploadHash: undefined,
        lastSyncedRevision: gist.revision,
        restoredPastRevision: undefined,
        autoUploadBlocked: undefined
      });
      return { ok: true, gistUrl: gist.htmlUrl };
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      log.warn('upload failed:', message);
      return { ok: false, error: toUserFriendlyErrorMessage(e) };
    }
  }

  /** 手動アップロード。変更の有無に関わらず常に実行する。Gist が GitHub 側で削除されていたら、作り直す */
  upload(profileId: string): Promise<BackupResult> {
    return runExclusive(SYNC_LOCK, async () => {
      const token = GitHubAuthManager.getToken();
      if (!token) return { ok: false, error: 'GitHubにログインしていません' };

      let profile = this.getProfile(profileId);
      if (!profile.gistId) {
        try {
          profile = await this.settlePendingUpload(token, profile);
        } catch (e) {
          return { ok: false, error: toUserFriendlyErrorMessage(e) };
        }
      }
      const payload = this.buildPayload(profile.dataScope);
      const hash = this.computeContentHash(payload);
      return this.uploadPayload(token, profile, payload, hash, true);
    });
  }

  /**
   * 復元したあとに、同期の記録を更新する。
   * @param isLatest 最新の版を復元したか。過去の版なら、自動アップロードを止める
   */
  private markDownloaded(profile: SyncProfile, revision: string | undefined, isLatest: boolean): void {
    this.updateProfile(profile.id, {
      // 復元しただけの内容を「変更あり」とみなして送り返すと、元の PC の自動アップロードが衝突で止まる
      lastUploadedContentHash: isLatest ? this.computeContentHash(this.buildPayload(profile.dataScope)) : undefined,
      pendingUploadHash: undefined,
      lastSyncedAt: new Date().toISOString(),
      lastSyncDirection: 'download',
      lastSyncedRevision: revision,
      restoredPastRevision: isLatest ? undefined : true,
      autoUploadBlocked: isLatest ? undefined : RESTORED_PAST_MESSAGE
    });
  }

  /**
   * 前回のアップロードで応答を受け取れていなければ (終了時の時間切れ・通信断)、届いていたかを Gist の内容で確かめて記録に反映する。
   * 反映しないと、自分が送った版を別の PC が送ったものと取り違えたり、Gist を二重に作ったりする
   */
  private async settlePendingUpload(token: string, profile: SyncProfile): Promise<SyncProfile> {
    if (!profile.pendingUploadHash) return profile;
    const gist = await this.findArrivedGist(new GistClient(token), profile);
    if (!gist) return this.updateProfile(profile.id, { pendingUploadHash: undefined });
    log.info(`previous upload had arrived: ${profile.name}`);
    return this.updateProfile(profile.id, {
      gistId: gist.id,
      lastSyncedAt: gist.updatedAt,
      lastSyncDirection: 'upload',
      lastUploadedContentHash: profile.pendingUploadHash,
      lastSyncedRevision: gist.revision,
      pendingUploadHash: undefined,
      autoUploadBlocked: undefined
    });
  }

  /** 応答を受け取れなかったアップロードの内容が入っている Gist。新規作成だったときは、どのプロファイルにも紐付いていないものから探す */
  private async findArrivedGist(client: GistClient, profile: SyncProfile): Promise<GistDetail | null> {
    let ids: string[];
    if (profile.gistId) {
      ids = [profile.gistId];
    } else {
      const linked = new Set(this.listProfiles().map((p) => p.gistId));
      const description = this.gistDescription(profile);
      ids = (await client.listCandidates())
        .filter((g) => g.description === description && !linked.has(g.id))
        .map((g) => g.id);
    }
    for (const id of ids) {
      const gist = await client.get(id).catch((e: unknown) => {
        if (e instanceof GistNotFoundError) return null;
        throw e;
      });
      if (!gist) continue;
      const raw = gist.files[GitHubApi.BACKUP_FILE_NAME]?.content;
      try {
        if (raw && this.computeContentHash(parseBackupPayload(raw)) === profile.pendingUploadHash) return gist;
      } catch (e) {
        log.warn('pending upload check: remote content is not readable:', e);
      }
    }
    return null;
  }

  private gistDescription(profile: SyncProfile): string {
    return `${GitHubApi.BACKUP_DESCRIPTION_PREFIX}: ${profile.name}`;
  }

  /** 自動アップロードで、別の PC の内容や新しい版を上書きしてしまう場合に、その理由を返す。問題なければ null */
  private async findUploadConflict(token: string, profile: SyncProfile): Promise<string | null> {
    if (!profile.gistId) return null;
    if (profile.restoredPastRevision) return RESTORED_PAST_MESSAGE;
    if (!profile.lastSyncedAt) {
      return 'この PC ではまだ一度も同期していないため、自動アップロードを止めています。ダウンロードかアップロードを手動で行ってください';
    }
    let latest: Pick<GistDetail, 'revision' | 'updatedAt'>;
    try {
      latest = await new GistClient(token).getLatest(profile.gistId);
    } catch (e) {
      // 利用者が消したのかもしれないので、自動では作り直さない
      if (e instanceof GistNotFoundError) return `${e.message}。自動アップロードを止めています。手動でアップロードすると、新しく作ります`;
      throw e;
    }
    const changed = profile.lastSyncedRevision
      ? latest.revision !== profile.lastSyncedRevision
      : Date.parse(latest.updatedAt) > Date.parse(profile.lastSyncedAt) + CLOCK_SKEW_MS;
    return changed
      ? '前回の同期のあとに別の PC がアップロードしているため、自動アップロードを止めています。内容を取り込むにはダウンロード、この PC の内容で上書きするにはアップロードを行ってください'
      : null;
  }

  download(profileId: string): Promise<BackupResult> {
    return runExclusive(SYNC_LOCK, () => this.downloadLatest(profileId));
  }

  private async downloadLatest(profileId: string): Promise<BackupResult> {
    const token = GitHubAuthManager.getToken();
    if (!token) return { ok: false, error: 'GitHubにログインしていません' };

    const profile = this.getProfile(profileId);
    if (!profile.gistId) {
      return { ok: false, error: 'このプロファイルはまだGistと紐付いていません' };
    }

    const client = new GistClient(token);
    try {
      const gist = await client.get(profile.gistId);
      const raw = gist.files[GitHubApi.BACKUP_FILE_NAME]?.content;
      if (!raw) return { ok: false, error: 'Gist内にバックアップファイルが見つかりません' };
      const payload = parseBackupPayload(raw);
      const applied = this.applyPayload(payload, profile.dataScope);
      this.markDownloaded(profile, gist.revision, true);
      return { ok: true, applied };
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      log.warn('download failed:', message);
      return { ok: false, error: toUserFriendlyErrorMessage(e) };
    }
  }

  /**
   * アクティブプロファイルへの自動アップロード (アプリ起動時・終了時に呼ばれる想定)。
   * 未ログイン/アクティブプロファイル未設定/該当プロファイルで無効化されている場合は
   * 何もせずログのみ出力する (エラー扱いしない)。呼び出し元の起動・終了処理を
   * 絶対にブロックしないよう、例外は全て内部で握りつぶす。
   * 前回アップロード時からデータが変わっていなければスキップする (手動アップロードは対象外)。
   * 別の PC が更新していたら、上書きせずに止めて autoUploadBlocked に理由を残す。
   */
  autoUploadActiveProfile(): Promise<void> {
    return runExclusive(SYNC_LOCK, () => this.autoUpload());
  }

  private async autoUpload(): Promise<void> {
    try {
      const token = GitHubAuthManager.getToken();
      if (!token) {
        log.info('auto upload skipped: not logged in');
        return;
      }
      const cfg = getConfigStore().get('githubSync');
      if (!cfg.activeProfileId) {
        log.info('auto upload skipped: no active profile');
        return;
      }
      const active = cfg.profiles.find((p) => p.id === cfg.activeProfileId);
      if (!active || active.autoUploadEnabled !== true) {
        log.info('auto upload skipped: disabled for active profile');
        return;
      }

      const profile = await this.settlePendingUpload(token, active);
      const payload = this.buildPayload(profile.dataScope);
      const hash = this.computeContentHash(payload);
      if (profile.gistId && profile.lastUploadedContentHash === hash) {
        log.info(`auto upload skipped: no changes since last upload (${profile.name})`);
        return;
      }

      const conflict = await this.findUploadConflict(token, profile);
      if (conflict) {
        log.warn(`auto upload skipped (${profile.name}): ${conflict}`);
        this.updateProfile(profile.id, { autoUploadBlocked: conflict });
        return;
      }

      const result = await this.uploadPayload(token, profile, payload, hash, false);
      if (result.ok) {
        log.info(`auto upload succeeded: ${profile.name}`);
      } else {
        log.warn(`auto upload failed: ${result.error}`);
      }
    } catch (e) {
      log.warn('auto upload threw an error:', e);
    }
  }

  async preview(profileId: string): Promise<BackupPayload | null> {
    const token = GitHubAuthManager.getToken();
    if (!token) return null;
    const profile = this.getProfile(profileId);
    if (!profile.gistId) return null;
    const client = new GistClient(token);
    const gist = await client.get(profile.gistId);
    const raw = gist.files[GitHubApi.BACKUP_FILE_NAME]?.content;
    if (!raw) return null;
    return parseBackupPayload(raw);
  }

  /** プロファイルに紐づく Gist の世代 (リビジョン) 一覧を新しい順で返す */
  async listRevisions(profileId: string): Promise<GistRevision[]> {
    const token = GitHubAuthManager.getToken();
    if (!token) throw new Error('GitHubにログインしていません');
    const profile = this.getProfile(profileId);
    if (!profile.gistId) throw new Error('このプロファイルはまだGistと紐付いていません');
    return new GistClient(token).listRevisions(profile.gistId);
  }

  /**
   * 指定リビジョン時点の内容をローカルへ復元する (ダウンロードの世代指定版)。
   * Gist自体 (リモート) は変更しない — あくまでローカルへの反映のみ。
   */
  restoreRevision(profileId: string, sha: string): Promise<BackupResult> {
    return runExclusive(SYNC_LOCK, () => this.applyRevision(profileId, sha));
  }

  private async applyRevision(profileId: string, sha: string): Promise<BackupResult> {
    const token = GitHubAuthManager.getToken();
    if (!token) return { ok: false, error: 'GitHubにログインしていません' };
    const profile = this.getProfile(profileId);
    if (!profile.gistId) {
      return { ok: false, error: 'このプロファイルはまだGistと紐付いていません' };
    }

    const client = new GistClient(token);
    try {
      const gist = await client.get(profile.gistId, sha);
      const latest = await client.getLatest(profile.gistId);
      const raw = gist.files[GitHubApi.BACKUP_FILE_NAME]?.content;
      if (!raw) return { ok: false, error: '指定バージョンにバックアップファイルが見つかりません' };
      const payload = parseBackupPayload(raw);
      const applied = this.applyPayload(payload, profile.dataScope);
      this.markDownloaded(profile, latest.revision, sha === latest.revision);
      return { ok: true, applied };
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      log.warn('restore revision failed:', message);
      return { ok: false, error: toUserFriendlyErrorMessage(e) };
    }
  }
}

// --- バックアップ JSON の検証 ---
// 復元は項目ごとに別トランザクションで全置換するため、途中の項目で例外が出ると一部だけ置き換わった状態になる。
// ローカルデータに触れる前に形を確かめて、不正なら丸ごと中断する。

type JsonObject = Record<string, unknown>;

function invalid(where: string, expected: string): never {
  throw new Error(`バックアップの形式が不正です: ${where} が${expected}ではありません`);
}

function expectObject(v: unknown, where: string): JsonObject {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) invalid(where, 'オブジェクト');
  return v as JsonObject;
}

function expectArray(v: unknown, where: string): unknown[] {
  if (!Array.isArray(v)) invalid(where, '配列');
  return v;
}

function expectString(v: unknown, where: string): void {
  if (typeof v !== 'string') invalid(where, '文字列');
}

/** DB 上 NULL を許す列。バックアップ作成時に null がそのまま書き出されることがある */
function expectNullableString(v: unknown, where: string): void {
  if (v !== null && typeof v !== 'string') invalid(where, '文字列');
}

function expectBoolean(v: unknown, where: string): void {
  if (typeof v !== 'boolean') invalid(where, '真偽値');
}

function expectNumber(v: unknown, where: string): void {
  if (typeof v !== 'number' || !Number.isFinite(v)) invalid(where, '数値');
}

/** 項目があれば配列であることと、各要素を check で確かめる */
function checkOptionalList(root: JsonObject, key: string, check: (item: unknown, where: string) => void): void {
  if (root[key] === undefined) return;
  expectArray(root[key], key).forEach((item, i) => check(item, `${key}[${i}]`));
}

/** マイリスト 1 件の形式チェック */
function checkMyListItem(item: unknown, where: string): void {
    const o = expectObject(item, where);
    expectString(o.url, `${where}.url`);
    expectNullableString(o.name, `${where}.name`);
    expectNullableString(o.type, `${where}.type`);
    expectBoolean(o.isDir, `${where}.isDir`);
    if (o.parentUrl !== undefined) expectNullableString(o.parentUrl, `${where}.parentUrl`);
}

/** スケジュール 1 件の形式チェック */
function checkScheduleItem(item: unknown, where: string): void {
    const o = expectObject(item, where);
    expectString(o.id, `${where}.id`);
    expectNullableString(o.name, `${where}.name`);
    if (o.targetType !== undefined) expectNullableString(o.targetType, `${where}.targetType`);
    expectNullableString(o.targetMyListUrl, `${where}.targetMyListUrl`);
    if (o.targetId !== undefined) expectNullableString(o.targetId, `${where}.targetId`);
    expectArray(o.daysOfWeek, `${where}.daysOfWeek`).forEach((d, i) => expectNumber(d, `${where}.daysOfWeek[${i}]`));
    expectNullableString(o.time, `${where}.time`);
    expectBoolean(o.enabled, `${where}.enabled`);
}

/** プレイリスト 1 件の形式チェック */
function checkPlaylistItem(item: unknown, where: string): void {
    const o = expectObject(item, where);
    expectString(o.name, `${where}.name`);
    for (const key of ['icon', 'serverMylistId', 'syncKey']) {
      if (o[key] !== undefined) expectNullableString(o[key], `${where}.${key}`);
    }
    expectArray(o.items, `${where}.items`).forEach((it, i) => {
      const itemWhere = `${where}.items[${i}]`;
      const v = expectObject(it, itemWhere);
      expectString(v.videoId, `${itemWhere}.videoId`);
      expectNullableString(v.title, `${itemWhere}.title`);
      expectNullableString(v.thumbnailUrl, `${itemWhere}.thumbnailUrl`);
      expectNumber(v.lengthSec, `${itemWhere}.lengthSec`);
    });
}

/** コメントNG 1 件の形式チェック */
function checkNgItem(item: unknown, where: string): void {
  const o = expectObject(item, where);
  expectString(o.type, `${where}.type`);
  expectString(o.value, `${where}.value`);
}

/** accounts (アカウントごとのデータ) の形式チェック */
function checkAccounts(v: unknown): void {
  const accounts = expectObject(v, 'accounts');
  for (const [id, data] of Object.entries(accounts)) {
    const where = `accounts[${JSON.stringify(id)}]`;
    const o = expectObject(data, where);
    const list = (key: 'ngComments' | 'myList' | 'schedule' | 'playlist', check: (item: unknown, w: string) => void): void => {
      if (o[key] === undefined) return;
      expectArray(o[key], `${where}.${key}`).forEach((item, i) => check(item, `${where}.${key}[${i}]`));
    };
    list('ngComments', checkNgItem);
    list('myList', checkMyListItem);
    list('schedule', checkScheduleItem);
    list('playlist', checkPlaylistItem);
  }
}

function parseBackupPayload(raw: string): BackupPayload {
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    throw new Error('バックアップファイルが壊れているため、読み取れません');
  }
  const root = expectObject(data, 'バックアップ全体');

  const version = root.schemaVersion;
  if (typeof version !== 'number' || !Number.isInteger(version) || version < 1) invalid('schemaVersion', '1以上の整数');
  if (version > BACKUP_SCHEMA_VERSION) {
    throw new Error(
      `新しいバージョンのアプリで作成されたバックアップです (形式 ${version}、対応 ${BACKUP_SCHEMA_VERSION} まで)。アプリを更新してから復元してください`
    );
  }
  expectString(root.exportedAt, 'exportedAt');
  expectString(root.appVersion, 'appVersion');
  expectObject(root.scope, 'scope');

  if (root.config !== undefined) expectObject(root.config, 'config');

  if (root.ngList !== undefined) {
    const ngList = expectObject(root.ngList, 'ngList');
    expectArray(ngList.comments, 'ngList.comments').forEach((c, i) => checkNgItem(c, `ngList.comments[${i}]`));
    expectArray(ngList.tags, 'ngList.tags').forEach((t, i) => expectString(t, `ngList.tags[${i}]`));
    expectArray(ngList.ups, 'ngList.ups').forEach((u, i) => expectString(u, `ngList.ups[${i}]`));
  }

  if (root.accounts !== undefined) checkAccounts(root.accounts);

  checkOptionalList(root, 'myList', checkMyListItem);

  checkOptionalList(root, 'schedule', checkScheduleItem);

  checkOptionalList(root, 'savedSearch', (item, where) => {
    const o = expectObject(item, where);
    expectString(o.id, `${where}.id`);
    expectNullableString(o.name, `${where}.name`);
    expectNullableString(o.word, `${where}.word`);
    expectNullableString(o.type, `${where}.type`);
    expectNullableString(o.sortType, `${where}.sortType`);
    if (o.parentId !== undefined) expectNullableString(o.parentId, `${where}.parentId`);
    if (o.isDir !== undefined) expectBoolean(o.isDir, `${where}.isDir`);
  });

  checkOptionalList(root, 'playlist', checkPlaylistItem);

  checkOptionalList(root, 'history', (item, where) => {
    const o = expectObject(item, where);
    expectString(o.videoId, `${where}.videoId`);
    expectNullableString(o.title, `${where}.title`);
    expectNullableString(o.thumbnailUrl, `${where}.thumbnailUrl`);
    if (typeof o.watchedAt !== 'string' || Number.isNaN(Date.parse(o.watchedAt))) invalid(`${where}.watchedAt`, '日時の文字列');
    expectBoolean(o.isLocal, `${where}.isLocal`);
    if (o.watchSeconds !== undefined && o.watchSeconds !== null) expectNumber(o.watchSeconds, `${where}.watchSeconds`);
  });

  return root as unknown as BackupPayload;
}
