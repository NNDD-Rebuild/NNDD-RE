import express, { type Express, type Request, type Response } from 'express';
import { app as electronApp } from 'electron';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { pipeline } from 'node:stream';
import type { NNDDREVideo } from '@shared/types';
import { NicoApi } from '@shared/constants/api';
import { VideoFileSuffix } from '@shared/constants/paths';
import { extractVideoIdFromPath } from '@shared/utils/videoId';
import { isSavedLiveId } from '@shared/utils/liveId';
import { filterNowComments, type NowCommentId } from '@shared/utils/nowComment';
import { LibraryManager } from '../db/LibraryManager';
import { isPathAllowed } from '../player/LocalVideoProtocol';
import { getConfigStore, resolveBindMode, type HttpBindMode } from '../config/ConfigStore';
import { parseByteRange } from '../util/httpRange';
import { isInsideDir } from '../util/pathInside';
import { hideLocation } from './hiddenLocation';
import { createLogger } from '../util/Logger';
import { forceAllowExternal, forcePort } from '../util/headless';
import QRCode from 'qrcode';
import { ServerStats, getAccessUrls, type ServerStatsSnapshot } from './ServerStats';
import { CommentXmlReader } from '../nicovideo/comment/CommentXmlReader';
import { generateLibraryPage } from './libraryPage';
import { registerWebPlayerRoutes } from './webPlayerBridge';
import { clientIpOf, createHostGuard, createSidecarTrust } from './accessControl';
import { ThumbInfoCache, type ThumbInfoSummary } from './thumbInfoCache';
import type { Exposure, ExposureStatus } from './tailscale/exposure';
import { TailscaleSidecar } from './tailscale/TailscaleSidecar';
import { AccountManager } from '../nicovideo/auth/AccountManager';
import { CookieStore } from '../nicovideo/auth/CookieStore';
import { accountCookiePath } from '../nicovideo/auth/accountPaths';
import { NicoContext } from '../nicovideo/NicoContext';
import { findThumbImage } from '../library/thumbImage';
import { NicoAuthCookieName } from '@shared/constants';

const log = createLogger('HTTPServer');

/** Tailscale (サイドカー) の状態確認・再起動の間隔 */
const EXPOSURE_REFRESH_INTERVAL_MS = 15_000;

/** XML 属性値・テキスト用の最小エスケープ */
const esc = (s: string): string =>
  String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** 動画ファイルに付く [ThumbInfo].xml のパス */
const thumbInfoPathOf = (videoUri: string): string => videoUri.replace(/\.[^.]+$/, '') + VideoFileSuffix.THUMB_INFO_XML;

/**
 * 内蔵HTTPサーバー。
 * 元: src/org/mineap/nndd/server/NNDDHttpService.as / ServerManager.as
 *
 * 提供エンドポイント:
 *
 *  - `POST /NNDDServer` ─ 旧仕様の XML API (互換用)
 *  - `GET  /NNDDServer/{videoId}` ─ ローカル動画ストリーミング (Range対応)
 *
 *  - `GET  /api/library` ─ ライブラリ一覧 (JSON)
 *  - `GET  /api/mylist` ─ マイリスト一覧 (JSON)
 *  - `GET  /api/video/:id` ─ ローカル動画情報 (JSON)
 *  - `GET  /api/video/:id/stream` ─ 上記同等 (互換alias)
 *
 *  - `GET  /library`, `/web-player.html?videoId=` ─ REのライブラリ+プレイヤーをそのままブラウザ配信 (web-app.html)
 *  - `POST /api/ipc` ─ ブラウザ版プレイヤー用 IPC ブリッジ (ホワイトリスト制)
 *
 * アクセス制御 (accessControl.ts): Host / Origin 検証を常時適用する (DNS リバインディング・CSRF 対策)。
 * 認証は無い。LAN 内は信頼できるネットワークとして公開し、Tailscale 経由は Tailscale の ACL (管理画面) で絞る。
 */
export class NnddHttpServer {
  private app: Express;
  private server: http.Server | null = null;
  private port: number;
  private bindMode: HttpBindMode;
  private running = false;
  /** tailscale-node: 127.0.0.1 待受をさらに Tailscale へ公開する仕組み (サイドカー) */
  private exposure: Exposure | null = null;
  private refreshTimer: NodeJS.Timeout | null = null;
  private readonly stats = new ServerStats();
  private readonly thumbInfos = new ThumbInfoCache();

