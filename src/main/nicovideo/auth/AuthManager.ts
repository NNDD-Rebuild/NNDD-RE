import { BrowserWindow, safeStorage, session } from 'electron';
import { NicoApi, NicoAuthCookieName, NicoEndpoint } from '@shared/constants';
import type { AutoReloginResult } from '@shared/types';
import { NicoContext } from '../NicoContext';
import { NicoHttp } from '../NicoHttp';
import { LoginWindow, type LoginWindowOptions, type LoginWindowResult, type SsoProvider } from './LoginWindow';
import { AccountManager } from './AccountManager';
import { CookieStore } from './CookieStore';
import { accountCookiePath, tempLoginCookiePath } from './accountPaths';
import { getConfigStore } from '../../config/ConfigStore';
import { createLogger } from '../../util/Logger';
import { runExclusive } from '../../util/KeyedMutex';
import { toUserFriendlyErrorMessage } from '@shared/utils/errorMessage';

const log = createLogger('AuthManager');

/** ログインウィンドウは全員が同じ partition を使うため、同時に 1 つだけ動かす */
const LOGIN_WINDOW_LOCK = 'login-window';

/** ID/Pass ログインの結果 */
export interface FormLoginResult {
  ok: boolean;
  error?: string;
}

/** ログイン確認 API のタイムアウト */
const LOGIN_CHECK_TIMEOUT_MS = 10000;

/** ログイン確認結果。unreachable = 通信不能 (オフライン/タイムアウト/5xx) でセッション状態は不明 */
export type LoginState = 'ok' | 'expired' | 'unreachable';

/** サイレント自動再ログイン (隠しウィンドウ) のタイムアウト */
const SILENT_RELOGIN_TIMEOUT_MS = 15000;

/** アプリ内フォームからのログイン 1 回分 */
interface FormLogin {
  abort: AbortController;
  /** フォームが閉じられ、2段階認証コードを尋ねても答える画面が無い */
  formClosed: boolean;
  /** 2段階認証コードを、フォームではなく、表示したログインウィンドウに入力してもらっている */
  manualMfa: boolean;
}

/** 2段階認証の状況の通知。manual なら、フォームでは受け付けず、表示したログインウィンドウに入力してもらう */
type MfaNotice = { error?: string; manual?: boolean };

/**
 * 認証高レベルAPI。
 * 元: nicovideo4as の Login.as, Niconicome-develop の Auth.cs
 */
export class AuthManager {
  private static _loggedOut = false;

  private static mfaNotifier: ((payload: MfaNotice) => boolean) | null = null;
  /** 2段階認証コードの入力待ち */
  private static pendingMfa: { login: FormLogin; resolve: (code: string | null) => void } | null = null;
  /** 最後に始めた、アプリ内フォームからのログイン */
  private static formLogin: FormLogin | null = null;
  /** 実行中の自動再ログイン (アカウントごと) */
  private static readonly autoReloginInFlight = new Map<string, Promise<AutoReloginResult>>();

  /** renderer への2FAコード要求通知先を登録 (メインウィンドウ生成後に呼ぶ)。fn は、通知を送れたかを返す */
  static setMfaNotifier(fn: (payload: MfaNotice) => boolean): void {
    this.mfaNotifier = fn;
  }

  /** renderer のフォームからコードを受け取る。キャンセルは null。答える画面がもう無ければ、待たずにログインを終わらせる */
  private static requestMfaCode(login: FormLogin, error?: string): Promise<string | null> {
    return new Promise((resolve) => {
      this.pendingMfa?.resolve(null);
      this.pendingMfa = { login, resolve };
      if (login.formClosed || !this.mfaNotifier?.({ error })) {
        this.pendingMfa = null;
        login.abort.abort();
        resolve(null);
      }
    });
  }

