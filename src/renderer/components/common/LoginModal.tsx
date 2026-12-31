import { useEffect, useRef, useState } from 'react';
import { toUserFriendlyErrorMessage } from '@shared/utils/errorMessage';
import { useAppStore } from '@renderer/store/useAppStore';

interface FormLoginResult {
  ok: boolean;
  error?: string;
}

interface Props {
  onClose: () => void;
  onLoggedIn: () => void;
  /** 別アカウントの追加ログイン。アクティブアカウントの保存メール/パスワードを引き継がない */
  addAccount?: boolean;
}

type Stage = 'credentials' | 'mfa';

type SsoProvider = 'apple' | 'google' | 'line' | 'x' | 'facebook';

const SSO_BUTTONS: { id: SsoProvider; label: string }[] = [
  { id: 'apple', label: 'Apple' },
  { id: 'google', label: 'Google' },
  { id: 'line', label: 'LINE' },
  { id: 'x', label: 'X' },
  { id: 'facebook', label: 'Facebook' }
];

/**
 * ログインモーダル。
 * ① ID/PW フォーム入力 (アプリ内ログイン)
 * ② 2段階認証コード入力 (必要時のみ)
 * ③ 「ブラウザでログイン」も併設
 */
export function LoginModal({
  onClose,
  onLoggedIn,
  addAccount
}: Props): JSX.Element {
  const showToast = useAppStore((s) => s.showToast);
  const [stage, setStage] = useState<Stage>('credentials');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [savePassword, setSavePassword] = useState(false);
  /** パスワードを保存してあるメールアドレス。これと同じなら、パスワードを入力しなくてもログインできる */
  const [credentialEmail, setCredentialEmail] = useState<string | null>(null);
  const hasSavedCredentials = credentialEmail !== null && email.trim() === credentialEmail;
  const [mfaCode, setMfaCode] = useState('');
  /** 2段階認証コードを、この画面ではなく、表示されたログインウィンドウに入力してもらうか */
  const [mfaManual, setMfaManual] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  /** ログインを始めるたびに増える番号。やめたログインの結果で、画面の表示を変えないために使う */
  const attemptRef = useRef(0);
  /** この画面を閉じたか。閉じた後にログインが成功しても、開き直された別のログイン画面を閉じないために使う */
  const closedRef = useRef(false);

  useEffect(() => {
    if (addAccount) return;
    void (async () => {
      const [savedEmail, hasCreds] = await Promise.all([
        window.nndd.invoke<string | null>(window.nndd.channels.AUTH_GET_SAVED_EMAIL).catch(() => null),
        window.nndd.invoke<boolean>(window.nndd.channels.AUTH_HAS_CREDENTIALS).catch(() => false)
      ]);
      if (savedEmail) {
        setEmail(savedEmail);
        setSavePassword(true);
      }
      setCredentialEmail(hasCreds ? savedEmail : null);
    })();
  }, [addAccount]);

  // ログイン処理中に main から2FAコード要求が来たらコード入力段へ切り替える
  useEffect(() => {
    return window.nndd.on(window.nndd.channels.AUTH_MFA_REQUEST, (payload: unknown) => {
      const { error: reqError, manual } = (payload ?? {}) as { error?: string; manual?: boolean };
      setStage('mfa');
      setMfaManual(!!manual);
      setMfaCode('');
      setError(reqError ?? null);
      setBusy(false);
    });
  }, []);

  const saveCredentialsIfNeeded = async (): Promise<void> => {
    if (savePassword && email && password) {
      const result = await window.nndd.invoke<{ ok: boolean; error?: string }>(
        window.nndd.channels.AUTH_SAVE_CREDENTIALS,
        { email, password }
      );
      if (!result.ok) {
        showToast(`パスワードを保存できませんでした: ${result.error ?? '原因不明のエラー'}`, 5000);
      }
    }
  };

  const handleLoginResult = async (res: FormLoginResult): Promise<void> => {
    if (res.ok) {
      await saveCredentialsIfNeeded();
      onLoggedIn();
      if (!closedRef.current) onClose();
      return;
    }
    setError(res.error ?? 'ログインに失敗しました');
  };

  const submitCredentials = async (): Promise<void> => {
    const attempt = ++attemptRef.current;
    setError(null);
    setBusy(true);
    try {
      let res: FormLoginResult;
      if (!password && hasSavedCredentials) {
        res = await window.nndd.invoke<FormLoginResult>(
          window.nndd.channels.AUTH_LOGIN_WITH_SAVED
        );
      } else {
        res = await window.nndd.invoke<FormLoginResult>(
          window.nndd.channels.AUTH_LOGIN_FORM,
          { email, password }
        );
      }
      if (res.ok || attempt === attemptRef.current) await handleLoginResult(res);
    } catch (e) {
      if (attempt === attemptRef.current) setError(toUserFriendlyErrorMessage(e));
    } finally {
      if (attempt === attemptRef.current) setBusy(false);
    }
  };

  const submitMfa = async (): Promise<void> => {
    setError(null);
    setBusy(true);
    try {
      const res = await window.nndd.invoke<FormLoginResult>(
        window.nndd.channels.AUTH_LOGIN_MFA,
        { code: mfaCode }
      );
      if (!res.ok) {
        setError(res.error ?? '2段階認証に失敗しました');
        setBusy(false);
      }
      // 成功時はコードを main へ渡しただけ。ログイン完了は AUTH_LOGIN_FORM 側の結果で処理する (busy 維持)
    } catch (e) {
      setError(toUserFriendlyErrorMessage(e));
      setBusy(false);
    }
  };

  const handleClose = (): void => {
    closedRef.current = true;
    // コードを尋ねられる前でも知らせる (後から求められても、答える画面が無い)
    void window.nndd
      .invoke(window.nndd.channels.AUTH_LOGIN_MFA, { code: '' })
      .catch(() => undefined);
    onClose();
  };

  /** 2段階認証をやめて、メールアドレスの入力へ戻る */
  const backToCredentials = (): void => {
    attemptRef.current++;
    void window.nndd
      .invoke(window.nndd.channels.AUTH_LOGIN_MFA, { code: '', cancel: true })
      .catch(() => undefined);
    setStage('credentials');
    setMfaCode('');
    setError(null);
  };

  const openBrowserLogin = async (ssoProvider?: SsoProvider): Promise<void> => {
    setBusy(true);
    try {
      const ok = await window.nndd.invoke<boolean>(
        window.nndd.channels.AUTH_OPEN_LOGIN_WINDOW,
        ssoProvider ? { ssoProvider } : undefined
      );
      if (ok) {
        onLoggedIn();
        if (!closedRef.current) onClose();
      }
    } finally {
      setBusy(false);
    }
  };

  const canSubmit = email && (password || hasSavedCredentials) && !busy;

  return (
    <div className="fixed inset-0 bg-black/60 flex items-center justify-center z-50">
      <div className="bg-nndd-panel border border-nndd-border rounded p-5 w-[360px] text-sm">
        <div className="flex justify-between items-center mb-3">
          <div className="font-bold">
            {addAccount ? 'アカウントを追加' : 'ニコニコ動画 ログイン'}
          </div>
          <button onClick={handleClose} className="text-nndd-subtext hover:text-nndd-text">
            ×
          </button>
        </div>

        {stage === 'credentials' && (
          <>
            <form
              onSubmit={(e) => {
                e.preventDefault();
                if (canSubmit) void submitCredentials();
              }}
            >
            <label className="block mb-2">
              <span className="text-nndd-subtext">メールアドレス / 電話番号</span>
              <input
                type="text"
                name="username"
                id="nndd-login-username"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                disabled={busy}
                className="w-full mt-1 px-2 py-1 bg-nndd-bg border border-nndd-border rounded"
                autoComplete="username"
              />
            </label>
            <label className="block mb-3">
              <span className="text-nndd-subtext">パスワード</span>
              <input
                type="password"
                name="password"
                id="nndd-login-password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                disabled={busy}
                className="w-full mt-1 px-2 py-1 bg-nndd-bg border border-nndd-border rounded"
                autoComplete="current-password"
                placeholder={hasSavedCredentials ? '●●●●●●●● (保存済み)' : ''}
              />
              {hasSavedCredentials && !password && (
                <span className="text-nndd-subtext text-xs mt-1 block">
                  空欄のまま送信すると保存済みパスワードを使用します
                </span>
              )}
            </label>
            <label className="flex items-center gap-2 mb-3 cursor-pointer select-none">
              <input
                type="checkbox"
                checked={savePassword}
                onChange={(e) => setSavePassword(e.target.checked)}
                disabled={busy}
                className="accent-nndd-accent"
              />
              <span className="text-nndd-subtext">パスワードを保存して次回から自動ログイン</span>
            </label>
            {error && (
              <div className="mb-2 text-red-500 dark:text-red-400 text-xs whitespace-pre-wrap">
                {error}
              </div>
            )}
            <button
              type="submit"
              disabled={!canSubmit}
              className="w-full py-1.5 bg-nndd-accent text-white rounded disabled:opacity-50"
            >
              {busy ? '送信中…' : 'ログイン'}
            </button>
            </form>
            <div className="my-3 text-center text-nndd-subtext text-xs">または</div>
            <button
              onClick={() => openBrowserLogin()}
              disabled={busy}
              className="w-full py-1.5 border border-nndd-border rounded hover:bg-nndd-border disabled:opacity-50"
            >
              ブラウザでログイン
            </button>
            <div className="my-3 text-center text-nndd-subtext text-xs">またはSSOでログイン</div>
            <div className="grid grid-cols-3 gap-2">
              {SSO_BUTTONS.map((sso) => (
                <button
                  key={sso.id}
                  onClick={() => openBrowserLogin(sso.id)}
                  disabled={busy}
                  title={`${sso.label}でログイン`}
                  className="py-1.5 border border-nndd-border rounded hover:bg-nndd-border disabled:opacity-50 text-xs"
                >
                  {sso.label}
                </button>
              ))}
            </div>
          </>
        )}

        {stage === 'mfa' && (
          <>
            <div className="mb-3 text-nndd-subtext text-xs">
              {mfaManual
                ? 'この画面からは認証できなかったため、ログインのウィンドウを表示しました。認証コードは、そちらに入力してください。ログインが済むと、この画面は閉じます。'
                : '登録された方法 (SMS / 認証アプリ等) で受け取った 6桁の認証コードを入力してください。'}
            </div>
            {!mfaManual && <label className="block mb-3">
              <span className="text-nndd-subtext">2段階認証コード</span>
              <input
                type="text"
                value={mfaCode}
                onChange={(e) => setMfaCode(e.target.value.replace(/\D/g, ''))}
                disabled={busy}
                inputMode="numeric"
                maxLength={6}
                className="w-full mt-1 px-2 py-1 bg-nndd-bg border border-nndd-border rounded tracking-widest"
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && mfaCode.length >= 6 && !busy) {
                    void submitMfa();
                  }
                }}
                autoFocus
              />
            </label>}
            {error && (
              <div className="mb-2 text-red-500 dark:text-red-400 text-xs whitespace-pre-wrap">
                {error}
              </div>
            )}
            {!mfaManual && <button
              onClick={submitMfa}
              disabled={busy || mfaCode.length < 6}
              className="w-full py-1.5 bg-nndd-accent text-white rounded disabled:opacity-50"
            >
              {busy ? '送信中…' : '認証'}
            </button>}
            <button
              onClick={backToCredentials}
              disabled={busy}
              className="w-full mt-2 py-1.5 text-nndd-subtext hover:text-nndd-text disabled:opacity-50"
            >
              ← 戻る
            </button>
          </>
        )}
      </div>
    </div>
  );
}
