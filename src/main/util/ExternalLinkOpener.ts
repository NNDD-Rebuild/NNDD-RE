import { BrowserWindow, session, shell } from 'electron';
import { NICO_COOKIE_DOMAIN, NicoApi } from '@shared/constants';
import { NicoContext } from '../nicovideo/NicoContext';
import { getConfigStore } from '../config/ConfigStore';
import { createLogger } from './Logger';

const log = createLogger('ExternalLink');

/** ニコニコ埋め込みプレイヤー用 session の partition */
export const NICONICO_PARTITION = 'persist:niconico';
/**
 * アプリ内ブラウザ用の partition。ズーム倍率は partition 内でホスト単位に共有されるため、
 * 埋め込みプレイヤーが nicovideo.jp に掛けた拡大率を引き継がないよう分ける
 */
export const INAPP_BROWSER_PARTITION = 'persist:niconico-browser';

/** NicoContext の Cookie (user_session 等) を指定 partition の session へ注入し、ログイン状態を引き継ぐ */
export async function injectNicoCookies(partition: string): Promise<void> {
  try {
    const nicoSes = session.fromPartition(partition);
    const cookies = await NicoContext.get().cookieStore.rawJar.getCookies(NicoApi.TOP);
    for (const c of cookies) {
      // 1 つ書き込めなくても、残りは続ける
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
      }).catch((e: unknown) => log.warn(`cookie injection failed (${c.key}):`, e));
    }
  } catch (e) {
    log.warn('cookie injection failed:', e);
  }
}

/** ニコニコのログイン状態を持つ Cookie */
const LOGIN_COOKIES = ['user_session', 'user_session_secure'];

/**
 * 埋め込みプレイヤーのログイン状態を、設定「ログイン情報を引き継ぐ」に合わせる。
 * partition は永続するため、引き継がない設定のときや NNDD-RE がログアウト中のときは、以前に渡した Cookie を消す
 */
export async function prepareEmbedLogin(): Promise<void> {
  try {
    const ses = session.fromPartition(NICONICO_PARTITION);
    for (const name of LOGIN_COOKIES) {
      for (const c of await ses.cookies.get({ name })) {
        const host = (c.domain ?? NICO_COOKIE_DOMAIN).replace(/^\./, '');
        await ses.cookies.remove(`https://${host}${c.path ?? '/'}`, name);
      }
    }
  } catch (e) {
    log.warn('failed to clear embed login cookies:', e);
  }
  if (getConfigStore().get('player').niconicoInheritLogin) await injectNicoCookies(NICONICO_PARTITION);
}

const isHttpUrl = (url: string): boolean => /^https?:\/\//i.test(url);

/**
 * アプリ内ブラウザで URL を開く。ログイン中なら Cookie を共有する。
 * ページ内の window.open / target=_blank は同じウィンドウで遷移させる。
 */
export async function openInAppBrowser(url: string): Promise<void> {
  await injectNicoCookies(INAPP_BROWSER_PARTITION);
  const win = new BrowserWindow({
    width: 1100,
    height: 780,
    title: url,
    autoHideMenuBar: true,
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
      partition: INAPP_BROWSER_PARTITION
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

/**
 * preload を持つアプリのウィンドウが、リンクなどで外部のページへ移動しないようにする。
 * http(s) のリンクは openLink で開き、それ以外は無視する。同じページの再読み込みは通す
 */
export function guardWindowNavigation(win: BrowserWindow): void {
  const wc = win.webContents;
  wc.setWindowOpenHandler((details) => {
    void openLink(details.url);
    return { action: 'deny' };
  });
  wc.on('will-navigate', (details) => {
    const samePage = (url: string): string => url.replace(/[?#].*$/, '');
    if (samePage(details.url) === samePage(wc.getURL())) return;
    details.preventDefault();
    void openLink(details.url);
  });
}