  constructor(private readonly library: LibraryManager) {
    this.app = express();
    this.app.disable('x-powered-by');
    // アクセス制御はボディ解析より前に置く (拒否するリクエストのボディを読まない)。
    // サイドカー経由 (共有シークレット一致) のリクエストだけ、転送された接続元IPを信頼する
    this.app.use(createSidecarTrust((given) => this.exposure?.verifySecret?.(given) ?? false));
    // Host / Origin 検証は全モードで常時適用 (DNS リバインディング・CSRF 対策)
    this.app.use(createHostGuard({ getAllowedHosts: () => this.getAllowedHosts() }));
    this.app.use(express.json({ limit: '256kb' }));
    this.setupRoutes();

    const cfg = getConfigStore();
    const httpCfg = cfg.get('httpServer');
    this.port = forcePort ?? httpCfg.port ?? 12345;
    // --allow-external は「このPCのみ」を LAN 公開に引き上げる
    const configured = resolveBindMode(httpCfg);
    this.bindMode = forceAllowExternal && configured === 'loopback' ? 'lan' : configured;
    if (this.bindMode === 'tailscale-node') {
      // 設定は Gist バックアップ等でも入りうるので、main 側でも検証する (不正値は既定値)
      const name = httpCfg.nodeHostname ?? '';
      this.exposure = new TailscaleSidecar({
        hostname: /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/.test(name) ? name : 'nndd-re'
      });
    }
  }

  /** サーバー起動。サイドカー の起動は待たずに進め、状態は getExposureStatus で見せる */
  async start(): Promise<{ port: number }> {
    if (this.running) return { port: this.port };
    this.running = true;
    try {
      await this.listen();
    } catch (e) {
      this.running = false;
      throw e;
    }
    // listen の await 中に stop() された場合は何も始めない
    if (this.running && this.exposure) {
      // 待つと HTTPD_START の IPC が長く返らず、その間は起動中のサーバーとして扱われない
      void this.exposure.start(this.port).catch((e) => log.warn('Tailscale exposure start failed:', e));
      this.refreshTimer = setInterval(() => {
        this.exposure?.refresh().catch((e) => log.warn('Tailscale exposure refresh failed:', e));
      }, EXPOSURE_REFRESH_INTERVAL_MS);
      this.refreshTimer.unref();
    }
    return { port: this.port };
  }

  private listen(): Promise<void> {
    // loopback 以外は 0.0.0.0。lan は同じ PC の Tailscale 経由でも届く。
    // tailscale-node は、サイドカーが 127.0.0.1 へ転送しつつ、LAN 内の IP からも入れるようにする
    const addr = this.bindMode === 'loopback' ? '127.0.0.1' : '0.0.0.0';
    return new Promise((resolve, reject) => {
      const server = this.app.listen(this.port, addr, () => {
        const a = server.address();
        this.port = typeof a === 'object' && a ? a.port : this.port;
        log.info(`HTTP server listening on http://${addr}:${this.port}`);
        resolve();
      });
      server.once('error', (e) => {
        if (this.server === server) this.server = null;
        reject(e);
      });
      this.server = server;
    });
  }

  private closeServer(): Promise<void> {
    return new Promise((resolve) => {
      const server = this.server;
      this.server = null;
      if (!server) {
        resolve();
        return;
      }
      server.close(() => resolve());
      // 配信中の長い接続 (動画ストリーム) が閉じるのを待たない
      server.closeAllConnections();
    });
  }

  async stop(): Promise<void> {
    if (this.refreshTimer) {
      clearInterval(this.refreshTimer);
      this.refreshTimer = null;
    }
    this.running = false;
    await this.exposure?.stop();
    await this.closeServer();
    log.info('HTTP server stopped');
  }

  /**
   * サイドカー (tailscale-node) をログアウトして状態を消す。サーバーが動いていなくても状態ディレクトリは消す。
   * 返り値: tailnet 側の端末も削除できた
   */
  async logoutExposure(): Promise<boolean> {
    if (this.exposure instanceof TailscaleSidecar) return this.exposure.logout();
    return false;
  }

  getBindMode(): HttpBindMode {
    return this.bindMode;
  }

  /** Tailscale の公開状態 (無ければ null) */
  getExposureStatus(): ExposureStatus | null {
    return this.exposure ? this.exposure.getStatus() : null;
  }

  // 共有の許可は、起動中に変えてもすぐ効くよう、要求のたびに設定から読む
  private get allowVideo(): boolean {
    return getConfigStore().get('httpServer').allowVideo ?? true;
  }

  private get allowMyList(): boolean {
    return getConfigStore().get('httpServer').allowMyList ?? true;
  }

  getPort(): number {
    return this.port;
  }

  /** 接続台数・視聴数のスナップショット */
  getStats(): ServerStatsSnapshot {
    return this.stats.snapshot();
  }

  /** アクセス用URL一覧。lan は各NICのIPv4 (Tailscale の IP を含む)、サイドカーは公開が成立しているときだけ */
  getAccessUrls(): string[] {
    if (this.exposure) return this.exposure.getStatus().urls;
    return getAccessUrls(this.port, this.bindMode);
  }

