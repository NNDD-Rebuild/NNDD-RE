import fs from 'node:fs';
import path from 'node:path';
import { BrowserWindow, dialog, ipcMain, shell, webContents, type MessageBoxOptions } from 'electron';
import { IpcChannel } from '@shared/types';
import type {
  AccountDataCounts,
  AccountDataEntry,
  AccountDataTransferRequest,
  LibraryDeleteResult,
  LibraryScanOptions,
  LibraryScanProgress,
  LibraryScanResult,
  Mp4RepairResult,
  PastLogRequest,
  PastLogResult,
  VideoEditRequest
} from '@shared/types';
import { getConfigStore } from '../../config/ConfigStore';
import {
  CommentClient,
  CommentDiffUpdater,
  MyListClient,
  NicoContext,
  NicoHistoryClient,
  WatchInfoHandler
} from '../../nicovideo';
import { AccountManager } from '../../nicovideo/auth/AccountManager';
import {
  buildPlaylistSyncDescription,
  extractPlaylistSyncKey,
  withPlaylistSyncKey,
  type PlaylistM3uImportResult,
  type PlaylistSyncResult
} from '@shared/types/playlist';
import { randomUUID } from 'node:crypto';
import {
  mergePlaylistWithServer,
  pushPlaylistAdd,
  pushPlaylistClear,
  pushPlaylistRemove,
  type LocalPlaylistStore
} from '../../nicovideo/mylist/PlaylistServerSync';
import { LibraryScanner } from '../../library/LibraryScanner';
import { buildPlaylistM3u, readPlaylistM3u, toM3uFileName, toPlaylistVideo } from '../../library/PlaylistM3u';
import { editVideo } from '../../library/VideoEditor';
import { NICOWARI_MARK, readNicowariSwf } from '../../library/NicowariSwf';
import { repairLibraryMp4 } from '../../library/Mp4Repair';
import { createLogger } from '../../util/Logger';
import { runExclusive } from '../../util/KeyedMutex';
import { ImageCache } from '../../util/ImageCache';
import { isInsideDir, isSameOrInsideDir } from '../../util/pathInside';
import type { IpcHandlerContext } from './context';
import { toUserFriendlyErrorMessage } from '@shared/utils/errorMessage';
import { extractVideoIdFromPath, isVideoId } from '@shared/utils/videoId';
import { VideoFileSuffix } from '@shared/constants/paths';

const log = createLogger('IPC');

