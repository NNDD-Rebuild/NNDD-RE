import { useEffect, useState } from 'react';
import { resolveBindMode } from '@shared/config/nnddConfig';
import { toUserFriendlyErrorMessage } from '@shared/utils/errorMessage';
import { LoginModal } from '../../common/LoginModal';
import { useConfig } from '@renderer/hooks/useConfig';
import { useAppStore } from '@renderer/store/useAppStore';
import { Btn, CheckRow, Hint, Section, StatusText } from '../common';

/** 設定 > 全般 > ニコニコ動画 ログイン (メール/ブラウザ ログイン、ログアウト、保存済み ID・PASS の削除) */
export function LoginSection(): JSX.Element {
  const isLoggedIn = useAppStore((s) => s.isLoggedIn);
  const accounts = useAppStore((s) => s.accounts);
  const setLoggedIn = useAppStore((s) => s.setLoggedIn);
  const [shareCredentials, setShareCredentials] = useConfig('httpServer.shareAccountCookies');
  const [bindMode] = useConfig('httpServer.bindMode');
  const [allowExternal] = useConfig('httpServer.allowExternal');
  const [authBusy, setAuthBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [showLoginModal, setShowLoginModal] = useState(false);
  const [hasSavedCredentials, setHasSavedCredentials] = useState(false);

  const refreshLoginStatus = (): void => {
    window.nndd
      .invoke<boolean>(window.nndd.channels.AUTH_STATUS)
      .then(setLoggedIn)
      .catch(() => setLoggedIn(false));
  };

  const refreshHasCredentials = (): void => {
    window.nndd
      .invoke<boolean>(window.nndd.channels.AUTH_HAS_CREDENTIALS)
      .then(setHasSavedCredentials)
      .catch(() => setHasSavedCredentials(false));
  };

  useEffect(refreshLoginStatus, []);
  // ログインやアカウントの切り替えのあとは、保存した認証情報の有無も変わる
  useEffect(refreshHasCredentials, [isLoggedIn, accounts]);

  const handleLogin = async (): Promise<void> => {
    setAuthBusy(true);
    setError(null);
    try {
      await window.nndd.invoke(window.nndd.channels.AUTH_OPEN_LOGIN_WINDOW);
      refreshLoginStatus();
    } catch (e) {
      setError(`ログインできませんでした: ${toUserFriendlyErrorMessage(e)}`);
    } finally {
      setAuthBusy(false);
    }
  };

  const handleLogout = async (): Promise<void> => {
    setAuthBusy(true);
    setError(null);
    try {
      await window.nndd.invoke(window.nndd.channels.AUTH_LOGOUT);
      refreshLoginStatus();
    } catch (e) {
      setError(`ログアウトできませんでした: ${toUserFriendlyErrorMessage(e)}`);
    } finally {
      setAuthBusy(false);
    }
  };

  const handleClearCredentials = async (): Promise<void> => {
    setError(null);
    try {
      await window.nndd.invoke(window.nndd.channels.AUTH_CLEAR_CREDENTIALS);
      setHasSavedCredentials(false);
    } catch (e) {
      setError(`ID・PASSを削除できませんでした: ${toUserFriendlyErrorMessage(e)}`);
    }
  };

  return (
    <>
      <Section title="ニコニコ動画 ログイン">
        <div className="flex items-center gap-2">
          <div className="flex-1 text-sm">
            {isLoggedIn ? (
              <StatusText kind="ok">● ログイン中</StatusText>
            ) : (
              <span className="text-nndd-subtext">○ 未ログイン</span>
            )}
          </div>
          {!isLoggedIn && (
            <>
              <Btn
                onClick={() => setShowLoginModal(true)}
                disabled={authBusy}
              >
                メールでログイン
              </Btn>
              <Btn onClick={handleLogin} disabled={authBusy}>
                {authBusy ? '処理中…' : 'ブラウザでログイン'}
              </Btn>
            </>
          )}
          {isLoggedIn && (
            <>
              <Btn onClick={handleLogout} disabled={authBusy}>
                {authBusy ? '処理中…' : 'ログアウト'}
              </Btn>
              {hasSavedCredentials && (
                <Btn onClick={handleClearCredentials} disabled={authBusy}>
                  ID・PASS削除
                </Btn>
              )}
            </>
          )}
        </div>
        {error && <StatusText kind="error">{error}</StatusText>}
        <Hint className="mt-2">
          「メールでログイン」はアプリ内でメール+パスワード+2段階認証コードを入力します。
          「ブラウザでログイン」は別ウィンドウで公式ログインページを開きます。
          「パスワードを保存」をチェックすると次回から自動ログインします。
        </Hint>
        <CheckRow
          checked={shareCredentials}
          onChange={setShareCredentials}
          label="NNDD-REの関連アプリに認証情報を渡す"
          hint="NNDDとTV版に、ログイン中のアカウントを渡せるようにします。"
        />
        {shareCredentials && (
          <StatusText kind="warn">
            ONの間は、内蔵HTTPサーバーにアクセスできる機器がアカウントのログイン情報(Cookie)を取得できます。信頼できるネットワークでのみONにしてください。
            {resolveBindMode({ bindMode, allowExternal }) !== 'loopback' &&
              ' 現在の待受範囲は、このPCの外にも公開されます (Tailscale 経由を含む)。'}
          </StatusText>
        )}
      </Section>
      {showLoginModal && (
        <LoginModal
          onClose={() => setShowLoginModal(false)}
          onLoggedIn={() => {
            refreshLoginStatus();
            refreshHasCredentials(); // パスワードを保存したかもしれない
          }}
        />
      )}
    </>
  );
}