  private getAllowedHosts(): string[] {
    const hosts = getConfigStore().get('httpServer').allowedHosts;
    return Array.isArray(hosts) ? hosts : [];
  }

  private setupRoutes(): void {
    // 接続台数の集計 (ステータス表示・ヘルスチェック自身のアクセスは除く)
    this.app.use((req, _res, next) => {
      if (req.path !== '/status' && req.path !== '/api/status' && req.path !== '/health') {
        this.stats.recordRequest(clientIpOf(req));
      }
      next();
    });

    // 全リクエストをログ
    this.app.use((req, _res, next) => {
      log.verbose(`→ ${req.method} ${req.url} from ${clientIpOf(req)} [CT:${req.headers['content-type'] ?? 'none'} CL:${req.headers['content-length'] ?? 'none'}]`);
      next();
    });

    // ヘルスチェック
    this.app.get('/health', (_req, res) => {
      res.json({ ok: true, app: 'nndd-electron' });
    });

    // ステータス (接続台数・視聴数・URL・QR)。ヘッドレス運用の確認用
    this.app.get('/api/status', async (_req, res) => {
      res.json(await this.buildStatus());
    });
    this.app.get('/status', (_req, res) => {
      res.type('text/html; charset=utf-8').send(STATUS_PAGE_HTML);
    });

    // --- 旧仕様 NNDDServer ---
    // 本家NNDDはActionScript URLRequest.data=String のため Content-Type が
    // application/x-www-form-urlencoded になる。
    // ActionScriptのURLRequestはContent-Typeを送らないことがあるため、Content-Typeに関係なく文字列として読む。
    const lanRawParser = express.text({ type: () => true, limit: '256kb' });
    this.app.all('/NNDDServer', lanRawParser, (req, res) => this.handleLegacyXml(req, res));
    this.app.all('/NNDDServer/', lanRawParser, (req, res) => this.handleLegacyXml(req, res));
    this.app.get('/NNDDServer/:videoId', (req, res) =>
      this.handleVideoStream(req, res)
    );

    // --- 新JSON API ---
    this.app.get('/api/library', (_req, res, next) => {
      const videoDir = this.library.videoDir;
      const videos = this.library.videoDao.listWithTags()
        .filter((v) => isInsideDir(videoDir, v.uri));
      this.thumbInfos
        .loadAll(videos.map((v) => thumbInfoPathOf(v.uri)))
        .then((infos) => res.json(videos.map((v, i) => this.toClientVideo(v, infos[i]))))
        .catch(next);
    });

    this.app.get('/api/mylist', (_req, res) => {
      if (!this.allowMyList) {
        res.status(403).json({ error: 'mylist sharing disabled' });
        return;
      }
      res.json(this.library.myListDao.list(AccountManager.key).filter((m) => !m.isDir));
    });

    // --- TV版向け: アカウント Cookie の共有 (設定 httpServer.shareAccountCookies が ON のときだけ) ---
    // Cookie の値は秘密情報。ログには出さず、応答はキャッシュさせない
    this.app.get('/api/tv/accounts', (_req, res) => {
      res.set('Cache-Control', 'no-store');
      if (!getConfigStore().get('httpServer').shareAccountCookies) {
        res.status(403).json({ error: 'cookie sharing disabled' });
        return;
      }
      // getState() の hasCredentials (保存パスワードの有無) は返さない
      const { accounts, activeId } = AccountManager.getState();
      res.json({
        accounts: accounts.map((a) => ({
          id: a.id,
          nickname: a.nickname,
          iconUrl: a.iconUrl,
          isPremium: a.isPremium
        })),
        activeId
      });
    });

    this.app.get('/api/tv/accounts/:id/cookies', async (req, res) => {
      res.set('Cache-Control', 'no-store');
      if (!getConfigStore().get('httpServer').shareAccountCookies) {
        res.status(403).json({ error: 'cookie sharing disabled' });
        return;
      }
      const id = req.params.id;
      // accountCookiePath に渡す前に検証 (パストラバーサル防止)
      if (!/^\d+$/.test(id)) {
        res.status(400).json({ error: 'invalid id' });
        return;
      }
      if (!AccountManager.getState().accounts.some((a) => a.id === id)) {
        res.status(404).json({ error: 'account not found' });
        return;
      }
      try {
        // アクティブアカウントはメモリ上の Jar が最新なのでそちらを使う。それ以外はファイルから直接読む
        const jar =
          AccountManager.activeId === id
            ? NicoContext.get().cookieStore.rawJar
            : (await CookieStore.load(accountCookiePath(id))).rawJar;
        const serialized = (await jar.serialize()).cookies as Array<Record<string, unknown>>;
        const now = Date.now();
        const cookies = serialized
          .filter((c) => {
            const d = String(c['domain'] ?? '');
            return d === 'nicovideo.jp' || d.endsWith('.nicovideo.jp');
          })
          .flatMap((c) => {
            let expires: number | undefined;
            if (c['expires'] && c['expires'] !== 'Infinity') {
              const t = new Date(String(c['expires'])).getTime();
              if (!isNaN(t)) {
                if (t <= now) return []; // 期限切れは返さない
                expires = Math.floor(t / 1000);
              }
            }
            // tough-cookie は Domain 属性の先頭の . を落として持つ。hostOnly でなければ元の形に戻す
            const domain = c['hostOnly'] ? String(c['domain']) : `.${String(c['domain'])}`;
            return [
              {
                name: String(c['key'] ?? ''),
                value: String(c['value'] ?? ''),
                domain,
                path: String(c['path'] ?? '/'),
                ...(expires !== undefined ? { expires } : {}),
                secure: !!c['secure'],
                httpOnly: !!c['httpOnly']
              }
            ];
          });
        if (!cookies.some((c) => c.name === NicoAuthCookieName.USER_SESSION)) {
          res.status(404).json({ error: 'not logged in' });
          return;
        }
        res.json({ id, cookies });
      } catch (e) {
        // Cookie の値が混ざらないよう、例外の中身は出さずメッセージだけ記録する
        log.warn('account cookie export failed:', e instanceof Error ? e.message : 'unknown');
        res.status(500).json({ error: 'internal error' });
      }
    });

    this.app.get('/api/video/:id', (req, res, next) => {
      const v = this.findVideoByKey(req.params.id);
      if (!v) {
        res.status(404).json({ error: 'not found' });
        return;
      }
      this.thumbInfos
        .load(thumbInfoPathOf(v.uri))
        .then((info) => res.json(this.toClientVideo(v, info)))
        .catch(next);
    });

    this.app.get('/api/video/:id/stream', (req, res) =>
      this.handleVideoStream(req, res)
    );

    this.app.get('/api/video/:id/thumb', (req, res) =>
      this.handleThumb(req, res)
    );

    this.app.get('/api/video/:id/comments', (req, res) =>
      this.handleComments(req, res)
    );

    // REのライブラリ+プレイヤーを1ページで配信 (ビルド未実施なら /library は旧・手書きページにフォールバック)
    this.app.get(['/library', '/web-player.html'], (req, res) => {
      const dir = this.resolveRendererDir();
      if (dir) {
        res.sendFile(path.join(dir, 'web-app.html'));
        return;
      }
      if (req.path === '/library') {
        res.type('text/html; charset=utf-8').send(generateLibraryPage());
        return;
      }
      res.status(404).json({ error: 'renderer build not found' });
    });

    this.app.get('/library-assets/comment-bundle.js', (_req, res) =>
      this.handleLibraryAsset(res, 'comment-bundle.js')
    );

    // ブラウザ版プレイヤー: IPC ブリッジ + out/renderer の静的配信
    registerWebPlayerRoutes(this.app, {
      library: this.library,
      isVideoAllowed: () => this.allowVideo,
      streamFile: (req, res, filePath) => this.streamFile(req, res, filePath)
    });
    const rendererDir = this.resolveRendererDir();
    if (rendererDir) {
      this.app.use(express.static(rendererDir, { index: false, dotfiles: 'ignore' }));
    } else {
      log.warn('renderer build (out/renderer) not found: web player disabled (run "npm run build")');
    }

    // 404
    this.app.use((req, res) => {
      log.debug('not found:', req.method, req.path);
      res.status(404).json({ error: 'not found' });
    });
  }

