import { BrowserWindow, dialog } from 'electron';
import { IpcChannel } from '@shared/types/ipc';
import { getConfigStore } from '../config/ConfigStore';
import { AccountManager } from '../nicovideo/auth/AccountManager';
import { AuthManager } from '../nicovideo/auth/AuthManager';
import { createLogger } from '../util/Logger';
import { isHeadless } from '../util/headless';
import { runExclusive } from '../util/KeyedMutex';
import { pickHandoffAccount } from './HandoffAccountPicker';

const log = createLogger('NnddLoginHandoff');

/**
 * NNDD がログイン画面を開いている間だけ立てる受け口 (NNDD の SessionLoginReceiver.as)。
 * コマンド URL はどのウェブサイトからでも開けるため、送り先は URL から受け取らず、ここで固定する
 */
const NNDD_LOGIN_URL = 'http://127.0.0.1:12301/NNDDLogin';
const POST_TIMEOUT_MS = 5000;

export interface LoginHandoffRequest {
  /** NNDD のログイン画面に出ている 6 桁のコード */
  code: string;
  /** NNDD が前回受け取ったアカウント。無ければ、どれを渡すか尋ねる */
  accountId?: string;
}

/** NNDD へ伝える、渡せなかった理由 */
type HandoffError = 'canceled' | 'offline' | 'otherAccount' | 'failed';

/** 送信内容 (Cookie の値) はログに出さない */
async function postToNndd(body: Record<string, string>): Promise<boolean> {
  try {
    const res = await fetch(NNDD_LOGIN_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      redirect: 'error',
      signal: AbortSignal.timeout(POST_TIMEOUT_MS)
    });
    if (res.status === 202) return true;
    log.warn('NNDD refused:', res.status);
  } catch (e) {
    log.warn('NNDD is not reachable:', e instanceof Error ? e.message : 'unknown');
  }
  return false;
}

/** 渡すアカウントを決める。やめたときは null */
async function chooseAccount(requestedId?: string): Promise<string | null> {
  const { accounts, activeId } = AccountManager.getState();
  // 「関連アプリに認証情報を渡す」が ON なら、確認せずに渡す (TV版への受け渡しと共通の設定)
  const allowed = getConfigStore().get('httpServer').shareAccountCookies;
  const requested = accounts.find((a) => a.id === requestedId);
  if (allowed) {
    if (requested) return requested.id;
    if (accounts.length === 1) return accounts[0].id;
  }
  if (isHeadless) {
    log.warn('confirmation is required, but running headless');
    return null;
  }

  // 前回のアカウント、使用中のアカウントの順で先頭に出す
  const rank = (id: string): number => (id === requestedId ? 0 : id === activeId ? 1 : 2);
  const sorted = [...accounts].sort((a, b) => rank(a.id) - rank(b.id));
  const picked = await pickHandoffAccount(sorted, !allowed);
  if (!picked) return null;
  if (picked.allowAlways) {
    getConfigStore().set('httpServer.shareAccountCookies', true);
    // 開いている設定画面の表示も合わせる
    for (const win of BrowserWindow.getAllWindows()) {
      if (!win.isDestroyed()) win.webContents.send(IpcChannel.CONFIG_CHANGED, 'httpServer.shareAccountCookies');
    }
  }
  return picked.accountId;
}

/** NNDD-RE にアカウントが無いときに、ログインしてもらう。やめたときは false */
async function loginFirst(): Promise<boolean> {
  if (isHeadless) return false;
  const { response } = await dialog.showMessageBox({
    type: 'question',
    title: 'NNDD-RE',
    message: 'NNDD-RE でニコニコ動画にログインしますか？',
    detail: 'NNDD からログイン情報を要求されましたが、NNDD-RE はまだログインしていません。ログインすると、NNDD に渡せます。',
    buttons: ['ログインする', 'キャンセル'],
    defaultId: 0,
    cancelId: 1,
    noLink: true
  });
  return response === 0 && (await AuthManager.login());
}

async function resolveSession(
  requestedId?: string
): Promise<{ accountId: string; userSession: string } | { error: HandoffError }> {
  // 旧単一アカウント時代のログイン情報だけがある場合は、先にアカウントへ移す
  if (AccountManager.getState().accounts.length === 0) await AccountManager.initialize();
  if (AccountManager.getState().accounts.length === 0 && !(await loginFirst())) return { error: 'canceled' };

  const accountId = await chooseAccount(requestedId);
  if (!accountId) return { error: 'canceled' };
  const result = await AuthManager.getUserSession(accountId, !isHeadless);
  return 'error' in result ? result : { accountId, userSession: result.userSession };
}

/**
 * NNDD (本家の後継版) のログイン画面へ、選んだアカウントの user_session を渡す。
 * セッションが切れていれば、保存パスワードなどでログインし直してから渡す。使用中のアカウントは変えない。
 */
export function handOffLogin({ code, accountId }: LoginHandoffRequest): Promise<void> {
  return runExclusive('nndd-login-handoff', async () => {
    // コードが合っているかを先に確かめる。NNDD が待っていなければ、何も表示せずに終わる
    if (!(await postToNndd({ code, status: 'started' }))) return;
    try {
      const result = await resolveSession(accountId);
      if ('error' in result) {
        log.info('login handoff was not completed:', result.error);
        await postToNndd({ code, status: 'error', error: result.error });
        return;
      }
      if (await postToNndd({ code, ...result })) log.info('login handoff completed');
    } catch (e) {
      log.error('login handoff failed:', e);
      await postToNndd({ code, status: 'error', error: 'failed' satisfies HandoffError });
    }
  });
}