  /**
   * 2段階認証コードの入力待ちをやめ、そのログインを終わらせる。
   * 入力フォームの画面が無くなると待ちが終わらず、以後のログインがすべて LOGIN_WINDOW_LOCK で止まるため、
   * メインウィンドウを閉じたとき、手動のログインを始めるとき、フォームで「戻る」を押したときに呼ぶ
   */
  static cancelMfaWait(): void {
    // これから尋ねようとしている場合も、尋ねずに終わらせる
    if (this.formLogin) this.formLogin.formClosed = true;
    this.pendingMfa?.login.abort.abort();
    if (this.formLogin?.manualMfa) this.formLogin.abort.abort();
  }

  static get isLoggedOut(): boolean {
    return this._loggedOut;
  }

  /**
   * ログイン状態を確認 (保存済みCookieの有効性)。
   *
   * トップページ (NicoApi.TOP) は未ログインでも 200 を返すため、
   * それでの判定は「実際はセッションが切れているのにログイン中と誤判定し続ける」
   * バグを生む (起動時にセッション切れを検知できず、自動再ログインが発動しない)。
   * 代わりにログイン必須の実APIを叩き、ステータスコードで判定する。
   * ここで受け取る Set-Cookie は破棄しない (user_session 延長の恩恵を受ける)。
   */
  static async checkLoggedIn(): Promise<boolean> {
    return (await this.checkLoginState()) === 'ok';
  }

  /**
   * ログイン状態を3値で返す。通信エラー・タイムアウト・認証以外のステータス (5xx 等) は
   * 'unreachable' とし、セッション切れ ('expired': Cookie なし / 401 / 403) と区別する。
   * オフライン時に「セッション切れ」と誤判定して再ログインを試みないために使う。
   */
  static async checkLoginState(): Promise<LoginState> {
    const ctx = NicoContext.get();
    if (!(await ctx.isLoggedIn())) return 'expired';
    return this.probeLogin(ctx.http);
  }

  private static async probeLogin(http: NicoHttp, noCookieReceive = false): Promise<LoginState> {
    try {
      const res = await http.fetch(NicoEndpoint.myMylists(), {
        timeoutMs: LOGIN_CHECK_TIMEOUT_MS,
        noCookieReceive
      });
      if (res.status === 200) return 'ok';
      if (res.status === 401 || res.status === 403) return 'expired';
      log.warn(`checkLoginState: unexpected status ${res.status}`);
      return 'unreachable';
    } catch (e) {
      log.warn('checkLoginState failed:', e);
      return 'unreachable';
    }
  }

  /**
   * ブラウザログインウィンドウを開いてCookieを取得。
   * ssoProvider 指定時は Apple/Google/LINE/X/Facebook ボタンを自動クリックする。
   *
   * LoginWindow は永続化された partition ('persist:nndd-login') を使うため、
   * 前回ログイン時の Cookie が残ったままだとニコニコ側で既ログイン扱いとなり、
   * フォーム入力なしに素通りしてしまう (=保存パスワードでの自動ログインに見える)。
   * ここで毎回クリアし、アプリ内の保存パスワード/通常セッションとは独立した
   * まっさらな状態からブラウザログインを開始させる。
   * 2段階認証の信頼トークンも消えるが、どのアカウントでログインするか不明なため
   * ここでは復元しない (ID/Pass ログインは LoginWindow 側でアカウント別に復元する)。
   */
  static async login(parent?: BrowserWindow, ssoProvider?: SsoProvider): Promise<boolean> {
    this.cancelMfaWait();
    return runExclusive(LOGIN_WINDOW_LOCK, async () => {
      await session.fromPartition('persist:nndd-login').clearStorageData();
      return (await this.captureAndAdopt({ parent, ssoProvider })) === 'ok';
    });
  }