  /**
   * 旧仕様: XML body を受けて XML で返す。
   * 本家NNDD互換 (GET_VIDEO_ID_LIST 等) と旧エイリアス (GetVideoIdList 等) の両方を受け付ける。
   */
  private handleLegacyXml(req: Request, res: Response): void {
    // 本文が無いリクエストでは文字列にならない
    const xml = typeof req.body === 'string' ? req.body : '';
    log.debug('legacy NNDDServer POST:', xml.slice(0, 200));

    log.verbose([
      `NNDDServer ${req.method} from ${clientIpOf(req)}`,
      `  URL: ${req.url}`,
      `  Content-Type: ${req.headers['content-type'] ?? 'none'}`,
      `  Content-Length: ${req.headers['content-length'] ?? 'none'}`,
      `  Query: ${JSON.stringify(req.query)}`,
      `  Body bytes: ${xml.length}`,
      `  Body(200): ${xml.slice(0, 200)}`
    ].join('\n'));

    const typeMatch = xml.match(/type=["']([^"']+)["']/);
    const type = typeMatch?.[1] ?? '';
    log.verbose(`NNDDServer request type: "${type}"`);

    try {
      // 本家NNDD互換: GET_VIDEO_ID_LIST
      if (type === 'GET_VIDEO_ID_LIST' || type === 'GetVideoList' || type === 'GetVideoIdList') {
        const videos = this.library.videoDao.listWithTags();
        if (type === 'GET_VIDEO_ID_LIST') {
          res.type('application/xml').send(this.buildNNDDREVideoIdListXml(videos));
        } else {
          res.type('application/xml').send(this.buildVideoListXml(videos));
        }
        return;
      }
      // 本家NNDD互換: GET_MYLIST_LIST
      if (type === 'GET_MYLIST_LIST' || type === 'GetMyList') {
        if (!this.allowMyList) {
          res.status(403).send('mylist sharing disabled');
          return;
        }
        const mls = this.library.myListDao.list(AccountManager.key).filter((m) => !m.isDir);
        if (type === 'GET_MYLIST_LIST') {
          res.type('application/xml').send(this.buildNnddMyListXml(mls));
        } else {
          res.type('application/xml').send(this.buildMyListXml(mls));
        }
        return;
      }
      // 本家NNDD互換: GET_VIDEO_BY_ID
      if (type === 'GET_VIDEO_BY_ID' || type === 'GetVideoById' || type === 'GetMyListById') {
        const idMatch = xml.match(/id=["']([^"']+)["']/) ?? xml.match(/<id>([^<]+)<\/id>/);
        if (!idMatch) {
          res.status(400).send('missing id');
          return;
        }
        const v = this.findVideoByKey(idMatch[1]);
        if (!v) {
          res.status(404).send('not found');
          return;
        }
        if (type === 'GET_VIDEO_BY_ID') {
          res.type('application/xml').send(this.buildNNDDREVideoByIdXml(v, req));
        } else {
          res.type('application/xml').send(this.buildVideoListXml([v]));
        }
        return;
      }
      // 本家NNDD互換: GET_MYLIST_BY_ID (再生状況同期)
      if (type === 'GET_MYLIST_BY_ID') {
        if (!this.allowMyList) {
          res.status(403).send('mylist sharing disabled');
          return;
        }
        const videoIdMatches = [...xml.matchAll(/id=["']([^"']+)["']/g)].slice(1);
        const videoIds = videoIdMatches.map((m) => m[1]);
        const videos = videoIds
          .map((id) => this.findVideoByKey(id))
          .filter((v): v is NonNullable<typeof v> => v !== null);
        res.type('application/xml').send(this.buildNnddMyListByIdXml(videos));
        return;
      }
      // 接続確認 (本家NNDD NNDD.mxml: URLLoader.load() = GET, body なし)
      if (!type) {
        res.type('application/xml').send('<?xml version="1.0" encoding="UTF-8"?><nnddResponse/>');
        return;
      }
      res.status(400).send('unknown request type');
    } catch (e) {
      log.error('legacy handler error:', e);
      res.status(500).send('server error');
    }
  }

