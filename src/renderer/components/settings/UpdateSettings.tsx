import { useEffect, useState } from 'react';
import { toUserFriendlyErrorMessage } from '@shared/utils/errorMessage';
import { useAppStore } from '@renderer/store/useAppStore';
import { useConfig } from '@renderer/hooks/useConfig';
import { Btn, Hint, PageTitle, RadioGroup, Section, SettingsPage } from './common';
import { TelemetrySettings } from './TelemetrySettings';

type UpdateEvent =
  | { event: 'checking' }
  | { event: 'available'; info: { version?: string } }
  | { event: 'not-available'; info: { version?: string } }
  | { event: 'progress'; percent: number }
  | { event: 'downloaded'; info: { version?: string } }
  | { event: 'error'; message: string };

type AppInfo = {
  version: string;
  userData: string;
  libraryRoot: string;
  dbPath: string;
  cookiePath: string;
  logPath: string;
  cacheDir: string;
};

/**
 * 情報・自動更新パネル。
 */
export function UpdateSettings(): JSX.Element {
  const [info, setInfo] = useState<AppInfo | null>(null);
  const [status, setStatus] = useState<UpdateEvent | null>(null);
  const [updateMode, setUpdateMode] = useConfig('update.mode');
  const [updateChannel, setUpdateChannel] = useConfig('update.channel');

  useEffect(() => {
    window.nndd
      .invoke<AppInfo>(window.nndd.channels.SYS_GET_APP_INFO)
      .then(setInfo)
      .catch(() => {});
    const off = window.nndd.on(
      window.nndd.channels.UPDATE_EVENT,
      (payload: UpdateEvent) => setStatus(payload)
    );
    return off;
  }, []);

  const showToast = useAppStore((s) => s.showToast);

  const showError = (e: unknown): void => setStatus({ event: 'error', message: toUserFriendlyErrorMessage(e) });
  const check = (): void => {
    window.nndd.invoke(window.nndd.channels.UPDATE_CHECK).catch(showError);
  };
  const download = (): void => {
    window.nndd.invoke(window.nndd.channels.UPDATE_DOWNLOAD).catch(showError);
  };
  const install = (): void => {
    window.nndd.invoke(window.nndd.channels.UPDATE_INSTALL).catch(showError);
  };

  // 開けなかったときは、main から理由の文が返る
  const openUserData = async (dir: string): Promise<void> => {
    const message = await window.nndd
      .invoke<string>(window.nndd.channels.SYS_OPEN_PATH, dir)
      .catch((e: unknown) => toUserFriendlyErrorMessage(e));
    if (message) showToast(`フォルダを開けませんでした: ${message}`, 5000);
  };

  return (
    <SettingsPage>
      <PageTitle title="情報" />

      <Section title="バージョン">
        <div className="text-sm">NNDD-RE v{info?.version ?? '?'}</div>
        <Hint className="mt-1">
          オリジナル NNDD V4.4.9 (Adobe AIR) を Electron + TypeScript + React に
          移植したバージョンです。
        </Hint>
      </Section>

      <Section title="パス情報">
        <Hint className="mb-2">クリックでクリップボードにコピー</Hint>
        {info ? (
          <>
            <CopyRow label="userData" value={info.userData} />
            <CopyRow label="ライブラリDB" value={info.dbPath} />
            <CopyRow label="Cookie" value={info.cookiePath} />
            <CopyRow label="ログ" value={info.logPath} />
            <CopyRow label="キャッシュ" value={info.cacheDir} />
            <CopyRow label="ライブラリ" value={info.libraryRoot} />
            <Btn className="mt-2" onClick={() => void openUserData(info.userData)}>
              設定フォルダを開く
            </Btn>
          </>
        ) : (
          <Hint>読み込み中…</Hint>
        )}
      </Section>

      <Section title="アップデート">
        <Hint className="mb-1">アップデートチャンネル</Hint>
        <div className="mb-3">
          <RadioGroup
            name="update-channel"
            direction="column"
            value={updateChannel}
            onChange={setUpdateChannel}
            options={[
              { value: 'stable', label: '安定版', hint: '正式リリース版のみを対象にする' },
              {
                value: 'beta',
                label: 'ベータ版',
                hint: '正式リリース前のベータ版も対象にする (不具合が含まれる可能性があります)'
              }
            ]}
          />
        </div>
        <Hint className="mb-1">起動時のアップデート確認</Hint>
        <div className="mb-3">
          <RadioGroup
            name="update-mode"
            direction="column"
            value={updateMode}
            onChange={setUpdateMode}
            options={[
              { value: 'ask', label: '確認する', hint: 'ダウンロード・インストール前にダイアログで尋ねる' },
              { value: 'silent', label: '自動更新', hint: '自動でダウンロードし、次回終了時に自動インストール (通知のみ)' },
              { value: 'off', label: '確認しない', hint: '起動時のチェックを行わない' }
            ]}
          />
        </div>
        <div className="flex gap-2 mb-2">
          <Btn onClick={check}>更新を確認</Btn>
          {status?.event === 'available' && <Btn onClick={download}>ダウンロード</Btn>}
          {status?.event === 'downloaded' && (
            <Btn onClick={install}>
              再起動してインストール
            </Btn>
          )}
        </div>
        <Hint>{describe(status)}</Hint>
      </Section>

      <TelemetrySettings />
    </SettingsPage>
  );
}

function describe(s: UpdateEvent | null): string {
  if (!s) return '更新確認は未実行です。';
  switch (s.event) {
    case 'checking':
      return '更新を確認しています…';
    case 'available':
      return `新バージョン ${s.info.version ?? ''} が利用可能です。`;
    case 'not-available':
      return '最新版を使用しています。';
    case 'progress':
      return `ダウンロード中: ${s.percent.toFixed(1)}%`;
    case 'downloaded':
      return `更新ファイル ${s.info.version ?? ''} のダウンロード完了。再起動してください。`;
    case 'error':
      return `エラー: ${s.message}`;
    default:
      return '';
  }
}

function CopyRow({ label, value }: { label: string; value: string }): JSX.Element {
  const [copied, setCopied] = useState(false);
  const copy = (): void => {
    navigator.clipboard.writeText(value);
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  };
  return (
    <div
      onClick={copy}
      title="クリックでコピー"
      className="flex items-start gap-2 py-1 px-2 rounded hover:bg-nndd-border cursor-pointer group"
    >
      <span className="text-xs text-nndd-subtext w-28 shrink-0">{label}</span>
      <span className="text-xs font-mono break-all flex-1">{value}</span>
      <span className="text-xs text-nndd-accent opacity-0 group-hover:opacity-100 shrink-0">
        {copied ? '✓' : 'コピー'}
      </span>
    </div>
  );
}