  /**
   * ログインウィンドウで取得した Cookie を、現在のアカウントを壊さないよう一時 CookieStore に受け、
   * ユーザーID確定後にアカウントとして登録・アクティブ化する (別アカウントの追加ログインも同じ経路)。
   * LOGIN_WINDOW_LOCK を取った状態で呼ぶこと。
   *
   * @param onlyIfActive 自動再ログイン用。終わったときにこのアカウントが選ばれたままのときだけアクティブにする
   *   (途中で別のアカウントへ切り替えたユーザーを、元のアカウントへ戻さない)
   */
  private static async captureAndAdopt(opts: LoginWindowOptions, onlyIfActive?: string): Promise<LoginWindowResult> {
    const temp = await CookieStore.load(tempLoginCookiePath());
    const result = await LoginWindow.openAndCaptureCookie(temp, opts);
    if (result !== 'ok') {
      await temp.clear();
      return result;
    }
    if (onlyIfActive !== undefined && this._loggedOut) {
      await temp.clear();
      return 'failed';
    }
    const adopted = await AccountManager.adopt(temp, onlyIfActive);
    if (!adopted) {
      await temp.clear();
      return 'failed';
    }
    if (adopted === 'saved') return 'failed';
    this._loggedOut = false;
    return 'ok';
  }

  /** アクティブアカウントの保存済み認証情報 (アカウント未登録なら旧形式) */
  private static getSavedCredentials(): { email: string; enc: string } | null {
    const active = AccountManager.getActive();
    if (active) {
      return active.email && active.passwordEnc
        ? { email: active.email, enc: active.passwordEnc }
        : null;
    }
    const auth = getConfigStore().get('auth');
    return auth.savedEmail && auth.savedPasswordEnc
      ? { email: auth.savedEmail, enc: auth.savedPasswordEnc }
      : null;
  }

  /** 登録済みアカウントへ切り替え、セッションが切れていれば保存パスワードで再ログインを試みる */
  static async switchAccount(id: string): Promise<{
    ok: boolean;
    needLogin?: boolean;
    /** 通信できず、ログイン状態を確かめられない (アカウントは切り替わっている) */
    unreachable?: boolean;
    error?: string;
  }> {
    if (!(await AccountManager.activate(id))) {
      return { ok: false, error: 'アカウントが見つかりません' };
    }
    this._loggedOut = false;
    const result = await this.autoRelogin();
    if (result.ok) {
      void AccountManager.refreshActiveProfile();
      return { ok: true };
    }
    if (result.unreachable) return { ok: false, unreachable: true, error: result.error };
    return {
      ok: false,
      needLogin: true,
      error: result.noCredentials ? undefined : result.error
    };
  }

  /**
   * メールアドレス/パスワードによるアプリ内ログイン (2段フォールバック)。
   * ログインは Cloudflare Turnstile 保護の SPA でトークンが必須のため、API直叩きは行わない。
   *  ① 隠しログインウィンドウ (managed Turnstile 自動解決狙い。2FA はアプリ内フォームで入力)
   *  → 失敗時 ② ログインウィンドウ表示 (ユーザーが Turnstile/2FA を解く)
   */
  static async loginWithCredentials(
    email: string,
    password: string,
    parent?: BrowserWindow
  ): Promise<FormLoginResult> {
    this.cancelMfaWait();
    const credentials = { email, password };
    const login: FormLogin = { abort: new AbortController(), formClosed: false, manualMfa: false };
    this.formLogin = login;

    const hidden = await this.tryLoginWindow(credentials, { show: false, login });
    if (hidden === 'ok') return { ok: true };
    // 2段階認証をキャンセルして表示されたウィンドウを、ユーザーが閉じた。やめたいので、次のウィンドウは開かない
    if (hidden === 'closed') return { ok: false, error: 'ログインをキャンセルしました' };

    // 表示ウィンドウでは 2段階認証コードをページ上で直接入力できる。アプリ内フォームも出すと
    // 入力欄が二重になるため login は渡さない (アプリ内フォームは隠しウィンドウ用)
    const visible = await this.tryLoginWindow(credentials, { show: true, parent });
    if (visible === 'ok') return { ok: true };
    return { ok: false, error: 'ログインがキャンセルされたか、完了しませんでした' };
  }