  /**
   * 動画ファイルをストリーミング配信 (Range対応)。
   */
  private handleVideoStream(req: Request, res: Response): void {
    if (!this.allowVideo) {
      res.status(403).send('video sharing disabled');
      return;
    }
    const paramId = req.params['id'] ?? req.params['videoId'] ?? '';
    const v = this.findVideoByKey(Array.isArray(paramId) ? paramId[0] : paramId);
    if (!v || !fs.existsSync(v.uri)) {
      res.status(404).send('video not found');
      return;
    }
    this.streamFile(req, res, v.uri);
  }

  /**
   * ファイルを Range 対応で配信する。
   * LAN に公開され得るため、デスクトップのローカル再生と同じ許可ルート配下に限る。
   */
  private streamFile(req: Request, res: Response, filePath: string): void {
    if (!isPathAllowed(path.resolve(filePath))) {
      log.warn('stream access denied:', filePath);
      res.status(403).send('forbidden');
      return;
    }
    // 視聴数の集計: 配信が終わる (完了・中断とも close) まで「配信中」とする
    const endStream = this.stats.beginStream(
      clientIpOf(req),
      extractVideoIdFromPath(filePath) ?? path.basename(filePath)
    );
    res.on('close', endStream);
    const stat = fs.statSync(filePath);
    const size = stat.size;
    const range = req.headers.range;

    const contentType =
      this.contentTypeFromPath(filePath) ?? 'application/octet-stream';

    const r = parseByteRange(range, size);
    if (r.kind === 'unsatisfiable') {
      res
        .status(416)
        .setHeader('Content-Range', `bytes */${size}`)
        .end();
      return;
    }
    if (r.kind === 'partial') {
      const { start, end } = r;
      res.status(206);
      res.setHeader('Content-Range', `bytes ${start}-${end}/${size}`);
      res.setHeader('Accept-Ranges', 'bytes');
      res.setHeader('Content-Length', String(end - start + 1));
      res.setHeader('Content-Type', contentType);
      this.pipeFile(res, filePath, { start, end });
      return;
    }

    res.setHeader('Accept-Ranges', 'bytes');
    res.setHeader('Content-Length', String(size));
    res.setHeader('Content-Type', contentType);
    this.pipeFile(res, filePath);
  }