/** 入力されたフォルダ名を確かめて返す。Windows で作れない・開けなくなる名前は、ほかの OS でも使わせない */
function toFolderName(input: string): string {
  const name = String(input ?? '').trim();
  if (!name) throw new Error('フォルダ名を入力してください');
  // eslint-disable-next-line no-control-regex
  if (/[\\/:*?"<>|\u0000-\u001f]/.test(name)) throw new Error('フォルダ名に使えない文字が含まれています');
  if (name.endsWith('.')) throw new Error('フォルダ名の末尾に「.」は使えません');
  if (/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(name)) throw new Error(`「${name}」はフォルダ名に使えません`);
  return name;
}

/**
 * ライブラリ (LIBRARY_*)・視聴履歴 (HISTORY_* / NICO_HISTORY_* / WATCHED_*)・
 * プレイリスト (PLAYLIST_*)・再生位置レジューム (RESUME_*)。
 */
export function registerLibraryHandlers(ctx: IpcHandlerContext): void {
  const { library } = ctx;

  /** DB には元の画像 URL を保存しているので、表示用にキャッシュ済みの画像へ差し替える */
  const withCachedThumb = <T extends { thumbnailUrl: string }>(item: T): T => ({
    ...item,
    thumbnailUrl: ImageCache.getCached(item.thumbnailUrl) ?? item.thumbnailUrl
  });

  // --- ライブラリ ---
  ipcMain.handle(IpcChannel.LIBRARY_LIST, () => {
    return library.videoDao.listWithTags().filter((v) => isInsideDir(library.videoDir, v.uri));
  });

  // 「コメントのみ」で取得した動画 (コメントXMLが残っているものだけ)
  ipcMain.handle(IpcChannel.LIBRARY_LIST_COMMENT_ONLY, async () => {
    const fsmod = await import('node:fs');
    return library.videoDao
      .listCommentOnly()
      .filter((v) => isInsideDir(library.videoDir, v.uri) && fsmod.existsSync(v.uri));
  });

  ipcMain.handle(IpcChannel.LIBRARY_GET, (_e, id: number) => {
    return library.videoDao.getById(id);
  });

  /** 取得中の動画か。取得したファイルは、始めたときのフォルダと名前で保存されるので、終わるまで移動・削除・名前の変更をさせない */
  const isDownloading = (uri: string): boolean => {
    const videoId = extractVideoIdFromPath(uri);
    return !!videoId && ctx.dlManager.isRunning(videoId);
  };
  const NOT_FOUND_MESSAGE = 'この動画は、ライブラリに見つかりませんでした。一覧の内容が変わっているので、もう一度選んでください';
  const DOWNLOADING_MESSAGE = 'この動画はダウンロード中です。終わってから、もう一度試してください';

  /** 保存先のドライブが外れているか。外れていると、マウント先の空のフォルダだけが見えることがある */
  const isStorageOffline = (uri: string): boolean => {
    const root = isInsideDir(library.videoDir, uri) ? library.videoDir : path.parse(path.resolve(uri)).root;
    try {
      if (fs.readdirSync(root).length > 0) return false;
    } catch {
      return true;
    }
    // 最後の1件だけが登録されているなら、ファイルを消して空になっただけとみなす
    return library.videoDao.listScanSnapshot().filter((row) => isInsideDir(root, row.uri)).length > 1;
  };

  /** 動画を付属ファイルごと削除して、一覧から外す。動画ファイルを消せなければ、何も変えずに例外にする */
  const deleteVideo = async (id: number): Promise<void> => {
    const fsmod = await import('node:fs');
    const pmod = await import('node:path');
    const video = library.videoDao.getById(id);
    if (!video) throw new Error(NOT_FOUND_MESSAGE);
    if (isDownloading(video.uri)) throw new Error(DOWNLOADING_MESSAGE);
    // 登録だけを消すと、つなぎ直したあとの更新で、再生回数などが失われた状態で戻ってくる
    if (!fsmod.existsSync(video.uri) && isStorageOffline(video.uri)) {
      throw new Error('動画の保存先を開けません。ドライブの接続を確認してください');
    }
    const dir = pmod.dirname(video.uri);
    const base = pmod.basename(video.uri).replace(/\.[^.]+$/, '');
    const videoId = LibraryScanner.extractVideoId(base);
    // [IchibaInfo].html は NNDD 互換用として削除しない
    const targets = (
      videoId ? LibraryScanner.findRelatedFiles(dir, videoId) : [video.uri]
    ).filter((p) => !p.endsWith('[IchibaInfo].html'));
    // 本体を先に消す。再生中などで消せなければ、コメントなども一覧の登録も残して失敗として返す
    try {
      if (fsmod.existsSync(video.uri)) fsmod.unlinkSync(video.uri);
    } catch (e) {
      log.warn('failed to delete file', video.uri, e);
      throw new Error('動画ファイルを削除できませんでした。再生中なら閉じてから、もう一度試してください');
    }
    for (const p of targets) {
      try {
        if (fsmod.existsSync(p)) fsmod.unlinkSync(p);
      } catch (e) {
        log.warn('failed to delete file', p, e);
      }
    }
    library.videoDao.delete(id);
  };

  ipcMain.handle(IpcChannel.LIBRARY_DELETE, async (_e, id: number) => {
    await deleteVideo(id);
    return true;
  });

  ipcMain.handle(IpcChannel.LIBRARY_DELETE_MANY, async (_e, ids: number[]): Promise<LibraryDeleteResult> => {
    const result: LibraryDeleteResult = { deleted: 0, failed: [], notFound: 0 };
    for (const id of ids) {
      const name = library.videoDao.getById(id)?.videoName;
      if (name === undefined) {
        result.notFound++;
        continue;
      }
      try {
        await deleteVideo(id);
        result.deleted++;
      } catch {
        result.failed.push(name);
      }
      // 件数が多くても、ほかの処理を長く止めない
      await new Promise((resolve) => setImmediate(resolve));
    }
    return result;
  });

  ipcMain.handle(IpcChannel.LIBRARY_VIDEO_EDIT, async (e, req: VideoEditRequest) => {
    const uri = library.videoDao.getById(req.id)?.uri;
    if (uri && isDownloading(uri)) throw new Error(DOWNLOADING_MESSAGE);
    await editVideo(library, req, async () => {
      const options: MessageBoxOptions = {
        type: 'warning',
        title: 'NNDD-RE',
        message: '今の動画ファイルを、完全に削除して差し替えますか?',
        detail: 'ネットワーク上の場所など、ごみ箱が使えない場所にあるため、ごみ箱へ移せません。削除した動画ファイルは元に戻せません。',
        buttons: ['削除して差し替える', 'やめる'],
        defaultId: 1,
        cancelId: 1,
        noLink: true
      };
      const win = BrowserWindow.fromWebContents(e.sender);
      return (win ? await dialog.showMessageBox(win, options) : await dialog.showMessageBox(options)).response === 0;
    });
    return true;
  });

  // 過去ログの取得も同時に1本だけ
  let pastLogRun: AbortController | null = null;
  ipcMain.handle(IpcChannel.LIBRARY_PAST_LOG_CANCEL, () => {
    if (!pastLogRun) return false;
    pastLogRun.abort();
    return true;
  });
  ipcMain.handle(IpcChannel.LIBRARY_PAST_LOG_FETCH, async (e, req: PastLogRequest): Promise<PastLogResult> => {
    if (pastLogRun) throw new Error('別の動画の過去ログを取得中です。終わってから、もう一度試してください');
    const uriOf = (): string => {
      const uri = library.videoDao.getById(req.id)?.uri;
      if (!uri) throw new Error('この動画は、ライブラリに見つかりませんでした');
      return uri;
    };
    const videoId = extractVideoIdFromPath(uriOf());
    if (!videoId || !isVideoId(videoId)) throw new Error('この動画の過去ログは取得できません');
    if (ctx.dlManager.isRunning(videoId)) throw new Error(DOWNLOADING_MESSAGE);
    const controller = new AbortController();
    pastLogRun = controller;
    const cancelled: PastLogResult = { cancelled: true, fetched: 0, added: 0, oldestUnixSec: null, incomplete: false };
    try {
      const config = getConfigStore();
      let incomplete = false;
      const watch = await WatchInfoHandler.fetchWatchInfoRaw(videoId, true);
      if (controller.signal.aborted) return cancelled;
      const comments = await CommentClient.fetchAllComments(watch, {
        startWhenUnixSec: req.whenUnixSec,
        maxTotalCount: req.maxCount,
        includeEasy: config.get('downloadEasyComments') ?? false,
        comment429RetryWaitSec: config.get('comment429RetryWaitSec') ?? 60,
        signal: controller.signal,
        refreshWatch: () => WatchInfoHandler.fetchWatchInfoRaw(videoId, true),
        onIncomplete: () => {
          incomplete = true;
        },
        onProgress: (msg) => {
          if (!e.sender.isDestroyed()) e.sender.send(IpcChannel.PAST_COMMENT_FETCH_PROGRESS, msg);
        }
      }).catch((err) => {
        if (controller.signal.aborted) return null;
        // 日時を指定した取得は、ログインして受け取った情報でないと断られる (INVALID_TOKEN)
        if (watch.guestFetched) throw new Error('過去ログを取得できませんでした。取得するには、ニコニコへのログインが必要です');
        throw err;
      });
      if (!comments || controller.signal.aborted) return cancelled;
      // 取得の間に名前やフォルダが変わっていることがあるので、保存する直前の場所を使う
      const paths = CommentDiffUpdater.pathsFromCommentXml(uriOf().replace(/\.[^.\\/]+$/, VideoFileSuffix.COMMENT_XML));
      const { added } = CommentDiffUpdater.appendPastLog(watch, paths, comments, req.whenUnixSec);
      const oldest = comments.reduce((m, c) => (c.fork === 'owner' ? m : Math.min(m, c.date)), Infinity);
      return {
        cancelled: false,
        fetched: comments.length,
        added,
        oldestUnixSec: Number.isFinite(oldest) ? oldest : null,
        incomplete
      };
    } finally {
      pastLogRun = null;
    }
  });

  // スキャンは同時に1本だけ。実行中に呼ばれたら実行中のものの結果を返す
  let scanRun: {
    controller: AbortController;
    promise: Promise<LibraryScanResult>;
    folder: string | undefined;
    full: boolean;
  } | null = null;

  const startScan = async (opts?: LibraryScanOptions): Promise<LibraryScanResult> => {
    const folder = opts?.folder;
    const full = opts?.full === true;
    if (folder !== undefined && !isInsideDir(library.videoDir, folder)) throw new Error('ライブラリの外のフォルダは更新できません');
    // 実行中のものが別のフォルダだけを見ているときと、変わった分だけを見ているのに全件の読み直しを頼まれたときは、終わるのを待ってから始める
    while (scanRun) {
      const covers = (scanRun.folder === undefined || scanRun.folder === folder) && (scanRun.full || !full);
      if (covers) return scanRun.promise;
      await scanRun.promise.catch(() => {});
    }
    const controller = new AbortController();
    let lastSentAt = 0;
    const broadcast = (progress: LibraryScanProgress): void => {
      for (const wc of webContents.getAllWebContents()) {
        wc.send(IpcChannel.LIBRARY_SCAN_PROGRESS, progress);
      }
    };
    const promise = LibraryScanner.scan(library, {
      full,
      folder,
      signal: controller.signal,
      onProgress: (progress) => {
        // 動画ごとに送ると IPC が溢れるので間引く
        const now = Date.now();
        if (now - lastSentAt < 100) return;
        lastSentAt = now;
        broadcast(progress);
      }
    }).finally(() => {
      scanRun = null;
    });
    scanRun = { controller, promise, folder, full };
    return promise;
  };

  ipcMain.handle(IpcChannel.LIBRARY_SCAN, (_e, opts?: LibraryScanOptions) => startScan(opts));

  ipcMain.handle(IpcChannel.LIBRARY_SCAN_CANCEL, () => {
    if (!scanRun) return false;
    scanRun.controller.abort();
    return true;
  });

  ipcMain.handle(
    IpcChannel.LIBRARY_UPDATE_TAGS,
    (_e, id: number, tags: string[]) => {
      library.videoDao.setTags(id, tags);
      return true;
    }
  );

  ipcMain.handle(
    IpcChannel.LIBRARY_SET_FAVORITE,
    (_e, id: number, isFavorite: boolean) => {
      library.videoDao.setFavorite(id, isFavorite);
      return true;
    }
  );

  // --- 履歴 ---
  ipcMain.handle(IpcChannel.HISTORY_LIST, (_e, limit?: number) => {
    return library.historyDao.list(limit ?? 1000).map(withCachedThumb);
  });

  ipcMain.handle(IpcChannel.HISTORY_REMOVE, (_e, id: number) => {
    library.historyDao.remove(id);
    return true;
  });

  ipcMain.handle(IpcChannel.HISTORY_CLEAR, () => {
    library.historyDao.clear();
    return true;
  });

  ipcMain.handle(
    IpcChannel.HISTORY_ADD,
    (
      _e,
      item: {
        videoId: string;
        title: string;
        thumbnailUrl?: string;
        isLocal?: boolean;
        watchSeconds?: number;
      }
    ) => {
      library.historyDao.add({
        videoId: item.videoId,
        title: item.title ?? item.videoId,
        thumbnailUrl: item.thumbnailUrl ?? '',
        watchedAt: new Date(),
        isLocal: Boolean(item.isLocal),
        watchSeconds: item.watchSeconds ?? 0
      });
      return true;
    }
  );

  // --- ニコニコ動画本家 視聴履歴 ---
  ipcMain.handle(IpcChannel.NICO_HISTORY_LIST, () => {
    return library.nicoWatchHistoryDao.list(AccountManager.key, 3000);
  });

  ipcMain.handle(IpcChannel.NICO_HISTORY_SYNC, async () => {
    await NicoHistoryClient.syncFull(library.nicoWatchHistoryDao);
    return library.nicoWatchHistoryDao.list(AccountManager.key, 3000);
  });

  ipcMain.handle(IpcChannel.NICO_HISTORY_REMOVE, async (_e, videoId: string) => {
    const account = AccountManager.key;
    try {
      await NicoHistoryClient.removeItem(videoId);
    } catch (e) {
      // ブラウザ等で既に消されている場合は本家側が無い扱いなので、ローカルだけ消して続行する
      if ((e as { httpStatus?: number }).httpStatus !== 404) throw e;
    }
    library.nicoWatchHistoryDao.remove(account, videoId);
    return library.nicoWatchHistoryDao.list(account, 3000);
  });

  ipcMain.handle(IpcChannel.WATCHED_CHECK_BATCH, (_e, videoIds: string[]) => {
    const fromApp = library.historyDao.existsBatch(videoIds);
    const fromNico = library.nicoWatchHistoryDao.existsBatch(AccountManager.key, videoIds);
    return videoIds.filter((id) => fromApp.has(id) || fromNico.has(id));
  });

  // --- プレイリスト (完全ローカル) ---
  /**
   * ニコニコ側に触れる操作の前に、プレイリストが今のアカウントのものか確かめる。
   * 画面が前のアカウントの一覧を出したままのときに、別のアカウントのマイリストへ書き込まないため
   */
  const assertOwnPlaylist = (id: number): void => {
    if (library.playlistDao.getAccount(id) !== AccountManager.key) {
      throw new Error('このプレイリストは別のアカウントのものです。表示を更新してください');
    }
  };

  ipcMain.handle(IpcChannel.PLAYLIST_LIST, () => {
    return library.playlistDao.list(AccountManager.key);
  });

  ipcMain.handle(IpcChannel.PLAYLIST_CREATE, (_e, name: string) => {
    return library.playlistDao.create(AccountManager.key, name);
  });

  // 同期中のプレイリストは先にサーバーへ反映する。失敗したらローカルも変えない (名前がずれるのを防ぐ)
  ipcMain.handle(IpcChannel.PLAYLIST_RENAME, async (_e, args: { id: number; name: string }) => {
    assertOwnPlaylist(args.id);
    const mylistId = library.playlistDao.getServerMylistId(args.id);
    if (mylistId) await MyListClient.renameMylist(mylistId, args.name);
    library.playlistDao.rename(args.id, args.name);
    return true;
  });

  ipcMain.handle(
    IpcChannel.PLAYLIST_UPDATE_ICON,
    (_e, args: { id: number; icon: string | null }) => {
      library.playlistDao.updateIcon(args.id, args.icon);
      return true;
    }
  );

  ipcMain.handle(IpcChannel.PLAYLIST_REMOVE, (_e, id: number) => {
    library.playlistDao.remove(id);
    return true;
  });

  ipcMain.handle(IpcChannel.PLAYLIST_REMOVE_WITH_SERVER, async (_e, args: { id: number }) => {
    assertOwnPlaylist(args.id);
    const mylistId = library.playlistDao.getServerMylistId(args.id);
    if (!mylistId) throw new Error('このプレイリストはニコニコと同期していません');
    // ニコニコ側を先に消す。失敗したときにプレイリストだけ消えて、同期先が分からなくなるのを防ぐ
    await MyListClient.deleteMylist(mylistId);
    library.playlistDao.remove(args.id);
    return true;
  });

  ipcMain.handle(IpcChannel.PLAYLIST_GET_ITEMS, (_e, id: number) => {
    return library.playlistDao.getItems(id).map(withCachedThumb);
  });

  /** 同期中のプレイリストなら、ローカルの変更を (同期と並走しないように) ニコニコ側へ反映する */
  const pushToServer = (
    playlistId: number,
    push: (store: LocalPlaylistStore, mylistId: string) => Promise<void>
  ): void => {
    if (!library.playlistDao.getServerMylistId(playlistId)) return;
    const account = AccountManager.key;
    void runExclusive(`playlist-sync:${playlistId}`, async () => {
      const mylistId = library.playlistDao.getServerMylistId(playlistId);
      if (!mylistId || !(await NicoContext.get().isLoggedIn()) || AccountManager.key !== account) return;
      await push(playlistStore(playlistId), mylistId);
    }).catch((e) => log.warn('playlist push failed:', e));
  };

  ipcMain.handle(
    IpcChannel.PLAYLIST_ADD_VIDEO,
    (
      _e,
      args: { playlistId: number; videoId: string; title: string; thumbnailUrl: string; lengthSec: number }
    ) => {
      assertOwnPlaylist(args.playlistId);
      library.playlistDao.addVideo(args.playlistId, args);
      // 同期中ならニコニコ側にも即時反映 (ローカルを先に確定し、失敗はログのみ)
      pushToServer(args.playlistId, (store, mylistId) => pushPlaylistAdd(store, mylistId, args.videoId));
      return true;
    }
  );

  ipcMain.handle(
    IpcChannel.PLAYLIST_REMOVE_VIDEO,
    (_e, args: { playlistId: number; videoId: string }) => {
      assertOwnPlaylist(args.playlistId);
      library.playlistDao.removeVideo(args.playlistId, args.videoId);
      pushToServer(args.playlistId, (store, mylistId) => pushPlaylistRemove(store, mylistId, args.videoId));
      return true;
    }
  );

  ipcMain.handle(
    IpcChannel.PLAYLIST_REORDER,
    (_e, args: { playlistId: number; videoIds: string[] }) => {
      library.playlistDao.reorder(args.playlistId, args.videoIds);
      return true;
    }
  );

  ipcMain.handle(IpcChannel.PLAYLIST_CLEAR, (_e, id: number) => {
    assertOwnPlaylist(id);
    const videoIds = library.playlistDao.getItems(id).map((it) => it.videoId);
    if (videoIds.length === 0) return true;
    library.playlistDao.clearItems(id);
    pushToServer(id, (store, mylistId) => pushPlaylistClear(store, mylistId, videoIds));
    return true;
  });

  const M3U_FILTERS = [{ name: 'プレイリスト (m3u)', extensions: ['m3u', 'm3u8'] }];

  // 任意の場所に書ける汎用の IPC を増やさないよう、場所の選択から読み書きまでをここで行う
  ipcMain.handle(IpcChannel.PLAYLIST_EXPORT_M3U, async (e, id: number): Promise<string | null> => {
    assertOwnPlaylist(id);
    const name = library.playlistDao.list(AccountManager.key).find((p) => p.id === id)?.name ?? '';
    const items = library.playlistDao.getItems(id);
    const win = BrowserWindow.fromWebContents(e.sender);
    const result = await dialog.showSaveDialog(win ?? undefined!, {
      defaultPath: toM3uFileName(name),
      filters: M3U_FILTERS
    });
    if (result.canceled || !result.filePath) return null;
    const hasExt = /\.m3u8?$/i.test(result.filePath);
    const filePath = hasExt ? result.filePath : `${result.filePath}.m3u`;
    // 拡張子を補ったときは、保存ダイアログの上書き確認を通っていない
    await fs.promises.writeFile(filePath, buildPlaylistM3u(library, items), { flag: hasExt ? 'w' : 'wx' });
    return filePath;
  });

  ipcMain.handle(IpcChannel.PLAYLIST_IMPORT_M3U, async (e): Promise<PlaylistM3uImportResult | null> => {
    const win = BrowserWindow.fromWebContents(e.sender);
    const result = await dialog.showOpenDialog(win ?? undefined!, { properties: ['openFile'], filters: M3U_FILTERS });
    if (result.canceled || result.filePaths.length === 0) return null;
    const { name, entries, noId } = readPlaylistM3u(result.filePaths[0]);
    const account = AccountManager.key;
    const used = new Set(library.playlistDao.list(account).map((p) => p.name));
    let newName = name;
    for (let n = 2; used.has(newName); n++) newName = `${name} (${n})`;
    return library.db.transaction(() => {
      const { id } = library.playlistDao.create(account, newName);
      const videos = new Map(entries.map((en) => [en.videoId, en]));
      for (const en of videos.values()) library.playlistDao.addVideo(id, toPlaylistVideo(library, en));
      return { id, name: newName, added: videos.size, duplicated: entries.length - videos.size, noId };
    });
  });

  // --- プレイリスト ↔ ニコニコ側マイリスト 同期 ---
  const playlistStore = (id: number): LocalPlaylistStore => ({
    items: () => library.playlistDao.getItems(id),
    add: (item) => library.playlistDao.addVideo(id, item),
    remove: (videoId) => library.playlistDao.removeVideo(id, videoId),
    getBase: () => library.playlistDao.getSyncBase(id),
    setBase: (videoIds) => library.playlistDao.setSyncBase(id, videoIds)
  });

  /**
   * 登録キーを持たない (キー導入前に同期した) プレイリストに、キーを付ける。
   * 同期先マイリストの説明文にも書き込み、別の PC で見たときにプレイリストとして取り込めるようにする。
   * 失敗してもローカル側は変えない (次回の同期でまた試す)。
   */
  const ensureSyncKey = async (id: number, mylistId: string): Promise<void> => {
    if (library.playlistDao.getSyncKey(id)) return;
    const key = randomUUID();
    try {
      await MyListClient.updateMylist(mylistId, { description: (cur) => withPlaylistSyncKey(cur, key) });
      library.playlistDao.setSyncKey(id, key);
    } catch (e) {
      log.warn('playlist: failed to attach sync key:', e);
    }
  };

  ipcMain.handle(IpcChannel.PLAYLIST_SERVER_SYNC, (_e, args: { id: number; force?: boolean }) =>
    // 同じプレイリストの同期は直列に (並走するとサーバーへ二重に追加・削除し、基準も不正になる)
    runExclusive(`playlist-sync:${args.id}`, async () => {
      assertOwnPlaylist(args.id);
      const mylistId = library.playlistDao.getServerMylistId(args.id);
      if (!mylistId) return { ok: false as const, reason: 'notSynced' as const };
      if (!(await NicoContext.get().isLoggedIn())) return { ok: false as const, reason: 'notLoggedIn' as const };
      await ensureSyncKey(args.id, mylistId);
      const result = await mergePlaylistWithServer(mylistId, playlistStore(args.id), { force: args.force === true });
      return { ok: true as const, result };
    })
  );

  ipcMain.handle(IpcChannel.PLAYLIST_SET_SYNC, (_e, args: { id: number; enabled: boolean }) =>
    runExclusive(`playlist-sync:${args.id}`, async () => {
      assertOwnPlaylist(args.id);
      if (!args.enabled) {
        // 解除してもニコニコ側のマイリストは消さない。登録キーは取り込み除外にして、復活させない
        library.playlistDao.unlink(args.id);
        return { ok: true as const };
      }
      if (!(await NicoContext.get().isLoggedIn())) return { ok: false as const, reason: 'notLoggedIn' as const };
      let mylistId = library.playlistDao.getServerMylistId(args.id);
      if (!mylistId) {
        const pl = library.playlistDao.list(AccountManager.key).find((p) => p.id === args.id);
        if (!pl) throw new Error('プレイリストが見つかりません');
        // 非公開で作成。説明文にプレイリスト固有の登録キーを入れる。作成に失敗した (上限など) ときは例外にして、リンクを作らない
        const key = randomUUID();
        mylistId = await MyListClient.createMylist(pl.name, false, buildPlaylistSyncDescription(key));
        library.playlistDao.linkServer(args.id, mylistId, key);
      } else {
        await ensureSyncKey(args.id, mylistId);
      }
      // 初回マージ (基準が無いので和集合)。失敗してもリンクは残し、次回の同期で再試行できる
      let result: PlaylistSyncResult | undefined;
      let error: string | undefined;
      try {
        result = await mergePlaylistWithServer(mylistId, playlistStore(args.id));
      } catch (e) {
        log.warn('playlist initial sync failed:', e);
        error = toUserFriendlyErrorMessage(e);
      }
      return { ok: true as const, result, error };
    })
  );

  // 別の PC で作られたプレイリスト同期用マイリスト (登録キー付き) を、この PC のプレイリストとして取り込む。
  // この PC で削除・同期解除したもの (取り込み除外のキー) や、すでに取り込み済みのものは対象外
  const adopting = new Map<string, Promise<Array<{ id: number; name: string }>>>();
  const adoptServerPlaylists = async (): Promise<Array<{ id: number; name: string }>> => {
    if (!(await NicoContext.get().isLoggedIn())) return [];
    // 取り込み中にアカウントが切り替わっても、始めたアカウントの行として扱う
    const account = AccountManager.key;
    const known = new Set([...library.playlistDao.listSyncKeys(account), ...library.playlistDao.listDismissedKeys(account)]);
    const linkedIds = new Set(
      library.playlistDao.list(account).flatMap((p) => (p.serverMylistId ? [p.serverMylistId] : []))
    );
    const adopted: Array<{ id: number; name: string }> = [];
    for (const m of await MyListClient.fetchOwnMylistsCompact()) {
      const key = extractPlaylistSyncKey(m.description);
      if (!key || known.has(key) || linkedIds.has(m.id)) continue;
      try {
        const pl = library.playlistDao.createLinked(account, m.name, m.id, key);
        known.add(key);
        adopted.push({ id: pl.id, name: pl.name });
        // 動画を取り込む (ローカルが空で基準も無いので、サーバー側の動画がそのまま入る)
        await mergePlaylistWithServer(m.id, playlistStore(pl.id)).catch((e) =>
          log.warn(`playlist adopt: initial sync failed (${m.id}):`, e)
        );
      } catch (e) {
        log.warn(`playlist adopt failed (${m.id}):`, e);
      }
    }
    return adopted;
  };
  ipcMain.handle(IpcChannel.PLAYLIST_ADOPT_SERVER, () => {
    // 画面の再描画などで続けて呼ばれても、同時に二重で取り込まない
    const account = AccountManager.key;
    let running = adopting.get(account);
    if (!running) {
      running = adoptServerPlaylists().finally(() => {
        adopting.delete(account);
      });
      adopting.set(account, running);
    }
    return running;
  });

  ipcMain.handle(IpcChannel.PLAYLIST_LIST_CONTAINING, (_e, videoId: string) => {
    return library.playlistDao.listPlaylistIdsForVideo(AccountManager.key, videoId);
  });

  // --- アカウント間のデータ移動・コピー (誤ったアカウントに紐づいたデータを直す) ---
  /** 録画予約の持ち主。account 未設定 (マルチアカウント導入前) は今のアカウント扱い */
  const reservationOwner = (r: { account?: string }): string => r.account ?? AccountManager.key;
  const countReservations = (account: string): number =>
    (getConfigStore().get('liveRecordReservations') ?? []).filter((r) => reservationOwner(r) === account).length;

  ipcMain.handle(IpcChannel.ACCOUNT_DATA_LIST, (): AccountDataEntry[] => {
    const ids = new Set(library.listAccountsWithData());
    for (const r of getConfigStore().get('liveRecordReservations') ?? []) ids.add(reservationOwner(r));
    return [...ids]
      .map((id) => ({ id, counts: { ...library.countAccountData(id), liveReservation: countReservations(id) } }))
      .filter((e) => e.counts.mylist + e.counts.playlist + e.counts.schedule + e.counts.liveReservation > 0);
  });

  ipcMain.handle(IpcChannel.ACCOUNT_DATA_TRANSFER, (_e, req: AccountDataTransferRequest): AccountDataCounts => {
    const registered = new Set(AccountManager.getState().accounts.map((a) => a.id));
    if (typeof req?.from !== 'string' || typeof req?.to !== 'string') throw new Error('移動元と移動先を指定してください');
    if (!req.to || !registered.has(req.to)) throw new Error('移動先は登録済みのアカウントを選んでください');
    if (req.from === req.to) throw new Error('移動元と移動先が同じです');
    if (req.mode !== 'move' && req.mode !== 'copy') throw new Error('移動かコピーかを選んでください');
    const { mylist, playlist, schedule, liveReservation } = req.kinds ?? ({} as AccountDataTransferRequest['kinds']);
    if (!mylist && !playlist && !schedule && !liveReservation) throw new Error('移すデータを選んでください');

    const done = library.transferAccountData(req.from, req.to, { mylist: !!mylist, playlist: !!playlist, schedule: !!schedule }, req.mode);
    let reservations = 0;
    if (liveReservation) {
      const store = getConfigStore();
      const all = store.get('liveRecordReservations') ?? [];
      const mine = all.filter((r) => reservationOwner(r) === req.from);
      const destIds = new Set(all.filter((r) => reservationOwner(r) === req.to).map((r) => r.programId));
      // 移動先に同じ番組の予約があればそちらを優先する
      const incoming = mine.filter((r) => !destIds.has(r.programId)).map((r) => ({ ...r, account: req.to }));
      const rest = req.mode === 'move' ? all.filter((r) => reservationOwner(r) !== req.from) : all;
      store.set('liveRecordReservations', [...rest, ...incoming].sort((a, b) => a.beginAtMs - b.beginAtMs));
      reservations = mine.length;
    }
    log.info(`account data ${req.mode}: ${req.from || '(未ログイン)'} -> ${req.to}`, { ...done, liveReservation: reservations });
    return { ...done, liveReservation: reservations };
  });

  // --- 再生位置レジューム ---
  ipcMain.handle(IpcChannel.RESUME_GET, (_e, videoKey: string) => {
    return library.resumeDao.get(videoKey);
  });

  ipcMain.handle(
    IpcChannel.RESUME_SAVE,
    (_e, args: { videoKey: string; positionSec: number; durationSec: number }) => {
      library.resumeDao.save(args.videoKey, args.positionSec, args.durationSec);
      return true;
    }
  );

  ipcMain.handle(IpcChannel.RESUME_CLEAR, (_e, videoKey: string) => {
    library.resumeDao.clear(videoKey);
    return true;
  });

  ipcMain.handle(IpcChannel.RESUME_LIST_BATCH, (_e, videoKeys: string[]) => {
    return library.resumeDao.listBatch(videoKeys);
  });

  // --- ニコニコ市場情報ファイルを開く ---
  ipcMain.handle(IpcChannel.LIBRARY_OPEN_ICHIBA, async (_e, videoUri: string) => {
    const fsmod = await import('node:fs');
    const pmod = await import('node:path');
    const { VideoFileSuffix } = await import('@shared/constants');
    const dir = pmod.dirname(videoUri);
    const base = pmod.basename(videoUri).replace(/\.[^.]+$/, '');
    const htmlPath = pmod.join(dir, `${base}${VideoFileSuffix.ICHIBA_INFO_HTML}`);
    if (!fsmod.existsSync(htmlPath)) return null;
    await shell.openPath(htmlPath);
    return htmlPath;
  });

  // ライブラリ フォルダ操作
  ipcMain.handle(IpcChannel.LIBRARY_CHECK_BATCH, async (_e, videoIds: string[]) => {
    const root = path.resolve(library.videoDir);
    const result: string[] = [];
    const CHUNK_SIZE = 50;
    for (let i = 0; i < videoIds.length; i += CHUNK_SIZE) {
      const chunk = videoIds.slice(i, i + CHUNK_SIZE);
      for (const id of chunk) {
        const v = library.videoDao.getByKey(id);
        if (!v) continue;
        if (isInsideDir(root, v.uri)) result.push(id);
      }
      if (i + CHUNK_SIZE < videoIds.length) {
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
    }
    return result;
  });

  ipcMain.handle(IpcChannel.LIBRARY_FOLDER_CREATE, async (_e, folderName: string) => {
    const fsmod = await import('node:fs');
    const pmod = await import('node:path');
    const dir = pmod.join(library.videoDir, toFolderName(folderName));
    fsmod.mkdirSync(dir, { recursive: true });
    return dir;
  });

  ipcMain.handle(
    IpcChannel.LIBRARY_VIDEO_MOVE,
    async (_e, { videoIds, targetFolder }: { videoIds: number[]; targetFolder: string }) => {
      const fsmod = await import('node:fs');
      const pmod = await import('node:path');
      const { VideoFileSuffix } = await import('@shared/constants');
      if (!isSameOrInsideDir(library.videoDir, targetFolder)) throw new Error('ライブラリの外のフォルダへは移動できません');
      if (!fsmod.existsSync(targetFolder)) throw new Error('移動先のフォルダが見つかりません');
      const failed: string[] = [];
      /** 本体は移せたが、移せなかった付属ファイルがある動画 */
      const leftBehind: string[] = [];
      let notFound = 0;
      for (const id of videoIds) {
        const video = library.videoDao.getById(id);
        if (!video) {
          notFound++;
          continue;
        }
        const newUri = pmod.join(targetFolder, pmod.basename(video.uri));
        if (pmod.relative(video.uri, newUri) === '') continue; // もう移動先にある
        if (isDownloading(video.uri)) {
          failed.push(`${video.videoName}: ダウンロード中のため移動できません`);
          continue;
        }
        const dir = pmod.dirname(video.uri);
        const base = pmod.basename(video.uri).replace(/\.[^.]+$/, '');
        const videoId = LibraryScanner.extractVideoId(base);
        const targets = videoId
          ? LibraryScanner.findRelatedFiles(dir, videoId)
          : [video.uri];

        // 市場情報だけは、動画を削除しても残る。残っていたものは、動画と一緒に移すもので置き換える
        const mustNotExist = [video.uri, ...targets].filter((p) => !p.endsWith(VideoFileSuffix.ICHIBA_INFO_HTML));
        if (mustNotExist.some((src) => fsmod.existsSync(pmod.join(targetFolder, pmod.basename(src))))) {
          failed.push(`${video.videoName}: 移動先に同名のファイルがあります`);
          continue;
        }
        // 本体を先に移す。移せなければ、コメントなども一覧の登録も元のままにする
        try {
          fsmod.renameSync(video.uri, newUri);
        } catch (e) {
          log.warn('move error:', video.uri, '->', newUri, e);
          failed.push(`${video.videoName}: ファイルを移動できませんでした (再生中なら閉じてください)`);
          continue;
        }
        let left = 0;
        for (const src of targets) {
          if (pmod.relative(src, video.uri) === '') continue;
          const dest = pmod.join(targetFolder, pmod.basename(src));
          try {
            fsmod.renameSync(src, dest);
          } catch (e) {
            log.warn('move error:', src, '->', dest, e);
            left++;
          }
        }
        if (left > 0) leftBehind.push(`${video.videoName}: コメントなどのファイル ${left} 個が、元のフォルダ (${dir}) に残っています`);
        if (videoId) ctx.dlManager.relocateVideo(videoId, dir, targetFolder);
        const movedThumb = video.thumbUrl ? pmod.join(targetFolder, pmod.basename(video.thumbUrl)) : '';
        library.videoDao.relocateVideo(id, newUri, movedThumb && fsmod.existsSync(movedThumb) ? movedThumb : video.thumbUrl);
      }
      library.videoDao.cleanupOrphanFiles();
      const describe = (title: string, lines: string[]): string[] => {
        if (lines.length === 0) return [];
        const rest = lines.length > 5 ? [`ほか ${lines.length - 5} 件`] : [];
        return [title, ...lines.slice(0, 5), ...rest];
      };
      const messages = [
        ...describe(`${failed.length} 件を移動できませんでした`, failed),
        ...describe(`${leftBehind.length} 件で、動画だけを移動しました`, leftBehind)
      ];
      if (notFound > 0) messages.push(`${notFound} 件は、一覧の内容が変わっていたため移動していません。もう一度選んで移動してください`);
      if (messages.length > 0) throw new Error(messages.join('\n'));
      return true;
    }
  );

  /** DB の入っているフォルダは、移動も削除もさせない (保存先を変えた直後は、再起動するまで別のフォルダの中にあることがある) */
  const assertNoDatabaseIn = (folder: string): void => {
    if (isSameOrInsideDir(folder, library.systemDir)) {
      throw new Error('ライブラリのデータベースが入っているフォルダなので、移動・削除できません');
    }
  };

  /** フォルダを src から dest へ移す (名前変更・移動の共通処理)。DB の動画パスも付け替える */
  const relocateFolder = async (src: string, dest: string): Promise<string> => {
    const fsmod = await import('node:fs');
    if (!isInsideDir(library.videoDir, src) || !isInsideDir(library.videoDir, dest)) throw new Error('ライブラリの外のフォルダは移動できません');
    assertNoDatabaseIn(src);
    if (!fsmod.existsSync(src)) throw new Error('フォルダが見つかりません');
    // path.relative は Windows で大文字小文字を区別しないので、大文字小文字だけの変更を見落とさないよう文字列で比べる
    if (path.resolve(src) === path.resolve(dest)) return dest;
    if (isInsideDir(src, dest)) throw new Error('フォルダを自分の中には移動できません');
    if (ctx.dlManager.isRunningIn(src)) {
      throw new Error('このフォルダへダウンロード中です。終わってから、もう一度試してください');
    }
    // 大文字小文字だけの変更は、大文字小文字を区別しない FS では dest が src 自身を指す。実体が同じかで見分ける
    // (区別する FS で別の同名フォルダがあるときは衝突として弾く)
    if (fsmod.existsSync(dest)) {
      const a = fsmod.statSync(src);
      const b = fsmod.statSync(dest);
      const sameEntry = a.ino !== 0 && a.ino === b.ino && a.dev === b.dev;
      if (!(sameEntry && src.toLowerCase() === dest.toLowerCase())) {
        throw new Error('移動先にすでに同名のフォルダがあります');
      }
    }
    try {
      fsmod.renameSync(src, dest);
    } catch (e) {
      log.warn('folder relocate error:', src, '->', dest, e);
      throw new Error('フォルダを移動できませんでした。中のファイルを開いているアプリを閉じてから、もう一度試してください');
    }
    ctx.dlManager.relocateFolder(src, dest);
    const n = library.videoDao.relocateFolder(src, dest);
    log.info(`folder relocated: ${src} -> ${dest} (${n} videos)`);
    // 付け替え漏れ (DB に載っていないファイルなど) があっても動画を見失わないよう、続けてライブラリを更新する
    try {
      await startScan({ full: false });
    } catch (e) {
      log.warn('scan after folder relocate failed:', e);
    }
    return dest;
  };

  ipcMain.handle(
    IpcChannel.LIBRARY_FOLDER_RENAME,
    async (_e, args: { path: string; newName: string }): Promise<string> => {
      const dest = path.join(path.dirname(args.path), toFolderName(args.newName));
      return relocateFolder(args.path, dest);
    }
  );

  ipcMain.handle(
    IpcChannel.LIBRARY_FOLDER_MOVE,
    async (_e, args: { path: string; targetParent: string | null }): Promise<string> => {
      const parent = args.targetParent ?? library.videoDir;
      const dest = path.join(parent, path.basename(args.path));
      return relocateFolder(args.path, dest);
    }
  );

  ipcMain.handle(IpcChannel.LIBRARY_FOLDER_LIST, async () => {
    const fsmod = await import('node:fs');
    const pmod = await import('node:path');
    const root = library.videoDir;
    if (!fsmod.existsSync(root)) return [];
    // サブフォルダも含め階層をすべて返す (呼び出し側でパスのprefix関係からツリーを再構築する)。
    const result: string[] = [];
    const walk = (dir: string): void => {
      let entries: import('node:fs').Dirent[];
      try {
        entries = fsmod.readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const ent of entries) {
        if (!ent.isDirectory()) continue;
        // 直下の system は DB などの管理フォルダ (本家NNDDも同じ場所を使う) なので表示対象外
        if (dir === root && ent.name.toLowerCase() === 'system') continue;
        const p = pmod.join(dir, ent.name);
        result.push(p);
        walk(p);
      }
    };
    walk(root);
    return result;
  });

  ipcMain.handle(IpcChannel.LIBRARY_FOLDER_DELETE, async (_e, folderPath: string) => {
    const fsmod = await import('node:fs');
    if (!isInsideDir(library.videoDir, folderPath)) throw new Error('ライブラリの外のフォルダは削除できません');
    assertNoDatabaseIn(folderPath);
    if (!fsmod.existsSync(library.videoDir)) throw new Error('動画の保存先を開けません。ドライブの接続を確認してください');
    if (ctx.dlManager.isRunningIn(folderPath)) {
      throw new Error('このフォルダへダウンロード中です。終わってから、もう一度試してください');
    }
    let failure: unknown = null;
    try {
      fsmod.rmSync(folderPath, { recursive: true, force: true });
    } catch (e) {
      log.warn('folder delete error:', e);
      failure = e;
    }
    // 途中で失敗したときは、実際に消えた動画だけを一覧から外す
    for (const v of library.videoDao.listWithTags()) {
      if (isInsideDir(folderPath, v.uri) && !(failure && fsmod.existsSync(v.uri))) library.videoDao.delete(v.id);
    }
    if (failure) {
      throw new Error('フォルダの一部を削除できませんでした。中のファイルを開いているアプリを閉じてから、もう一度試してください');
    }
    return true;
  });

  ipcMain.handle(IpcChannel.LIBRARY_FOLDER_VIDEOS, async (_e, folderPath: string) => {
    const fsmod = await import('node:fs');
    const pmod = await import('node:path');
    const VIDEO_EXTS = new Set(['.mp4', '.flv', '.swf', '.webm', '.mkv', '.m4a']);
    if (!fsmod.existsSync(folderPath)) return [];
    try {
      const names = fsmod.readdirSync(folderPath);
      const lowerNames = new Set(names.map((name) => name.toLowerCase()));
      return names
        .filter((name) => VIDEO_EXTS.has(pmod.extname(name).toLowerCase()))
        // ニコ割素材 (動画本体と同じ動画IDを名乗る広告用Flash) は動画本体ではないので除外
        .filter((name) => !name.includes(NICOWARI_MARK))
        // 同名の .flv がある .swf は連続再生リストに入れない (.flv を優先して再生する)
        .filter((name) => !(
          pmod.extname(name).toLowerCase() === '.swf' &&
          lowerNames.has(name.slice(0, -4).toLowerCase() + '.flv')
        ))
        .sort((a, b) => a.localeCompare(b, 'ja'))
        .map((name) => pmod.join(folderPath, name));
    } catch {
      return [];
    }
  });

  // ニコ割SWFから画像・音声を取り出す
  ipcMain.handle(IpcChannel.LIBRARY_NICOWARI_READ, async (_e, swfPath: string) => {
    const pmod = await import('node:path');
    const name = pmod.basename(swfPath ?? '');
    if (!name.includes(NICOWARI_MARK) || !name.toLowerCase().endsWith('.swf')) {
      throw new Error('ニコ割のSWFファイルではありません');
    }
    return readNicowariSwf(swfPath);
  });

  // mediabunny 出力の mp4 を本家 NNDD で再生できる形に直す (設定 > デバッグ)
  let repairController: AbortController | null = null;
  ipcMain.handle(IpcChannel.LIBRARY_REPAIR_MP4_CANCEL, () => {
    if (!repairController) return false;
    repairController.abort();
    return true;
  });
  ipcMain.handle(IpcChannel.LIBRARY_REPAIR_MP4, async (_e, args: { dryRun?: boolean }): Promise<Mp4RepairResult> => {
    if (repairController) throw new Error('mp4 の修復は実行中です');
    const controller = new AbortController();
    repairController = controller;
    try {
      return await repairLibraryMp4({
        rootDir: library.videoDir,
        dryRun: args?.dryRun !== false,
        signal: controller.signal,
        onProgress: (progress) => {
          for (const wc of webContents.getAllWebContents()) {
            wc.send(IpcChannel.LIBRARY_REPAIR_MP4_PROGRESS, progress);
          }
        }
      });
    } finally {
      repairController = null;
    }
  });
}
