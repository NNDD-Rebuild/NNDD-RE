import { useCallback, useEffect, useState } from 'react';
import type {
  BackupResult,
  DataScope,
  DeviceFlowEvent,
  DeviceFlowStartResult,
  GitHubStatus,
  SyncProfile
} from '@shared/types';
import { toUserFriendlyErrorMessage } from '@shared/utils/errorMessage';
import { GitHubLoginArea } from './githubSync/GitHubLoginArea';
import { DeviceFlowModal } from './githubSync/DeviceFlowModal';
import { ProfileList } from './githubSync/ProfileList';
import { ProfileEditor } from './githubSync/ProfileEditor';
import { HonkeImportSettings } from './HonkeImportSettings';
import { AccountDataSection } from './general/AccountDataSection';
import { Hint, PageTitle, SettingsPage, StatusText } from './common';

export function BackupSettings(): JSX.Element {
  const [status, setStatus] = useState<GitHubStatus>({ loggedIn: false });
  const [loginLoading, setLoginLoading] = useState(false);
  const [loading, setLoading] = useState(true);
  /** GitHub上のGistを確認している間 true */
  const [importing, setImporting] = useState(false);

  const [deviceFlow, setDeviceFlow] = useState<{
    userCode: string;
    verificationUri: string;
  } | null>(null);
  const [deviceFlowStatusMessage, setDeviceFlowStatusMessage] = useState('');
  const [deviceFlowError, setDeviceFlowError] = useState<string | null>(null);
  const [loginError, setLoginError] = useState<string | null>(null);

  const [profiles, setProfiles] = useState<SyncProfile[]>([]);
  const [activeProfileId, setActiveProfileId] = useState<string | null>(null);
  const [uploading, setUploading] = useState(false);
  const [downloading, setDownloading] = useState(false);
  /** 直近のアップロード・ダウンロードの結果 (どのプロファイルのものか) */
  const [result, setResult] = useState<{ profileId: string; message: string } | null>(null);

  /** 直近の操作に失敗した理由 */
  const [actionError, setActionError] = useState<string | null>(null);
  const attempt = useCallback(async (label: string, action: () => Promise<void>): Promise<void> => {
    setActionError(null);
    try {
      await action();
    } catch (e) {
      setActionError(`${label}: ${toUserFriendlyErrorMessage(e)}`);
    }
  }, []);

  const refreshStatus = useCallback(async () => {
    const s = await window.nndd.invoke<GitHubStatus>(window.nndd.channels.GITHUB_STATUS);
    setStatus(s ?? { loggedIn: false });
  }, []);

  const refreshProfiles = useCallback(async () => {
    const list = await window.nndd.invoke<SyncProfile[]>(window.nndd.channels.BACKUP_LIST_PROFILES);
    setProfiles(list ?? []);
  }, []);

  const refreshActiveProfileId = useCallback(async () => {
    const id = await window.nndd.invoke<string | null>(
      window.nndd.channels.BACKUP_GET_ACTIVE_PROFILE_ID
    );
    setActiveProfileId(id ?? null);
  }, []);

  const importProfilesFromGitHub = useCallback(async () => {
    setImporting(true);
    try {
      await window.nndd.invoke(window.nndd.channels.BACKUP_IMPORT_PROFILES);
      await refreshProfiles();
    } finally {
      setImporting(false);
    }
  }, [refreshProfiles]);

  useEffect(() => {
    (async () => {
      let loggedIn = false;
      const load = async (): Promise<void> => {
        const s = await window.nndd.invoke<GitHubStatus>(window.nndd.channels.GITHUB_STATUS);
        setStatus(s ?? { loggedIn: false });
        await Promise.all([refreshProfiles(), refreshActiveProfileId()]);
        loggedIn = !!s?.loggedIn;
      };
      await attempt('プロファイルを読み込めませんでした', load);
      // 登録済みのプロファイルを先に表示し、GitHub との通信は待たない
      setLoading(false);
      // ログイン中なら、GitHub上の未連携Gistをプロファイルとして取り込む
      if (loggedIn) await attempt('GitHubのGistを確認できませんでした', importProfilesFromGitHub);
    })();
  }, [attempt, importProfilesFromGitHub, refreshProfiles, refreshActiveProfileId]);

  // Device Flow の進捗通知を購読
  useEffect(() => {
    return window.nndd.on(window.nndd.channels.GITHUB_DEVICE_FLOW_EVENT, (...args: unknown[]) => {
      const event = args[0] as DeviceFlowEvent;
      if (event.status === 'success') {
        setDeviceFlow(null);
        setDeviceFlowError(null);
        void attempt('ログイン後の読み込みに失敗しました', async () => {
          await refreshStatus();
          await importProfilesFromGitHub();
        });
      } else if (event.status === 'invalidated') {
        setStatus({ loggedIn: false });
        setActionError(event.message ?? null);
      } else if (event.status === 'expired' || event.status === 'denied' || event.status === 'error') {
        setDeviceFlowError(event.message ?? '認証に失敗しました');
      } else {
        setDeviceFlowStatusMessage(event.message ?? '');
      }
    });
  }, [attempt, refreshStatus, importProfilesFromGitHub]);

  const handleLogin = useCallback(async () => {
    setLoginLoading(true);
    setLoginError(null);
    try {
      const result = await window.nndd.invoke<DeviceFlowStartResult | { error: string }>(
        window.nndd.channels.GITHUB_START_DEVICE_FLOW
      );
      if (!result || 'error' in result) {
        setLoginError(result?.error ?? 'デバイスコードの取得に失敗しました');
        return;
      }
      setDeviceFlowError(null);
      setDeviceFlowStatusMessage('認証を待っています…');
      setDeviceFlow({ userCode: result.userCode, verificationUri: result.verificationUri });
    } catch (e) {
      setLoginError(toUserFriendlyErrorMessage(e));
    } finally {
      setLoginLoading(false);
    }
  }, []);

  const handleCancelDeviceFlow = useCallback(async () => {
    setDeviceFlow(null);
    setDeviceFlowError(null);
    await attempt('ログインの中止に失敗しました', async () => {
      await window.nndd.invoke(window.nndd.channels.GITHUB_CANCEL_DEVICE_FLOW);
    });
  }, [attempt]);

  const handleLogout = useCallback(async () => {
    await attempt('ログアウトできませんでした', async () => {
      await window.nndd.invoke(window.nndd.channels.GITHUB_LOGOUT);
      await refreshStatus();
    });
  }, [attempt, refreshStatus]);

  const handleSelectProfile = useCallback(async (id: string) => {
    await attempt('プロファイルを切り替えられませんでした', async () => {
      await window.nndd.invoke(window.nndd.channels.BACKUP_SET_ACTIVE_PROFILE, id);
      setActiveProfileId(id);
    });
  }, [attempt]);

  const handleAddProfile = useCallback(
    async (name: string) => {
      let added: SyncProfile | null = null;
      await attempt('プロファイルを追加できませんでした', async () => {
        added = await window.nndd.invoke<SyncProfile>(window.nndd.channels.BACKUP_ADD_PROFILE, name);
        await refreshProfiles();
      });
      if (added) await handleSelectProfile((added as SyncProfile).id);
    },
    [attempt, refreshProfiles, handleSelectProfile]
  );

  const handleRemoveProfile = useCallback(
    async (id: string) => {
      if (!window.confirm('このプロファイルを削除しますか? (Gist自体は削除されません)')) return;
      await attempt('プロファイルを削除できませんでした', async () => {
        await window.nndd.invoke(window.nndd.channels.BACKUP_REMOVE_PROFILE, id);
        if (activeProfileId === id) setActiveProfileId(null);
        await refreshProfiles();
      });
    },
    [attempt, activeProfileId, refreshProfiles]
  );

  const handleChangeScope = useCallback(
    async (profileId: string, scope: DataScope) => {
      await attempt('同期対象を変更できませんでした', async () => {
        await window.nndd.invoke(window.nndd.channels.BACKUP_UPDATE_PROFILE, profileId, {
          dataScope: scope
        });
        await refreshProfiles();
      });
    },
    [attempt, refreshProfiles]
  );

  const handleLinkGist = useCallback(
    async (profileId: string, gistId: string) => {
      await attempt('Gistと連携できませんでした', async () => {
        await window.nndd.invoke(window.nndd.channels.BACKUP_LINK_EXISTING_GIST, profileId, gistId);
        await refreshProfiles();
      });
    },
    [attempt, refreshProfiles]
  );

  const handleChangeAutoUpload = useCallback(
    async (profileId: string, enabled: boolean) => {
      await attempt('自動アップロードの設定を変更できませんでした', async () => {
        await window.nndd.invoke(window.nndd.channels.BACKUP_UPDATE_PROFILE, profileId, {
          autoUploadEnabled: enabled
        });
        await refreshProfiles();
      });
    },
    [attempt, refreshProfiles]
  );

  const handleUpload = useCallback(async (profileId: string) => {
    setUploading(true);
    setResult(null);
    try {
      const res = await window.nndd.invoke<BackupResult>(
        window.nndd.channels.BACKUP_UPLOAD,
        profileId
      );
      setResult({
        profileId,
        message: res?.ok ? 'アップロードが完了しました' : `アップロードに失敗しました: ${res?.error ?? '原因不明のエラー'}`
      });
      await refreshProfiles();
    } catch (e) {
      setResult({ profileId, message: `アップロードに失敗しました: ${toUserFriendlyErrorMessage(e)}` });
    } finally {
      setUploading(false);
    }
  }, [refreshProfiles]);

  const handleDownload = useCallback(async (profileId: string) => {
    setDownloading(true);
    setResult(null);
    try {
      const res = await window.nndd.invoke<BackupResult>(
        window.nndd.channels.BACKUP_DOWNLOAD,
        profileId
      );
      if (res?.ok) {
        setResult({ profileId, message: 'ダウンロードが完了しました。設定を反映するため画面をリロードします…' });
        setTimeout(() => window.location.reload(), 1200);
      } else {
        setResult({ profileId, message: `ダウンロードに失敗しました: ${res?.error ?? '原因不明のエラー'}` });
        await refreshProfiles();
      }
    } catch (e) {
      setResult({ profileId, message: `ダウンロードに失敗しました: ${toUserFriendlyErrorMessage(e)}` });
    } finally {
      setDownloading(false);
    }
  }, [refreshProfiles]);

  if (loading) {
    return <SettingsPage><Hint>読み込み中…</Hint></SettingsPage>;
  }

  const activeProfile = profiles.find((p) => p.id === activeProfileId) ?? null;

  return (
    <SettingsPage>
      <PageTitle title="バックアップ・移行">
        GitHub Gist を使ってアプリ設定・NGリスト・マイリスト・スケジュール・保存検索・プレイリスト・
        視聴履歴をバックアップ/同期できます。アップロードはプロファイルごとに手動、または
        「起動時・終了時に自動アップロード」を有効にすると自動で行われます(前回から変更がなければ
        スキップされます)。ダウンロード(ローカルへの反映)は誤操作防止のため常に手動です。
      </PageTitle>

      <div className="space-y-6">

      <GitHubLoginArea
        status={status}
        loading={loginLoading}
        onLogin={handleLogin}
        onLogout={handleLogout}
      />
      {loginError && <StatusText kind="error">{loginError}</StatusText>}
      {actionError && <StatusText kind="error">{actionError}</StatusText>}

      {status.loggedIn && (
        <>
          {importing && <Hint>GitHub上のGistを確認しています…</Hint>}
          <ProfileList
            profiles={profiles}
            activeProfileId={activeProfileId}
            onSelect={handleSelectProfile}
            onAdd={handleAddProfile}
            onRemove={handleRemoveProfile}
          />

          {activeProfile && (
            <ProfileEditor
              key={activeProfile.id}
              profile={activeProfile}
              onChangeScope={(scope) => handleChangeScope(activeProfile.id, scope)}
              onChangeAutoUpload={(enabled) => handleChangeAutoUpload(activeProfile.id, enabled)}
              onUpload={() => handleUpload(activeProfile.id)}
              onDownload={() => handleDownload(activeProfile.id)}
              onLinkGist={(gistId) => handleLinkGist(activeProfile.id, gistId)}
              uploading={uploading}
              downloading={downloading}
              resultMessage={result?.profileId === activeProfile.id ? result.message : null}
            />
          )}
        </>
      )}

      {deviceFlow && (
        <DeviceFlowModal
          userCode={deviceFlow.userCode}
          verificationUri={deviceFlow.verificationUri}
          statusMessage={deviceFlowStatusMessage}
          errorMessage={deviceFlowError}
          onCancel={handleCancelDeviceFlow}
        />
      )}
      </div>

      <HonkeImportSettings />

      <AccountDataSection />
    </SettingsPage>
  );
}