  /** ファイルをレスポンスへ流す。クライアントの切断時も読み取りの失敗時も、ファイルを必ず閉じる */
  private pipeFile(res: Response, filePath: string, range?: { start: number; end: number }): void {
    pipeline(fs.createReadStream(filePath, range), res, (e) => {
      // 切断 (シークや再生の中止) は普段から起きるので記録しない
      if (e && e.code !== 'ERR_STREAM_PREMATURE_CLOSE') log.warn(`failed to send file: ${filePath}`, e);
    });
  }

  private async buildStatus(): Promise<
    ServerStatsSnapshot & { urls: { url: string; qrSvg: string }[]; allowExternal: boolean; bindMode: HttpBindMode; exposure: ExposureStatus | null }
  > {
    // QR は先頭 (本命) のURLだけ。複数NICでもQRが並ばないようにする
    const urls = await Promise.all(
      this.getAccessUrls().map(async (url, i) => ({
        url,
        qrSvg: i === 0 ? await QRCode.toString(url, { type: 'svg', margin: 1 }) : ''
      }))
    );
    const exposure = this.getExposureStatus();
    return {
      ...this.stats.snapshot(),
      urls,
      allowExternal: this.bindMode === 'lan',
      bindMode: this.bindMode,
      // ログイン用 URL は、開いた人がこの端末を自分の tailnet に参加させられるため、LAN には出さない
      exposure: exposure && { ...exposure, authUrl: undefined }
    };
  }

  private handleThumb(req: Request, res: Response): void {
    const v = this.findVideoByKey(String(req.params['id'] ?? ''));
    if (!v) {
      res.status(404).end();
      return;
    }
    const p = findThumbImage(v.uri.replace(/\.[^.]+$/, ''));
    if (!p) {
      res.status(404).end();
      return;
    }
    res.setHeader('Content-Type', 'image/jpeg');
    res.setHeader('Cache-Control', 'public, max-age=86400');
    this.pipeFile(res, p);
  }

  private handleComments(req: Request, res: Response): void {
    const v = this.findVideoByKey(String(req.params['id'] ?? ''));
    if (!v) {
      res.json([]);
      return;
    }
    const base = v.uri.replace(/\.[^.]+$/, '');
    const normal = CommentXmlReader.readFile(base + VideoFileSuffix.COMMENT_XML);
    // fork 属性が無い古いXMLでも投稿者コメントと判別できるよう '1' を補う
    const owner = CommentXmlReader.readFile(base + VideoFileSuffix.OWNER_COMMENT_XML).map((c) =>
      c.fork ? c : { ...c, fork: '1' }
    );

    // [NowComment].json が存在すれば今コメ一覧でフィルタ、なければ全件
    let nowIds: NowCommentId[] | null = null;
    const nowJsonPath = base + VideoFileSuffix.NOW_COMMENT_JSON;
    if (fs.existsSync(nowJsonPath)) {
      try {
        nowIds = JSON.parse(fs.readFileSync(nowJsonPath, 'utf-8')) as NowCommentId[];
      } catch {
        // 読み取り失敗時は全件
      }
    }

    const nowComments = nowIds
      ? filterNowComments(normal, nowIds)
      : isSavedLiveId(this.extractVideoId(v.uri) ?? '')
        ? normal
        : [...normal].sort((a, b) => b.no - a.no).slice(0, 1000);
    const merged = [...nowComments, ...owner].sort((a, b) => a.vposMs - b.vposMs);
    res.json(merged);
  }

  /** /library ページ用に生成されたブラウザバンドル (resources/library-assets/) を配信 */
  private resolveLibraryAssetPath(filename: string): string | null {
    const candidates = [
      path.join(__dirname, '../../resources/library-assets', filename),
      path.join(electronApp.getAppPath(), 'resources/library-assets', filename)
    ];
    for (const p of candidates) {
      if (fs.existsSync(p)) return p;
    }
    return null;
  }

  private handleLibraryAsset(res: Response, filename: string): void {
    const p = this.resolveLibraryAssetPath(filename);
    if (!p) {
      log.error(`library asset not found: ${filename} (run "npm run build:library-comment-bundle")`);
      res.status(404).end();
      return;
    }
    res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache');
    this.pipeFile(res, p);
  }

  /** ブラウザ版プレイヤーの静的ファイル (electron-vite の renderer 出力) */
  private resolveRendererDir(): string | null {
    const candidates = [
      path.join(__dirname, '../renderer'),
      path.join(electronApp.getAppPath(), 'out/renderer')
    ];
    for (const p of candidates) {
      if (fs.existsSync(path.join(p, 'web-app.html'))) return p;
    }
    return null;
  }