  /** LoginWindow でログイン試行し、成功なら _loggedOut を下ろす共通ヘルパ */
  private static async tryLoginWindow(
    credentials: { email: string; password: string },
    opts: {
      show: boolean;
      parent?: BrowserWindow;
      /** 渡すと、2段階認証コードをアプリ内フォームで尋ねる */
      login?: FormLogin;
    }
  ): Promise<LoginWindowResult> {
    const { login } = opts;
    return runExclusive(LOGIN_WINDOW_LOCK, async () => {
      try {
        return await this.captureAndAdopt({
          credentials,
          show: opts.show,
          parent: opts.parent,
          timeoutMs: opts.show ? undefined : SILENT_RELOGIN_TIMEOUT_MS,
          requestMfaCode: login && ((error) => this.requestMfaCode(login, error)),
          onMfaManual:
            login &&
            (() => {
              login.manualMfa = true;
              if (!login.formClosed) this.mfaNotifier?.({ manual: true });
            }),
          signal: login?.abort.signal
        });
      } finally {
        // コードの入力待ちのままウィンドウが終わったら、待ちを捨てる (後から入力したコードを受理したことにしない)
        this.pendingMfa?.resolve(null);
        this.pendingMfa = null;
      }
    });
  }

  /**
   * 2段階認証コードをログインウィンドウへ渡す (空文字=フォームを閉じた)。
   * コードを尋ねていない間に閉じたときは覚えておき、後からコードが必要になったらログインを終わらせる。
   * 戻り値は「受理した」ことのみを表し、ログイン完了は元の loginWithCredentials の結果で通知される。
   */
  static completeMfa(code: string): FormLoginResult {
    const pending = this.pendingMfa;
    if (!pending) {
      if (code) return { ok: false, error: '2段階認証の受付が終わっています。もう一度ログインしてください' };
      if (this.formLogin) this.formLogin.formClosed = true;
      return { ok: true };
    }
    this.pendingMfa = null;
    pending.resolve(code ? code : null);
    return { ok: true };
  }

  /** メール/パスワードを OS セキュアストレージに保存 */
  static saveCredentials(email: string, password: string): { ok: boolean; error?: string } {
    if (!safeStorage.isEncryptionAvailable()) {
      return { ok: false, error: 'パスワードを暗号化する OS の機能を使えないため、保存できません' };
    }
    try {
      const enc = safeStorage.encryptString(password).toString('base64');
      // ログイン直後に呼ばれるので、保存先は今ログインしたアクティブアカウント
      if (!AccountManager.setCredentials(email, enc)) {
        getConfigStore().set('auth', { savedEmail: email, savedPasswordEnc: enc });
      }
      log.debug('credentials saved for:', email);
      return { ok: true };
    } catch (e) {
      log.warn('failed to save credentials:', e);
      return { ok: false, error: toUserFriendlyErrorMessage(e) };
    }
  }

  /** 保存済み認証情報を削除 */
  static clearCredentials(): void {
    AccountManager.clearCredentials();
    const store = getConfigStore();
    store.delete('auth.savedEmail' as never);
    store.delete('auth.savedPasswordEnc' as never);
    log.debug('credentials cleared');
  }

  /** 保存済み認証情報が存在するか */
  static hasCredentials(): boolean {
    return this.getSavedCredentials() !== null;
  }

  /** 保存済みメールアドレスを返す */
  static getSavedEmail(): string | null {
    return this.getSavedCredentials()?.email ?? null;
  }

  /**
   * 起動時セッション確認 + 期限切れなら自動再ログイン。
   * 2段階認証が必要なときは失敗にし、手動のログインに任せる。
   */
  static autoRelogin(): Promise<AutoReloginResult> {
    // 起動時などに複数経路から同時に呼ばれると、2段階認証や端末登録が重複するため、
    // 同じアカウントの実行中の1本に相乗りさせる
    const account = AccountManager.key;
    let running = this.autoReloginInFlight.get(account);
    if (!running) {
      running = this.doAutoRelogin(account).finally(() => this.autoReloginInFlight.delete(account));
      this.autoReloginInFlight.set(account, running);
    }
    return running;
  }

