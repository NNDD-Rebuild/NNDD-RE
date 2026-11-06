import { BrowserWindow, session, shell } from 'electron';
import { NICO_COOKIE_DOMAIN, NicoApi } from '@shared/constants';
import { NicoContext } from '../nicovideo/NicoContext';
import { getConfigStore } from '../config/ConfigStore';
import { createLogger } from './Logger';

const log = createLogger('ExternalLink');

/** アプリ内ブラウザとニコニコ埋め込みビューで共有する session の partition */
export const NICONICO_PARTITION = 'persist:niconico';

/** NicoContext の Cookie (user_session 等) を persist:niconico session へ注入し、ログイン状態を引き継ぐ */
export async function injectNicoCookies(): Promise<void> {
  try {
    const nicoSes = session.fromPartition(NICONICO_PARTITION);
    const cookies = await NicoContext.get().cookieStore.rawJar.getCookies(NicoApi.TOP);
    for (const c of cookies) {
      await nicoSes.cookies.set({
        url: NicoApi.WWW_BASE,
        name: c.key,
        value: c.value,
        domain: c.domain ?? NICO_COOKIE_DOMAIN,
        path: c.path ?? '/',
        secure: Boolean(c.secure),
        httpOnly: Boolean(c.httpOnly),
        ...(c.expires && c.expires !== 'Infinity'
          ? { expirationDate: Math.floor((c.expires instanceof Date ? c.expires : new Date(c.expires as string)).getTime() / 1000) }
          : {})
      });
    }
  } catch (e) {
    log.warn('cookie injection failed:', e);
  }
}

const isHttpUrl = (url: string): boolean => /^https?:\/\//i.test(url);

/**
 * アプリ内ブラウザで URL を開く。ログイン中なら Cookie を共有する。
 * ページ内の window.open / target=_blank は同じウィンドウで遷移させる。
 */
export async function openInAppBrowser(url: string): Promise<void> {
  await injectNicoCookies();
  const win = new BrowserWindow({
    width: 1100,
    height: 780,
    title: url,
    autoHideMenuBar: true,
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
      partition: NICONICO_PARTITION
    }
  });
  win.webContents.setWindowOpenHandler((details) => {
    if (isHttpUrl(details.url)) void win.loadURL(details.url);
    return { action: 'deny' };
  });
  win.webContents.on('page-title-updated', (_e, title) => {
    if (!win.isDestroyed()) win.setTitle(title);
  });
  void win.loadURL(url);
  win.show();
}

/**
 * 外部リンクを開く。設定 openLinksInApp が ON のとき http(s) はアプリ内ブラウザ、
 * それ以外は既定ブラウザ。http(s) 以外は何もしない。
 */
export async function openLink(url: string): Promise<void> {
  if (!isHttpUrl(url)) return;
  if (getConfigStore().get('openLinksInApp')) {
    await openInAppBrowser(url);
    return;
  }
  // Linuxでは既定ブラウザ (xdg-open) が存在しない環境で shell.openExternal を呼ぶと
  // ネイティブクラッシュすることがあるため、事前に存在確認する
  if (process.platform === 'linux') {
    const { execFile } = await import('node:child_process');
    const hasXdgOpen = await new Promise<boolean>((resolve) => {
      execFile('which', ['xdg-open'], (err) => resolve(!err));
    });
    if (!hasXdgOpen) {
      log.warn('xdg-open が見つからないため外部リンクを開けません:', url);
      return;
    }
  }
  await shell.openExternal(url);
}