  private findVideoByKey(key: string): NNDDREVideo | null {
    if (!key) return null;
    return this.library.videoDao.getByKey(key);
  }

  private toClientVideo(v: NNDDREVideo, thumbInfo: ThumbInfoSummary | null): Record<string, unknown> {
    return {
      id: v.id,
      videoId: this.extractVideoId(v.uri),
      videoName: v.videoName,
      tags: v.tagStrings,
      duration: v.time,
      thumbUrl: this.allowVideo ? v.thumbUrl : hideLocation(this.library.videoDir, v.thumbUrl),
      playCount: v.playCount,
      creationDate: v.creationDate,
      lastPlayDate: v.lastPlayDate,
      pubDate: v.pubDate,
      uri: this.allowVideo ? v.uri : hideLocation(this.library.videoDir, v.uri),
      folder: path.basename(path.dirname(v.uri)),
      folderPath: this.folderPathOf(v.uri),
      description: thumbInfo?.description ?? null,
      viewCount: thumbInfo?.viewCount ?? null,
      commentCount: thumbInfo?.commentCount ?? null,
      mylistCount: thumbInfo?.mylistCount ?? null,
      ownerNickname: thumbInfo?.ownerNickname ?? null,
      ownerIconUrl: thumbInfo?.ownerIconUrl ?? null,
    };
  }

  /** 動画の保存先から見たフォルダ (区切りは /)。同じ名前の別のフォルダを見分けるために使う。保存先の直下と、保存先の外では、フォルダ名だけ */
  private folderPathOf(uri: string): string {
    const dir = path.dirname(uri);
    return isInsideDir(this.library.videoDir, dir)
      ? path.relative(this.library.videoDir, dir).split(path.sep).join('/')
      : path.basename(dir);
  }

  private extractVideoId(uri: string): string | null {
    return extractVideoIdFromPath(uri);
  }

  /** 本家NNDD互換: GET_VIDEO_ID_LIST レスポンス */
  private buildNNDDREVideoIdListXml(videos: NNDDREVideo[]): string {
    const lines = ['<?xml version="1.0" encoding="UTF-8"?>', '<nnddResponse>'];
    for (const v of videos) {
      const vid = this.extractVideoId(v.uri) ?? '';
      if (!vid) continue;
      const filename = path.basename(v.uri);
      lines.push(`  <video id="${esc(vid)}" isEconomy="false">${esc(filename)}</video>`);
    }
    lines.push('</nnddResponse>');
    return lines.join('\n');
  }

  /** 本家NNDD互換: GET_MYLIST_LIST レスポンス */
  private buildNnddMyListXml(
    mylists: ReturnType<LibraryManager['myListDao']['list']>
  ): string {
    const rssTypeMap: Record<string, string> = {
      mylist: 'MY_LIST',
      channel: 'CHANNEL',
      community: 'MY_LIST',
      userUpload: 'MY_LIST',
      series: 'MY_LIST'
    };
    const lines = ['<?xml version="1.0" encoding="UTF-8"?>', '<nnddResponse>'];
    for (const m of mylists) {
      const idMatch = m.myListUrl.match(/(\d+)\/?$/);
      const id = idMatch ? idMatch[1] : m.myListUrl;
      const rssType = rssTypeMap[m.type] ?? 'MY_LIST';
      lines.push(`  <rss id="${esc(id)}" rssType="${rssType}" name="${esc(m.myListName)}"/>`);
    }
    lines.push('</nnddResponse>');
    return lines.join('\n');
  }

  /** 本家NNDD互換: GET_VIDEO_BY_ID レスポンス */
  private buildNNDDREVideoByIdXml(v: NNDDREVideo, req: Request): string {
    const vid = this.extractVideoId(v.uri) ?? '';
    const filename = path.basename(v.uri);
    const ext = path.extname(v.uri).slice(1);
    // 接続先が実際に使ったホスト名で URL を作る (Host は hostGuard で検証済み。サイドカー経由でも正しくなる)
    const hostHeader = req.headers.host;
    const base = hostHeader
      ? `${req.protocol}://${hostHeader}`
      : `http://${(req.socket.localAddress ?? '').replace(/^::ffff:/, '')}:${this.port}`;
    const videoUrl = `${base}/NNDDServer/${esc(vid)}`;
    const lines = [
      '<?xml version="1.0" encoding="UTF-8"?>',
      '<nnddResponse>',
      `  <video id="${esc(vid)}" isEconomy="false" videoUrl="${esc(videoUrl)}" extension="${esc(ext)}">${esc(filename)}</video>`,
      '</nnddResponse>'
    ];
    return lines.join('\n');
  }