  private static async doAutoRelogin(account: string): Promise<AutoReloginResult> {
    const switched = (): boolean => AccountManager.key !== account;
    const switchedResult: AutoReloginResult = { ok: false, error: 'アカウントが切り替わったため、自動ログインを中止しました' };
    const state = await this.checkLoginState();
    if (switched()) return switchedResult;
    if (state === 'ok') return { ok: true };
    if (state === 'unreachable') {
      return { ok: false, unreachable: true, error: 'ニコニコに接続できません。ネットワークを確認してください' };
    }

    const saved = this.getSavedCredentials();
    if (!saved) return { ok: false, noCredentials: true };
    const { email, enc } = saved;

    let password: string;
    try {
      password = safeStorage.decryptString(Buffer.from(enc, 'base64'));
    } catch (e) {
      // キーリングが未解錠など、一時的に読めないこともあるため、保存した情報は消さない
      log.warn('failed to decrypt saved password:', e);
      return { ok: false, error: '保存したパスワードを読み出せませんでした。手動でログインしてください' };
    }

    log.verbose('auto relogin for:', email);
    try {
      // 起動時は無音優先: 隠しウィンドウのみ。表示ウィンドウは起動時に勝手に出さない
      // (失敗時は期限切れ通知経由でユーザーが手動ログインに進む)。
      const hiddenOk = await runExclusive(LOGIN_WINDOW_LOCK, async () => {
        // 手動のログインが終わるのを待っていた場合は、もう必要ないことがある
        if (switched() || this._loggedOut) return false;
        if ((await this.checkLoginState()) === 'ok') return true;
        const result = await this.captureAndAdopt(
          { credentials: { email, password }, show: false, timeoutMs: SILENT_RELOGIN_TIMEOUT_MS },
          account
        );
        return result === 'ok';
      });
      // 旧形式の認証情報でのログインは、成功するとアカウントが登録されてキーが変わる。切り替えと取り違えないよう、先に成功を見る
      if (hiddenOk) return { ok: true };
      if (switched()) return switchedResult;

      // サイレント失敗は ID/Pass 誤りと断定できない (Turnstile/2FA 要求の可能性) ため
      // 保存情報は消さず、ユーザーの手動ログインに委ねる。
      log.warn('silent auto relogin did not complete (credentials kept)');
      return { ok: false, error: '自動ログインに失敗しました。手動でログインしてください' };
    } catch (e) {
      log.warn('auto relogin error:', e);
      return { ok: false, error: toUserFriendlyErrorMessage(e) };
    }
  }

  /**
   * 登録済みアカウントの、有効な user_session を返す (他のアプリへ渡す用)。使用中のアカウントは変えない。
   * 切れていれば、保存パスワードで裏でログインし直し、できなければログインウィンドウを表示する。
   *
   * @param allowWindow false なら、ログインウィンドウを表示せずに失敗にする
   */
  static async getUserSession(
    id: string,
    allowWindow: boolean
  ): Promise<{ userSession: string } | { error: 'offline' | 'canceled' | 'otherAccount' | 'failed' }> {
    // 使用中のアカウントが途中で切り替わっても取り違えないよう、ファイルから読んだ写しで確かめる
    const check = async (): Promise<{ userSession: string } | { state: 'expired' | 'unreachable' }> => {
      const store = await CookieStore.load(accountCookiePath(id));
      const cookies = await store.rawJar.getCookies(NicoApi.TOP);
      const userSession = cookies.find((c) => c.key === NicoAuthCookieName.USER_SESSION)?.value;
      if (!userSession) return { state: 'expired' };
      const state = await this.probeLogin(new NicoHttp(store), true);
      return state === 'ok' ? { userSession } : { state };
    };

    return runExclusive(LOGIN_WINDOW_LOCK, async () => {
      const current = await check();
      if ('userSession' in current) return current;
      if (current.state === 'unreachable') return { error: 'offline' };

      const attempt = async (opts: LoginWindowOptions): Promise<LoginWindowResult | 'other'> => {
        const temp = await CookieStore.load(tempLoginCookiePath());
        const captured = await LoginWindow.openAndCaptureCookie(temp, opts);
        const result = captured === 'ok' ? await AccountManager.renewSession(temp, id) : captured;
        if (result !== 'ok') await temp.clear();
        return result;
      };

      const credentials = this.readAccountCredentials(id);
      let result: LoginWindowResult | 'other' = 'failed';
      if (credentials) {
        result = await attempt({ credentials, show: false, timeoutMs: SILENT_RELOGIN_TIMEOUT_MS });
      }
      if (result !== 'ok' && allowWindow) {
        // 前回の Cookie が残っていると、入力なしで前のアカウントにログインしてしまう
        if (!credentials) await session.fromPartition('persist:nndd-login').clearStorageData();
        result = await attempt({ credentials, show: true });
      }
      if (result === 'closed') return { error: 'canceled' };
      if (result === 'other') return { error: 'otherAccount' };
      if (result !== 'ok') return { error: 'failed' };

      const renewed = await check();
      return 'userSession' in renewed ? renewed : { error: 'failed' };
    });
  }

  /** 指定したアカウントの保存パスワード。無い・読み出せないときは undefined */
  private static readAccountCredentials(id: string): { email: string; password: string } | undefined {
    const account = getConfigStore().get('accounts').list.find((a) => a.id === id);
    if (!account?.email || !account.passwordEnc) return undefined;
    try {
      return {
        email: account.email,
        password: safeStorage.decryptString(Buffer.from(account.passwordEnc, 'base64'))
      };
    } catch (e) {
      log.warn('failed to decrypt saved password:', e);
      return undefined;
    }
  }

  /** 保存済み認証情報でログイン (モーダルから呼ばれる。実ブラウザウィンドウを表示) */
  static async loginWithSavedCredentials(parent?: BrowserWindow): Promise<FormLoginResult> {
    const saved = this.getSavedCredentials();
    if (!saved) {
      return { ok: false, error: '保存済みの認証情報がありません' };
    }
    const { email, enc } = saved;
    let password: string;
    try {
      password = safeStorage.decryptString(Buffer.from(enc, 'base64'));
    } catch (e) {
      // キーリングが未解錠など、一時的に読めないこともあるため、保存した情報は消さない
      log.warn('failed to decrypt saved password:', e);
      return { ok: false, error: '保存したパスワードを読み出せませんでした。手動でログインしてください' };
    }
    return this.loginWithCredentials(email, password, parent);
  }

  /**
   * ログアウト (Cookieを全クリア)。
   * 2段階認証の信頼トークン (MfaTrustStore) は消さない。再ログイン時に毎回 2段階認証を
   * 求められないようにするため。信頼の取り消しはニコニコ側の「信頼済みデバイス」で行う。
   */
  static async logout(): Promise<void> {
    const ctx = NicoContext.get();
    const account = AccountManager.key;
    try {
      // サーバー側にも通知 (失敗してもCookie破棄は続行)
      const res = await ctx.http.fetch(NicoApi.LOGOUT, {
        method: 'DELETE',
        timeoutMs: LOGIN_CHECK_TIMEOUT_MS,
        headers: {
          Origin: NicoApi.ACCOUNT_BASE,
          Referer: `${NicoApi.ACCOUNT_BASE}/`,
          'X-Frontend-Id': NicoApi.ACCOUNT_FRONTEND_ID,
          'X-Frontend-Version': NicoApi.ACCOUNT_FRONTEND_VERSION
        }
      });
      log.verbose('server logout status:', res.status);
    } catch (e) {
      log.warn('Server logout failed (ignored):', e);
    }
    // 応答を待つ間に別のアカウントへ切り替わっていたら、そちらの Cookie を消さない
    if (AccountManager.key !== account) return;
    await ctx.cookieStore.clear();
    this._loggedOut = true;
    // アカウントの選択も外す。ログアウト中にそのアカウントのマイリスト・NG・スケジュールなどを
    // 表示・同期・実行し続けないため (保存パスワードは残り、切替で再ログインできる)
    await AccountManager.deactivate();
  }
}