  /** 本家NNDD互換: GET_MYLIST_BY_ID レスポンス (再生状況同期) */
  private buildNnddMyListByIdXml(videos: NNDDREVideo[]): string {
    const lines = ['<?xml version="1.0" encoding="UTF-8"?>', '<nnddResponse>', '  <channel>'];
    for (const v of videos) {
      const vid = this.extractVideoId(v.uri);
      if (!vid) continue;
      const played = !v.yetReading ? 'true' : 'false';
      lines.push('    <item>');
      lines.push(`      <title>${esc(v.videoName)}</title>`);
      lines.push(`      <link>${NicoApi.WATCH_PAGE}${esc(vid)}</link>`);
      lines.push(`      <played>${played}</played>`);
      lines.push('    </item>');
    }
    lines.push('  </channel>');
    lines.push('</nnddResponse>');
    return lines.join('\n');
  }

  private buildVideoListXml(videos: NNDDREVideo[]): string {
    const lines: string[] = [];
    lines.push('<?xml version="1.0" encoding="UTF-8"?>');
    lines.push('<NNDDServer><response status="success"><videos>');
    for (const v of videos) {
      // 動画IDの無い動画は、相手側で開けないので載せない
      const vid = this.extractVideoId(v.uri);
      if (!vid) continue;
      lines.push(
        `  <video id="${esc(vid)}" name="${esc(v.videoName)}" time="${v.time}" economy="0">`
      );
      for (const t of v.tagStrings) {
        lines.push(`    <tag>${esc(t)}</tag>`);
      }
      lines.push('  </video>');
    }
    lines.push('</videos></response></NNDDServer>');
    return lines.join('\n');
  }

  private buildMyListXml(
    mylists: ReturnType<LibraryManager['myListDao']['list']>
  ): string {
    const lines: string[] = [];
    lines.push('<?xml version="1.0" encoding="UTF-8"?>');
    lines.push('<NNDDServer><response status="success"><mylists>');
    for (const m of mylists) {
      lines.push(
        `  <mylist url="${esc(m.myListUrl)}" name="${esc(m.myListName)}" type="${esc(m.type)}" />`
      );
    }
    lines.push('</mylists></response></NNDDServer>');
    return lines.join('\n');
  }

  private contentTypeFromPath(p: string): string | null {
    const ext = path.extname(p).toLowerCase();
    switch (ext) {
      case '.mp4':
        return 'video/mp4';
      case '.webm':
        return 'video/webm';
      case '.jpg':
      case '.jpeg':
        return 'image/jpeg';
      case '.png':
        return 'image/png';
      case '.m4a':
        return 'audio/mp4';
      case '.mkv':
        return 'video/x-matroska';
      case '.flv':
        return 'video/x-flv';
      case '.swf':
        return 'application/x-shockwave-flash';
      default:
        return null;
    }
  }
}

const STATUS_PAGE_HTML = `<!doctype html>
<html lang="ja"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>NNDD-RE サーバー状態</title>
<style>
body{font-family:sans-serif;background:#1e1e1e;color:#eee;margin:0;padding:24px}
h1{font-size:18px;margin:0 0 16px}
.nums{display:flex;gap:16px;margin-bottom:24px}
.num{background:#2b2b2b;border-radius:8px;padding:12px 20px;text-align:center}
.num b{display:block;font-size:32px}
.url{background:#2b2b2b;border-radius:8px;padding:12px;margin-bottom:12px;display:flex;gap:16px;align-items:center}
.url svg{width:140px;height:140px;background:#fff;border-radius:4px;flex:none}
.url a{color:#7cb7ff;word-break:break-all}
ul{padding-left:20px;color:#bbb}
</style></head><body>
<h1>NNDD-RE サーバー状態</h1>
<div class="nums">
<div class="num"><b id="clients">-</b>接続台数</div>
<div class="num"><b id="viewers">-</b>視聴数</div>
</div>
<div id="urls"></div>
<ul id="viewerList"></ul>
<script>
const esc=(s)=>String(s).replace(/[&<>"]/g,(c)=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]));
let urlsKey='';
async function tick(){
  try{
    const r=await (await fetch('/api/status')).json();
    document.getElementById('clients').textContent=r.clients;
    document.getElementById('viewers').textContent=r.viewers;
    document.getElementById('viewerList').innerHTML=r.viewerList.map((v)=>'<li>'+esc(v.ip)+' : '+esc(v.videoId)+'</li>').join('');
    const key=r.urls.map((u)=>u.url).join('|');
    if(key!==urlsKey){
      urlsKey=key;
      document.getElementById('urls').innerHTML=r.urls.map((u)=>'<div class="url">'+(u.qrSvg||'')+'<a href="'+esc(u.url)+'">'+esc(u.url)+'</a></div>').join('');
    }
  }catch(e){}
}
tick();setInterval(tick,2000);
</script></body></html>`;
