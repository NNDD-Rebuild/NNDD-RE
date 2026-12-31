import { useEffect, useState } from 'react';
import type { SystemFolderStatus } from '@shared/types';
import { useConfig } from '@renderer/hooks/useConfig';
import { useAppStore } from '@renderer/store/useAppStore';
import { toUserFriendlyErrorMessage } from '@shared/utils/errorMessage';
import { Btn, CheckRow, Hint, Section, StatusText, TextInput } from '../common';

/** 設定 > 全般 > 動画の保存先 */
export function LibraryRootSection(): JSX.Element {
  const [libraryRoot, setLibraryRoot] = useConfig('libraryRoot');
  const [status, setStatus] = useState<SystemFolderStatus | null>(null);
  const [busy, setBusy] = useState(false);

  const loadStatus = async (): Promise<void> => {
    setStatus(await window.nndd.invoke<SystemFolderStatus>(window.nndd.channels.SYSTEM_FOLDER_STATUS));
  };

  useEffect(() => {
    void loadStatus().catch(() => undefined);
  }, []);

  const changeDir = async (dir: string): Promise<void> => {
    setBusy(true);
    try {
      if (!(await window.nndd.invoke<boolean>(window.nndd.channels.SYSTEM_FOLDER_PREPARE, dir))) return;
      await setLibraryRoot(dir);
      await loadStatus();
    } catch (e) {
      useAppStore.getState().showToast(toUserFriendlyErrorMessage(e));
    } finally {
      setBusy(false);
    }
  };

  const chooseDir = async (): Promise<void> => {
    const dir = await window.nndd.invoke<string | null>(
      window.nndd.channels.SYS_CHOOSE_DIRECTORY,
      libraryRoot
    );
    if (dir) await changeDir(dir);
  };

  const openLibrary = async (): Promise<void> => {
    if (libraryRoot) {
      await window.nndd.invoke(
        window.nndd.channels.SYS_OPEN_PATH,
        libraryRoot
      );
    }
  };

  const toggleSystemFolder = async (enabled: boolean): Promise<void> => {
    setBusy(true);
    try {
      await window.nndd.invoke<boolean>(window.nndd.channels.SYSTEM_FOLDER_SET, enabled);
      await loadStatus();
    } catch (e) {
      useAppStore.getState().showToast(toUserFriendlyErrorMessage(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Section title="動画の保存先">
      <div className="flex items-center gap-2">
        <TextInput
          value={libraryRoot}
          readOnly
          className="flex-1"
          placeholder="(デフォルト: Documents/NNDD-RE/library/Downloads)"
        />
        <Btn onClick={chooseDir} disabled={busy}>
          参照...
        </Btn>
        <Btn onClick={openLibrary} disabled={!libraryRoot}>
          開く
        </Btn>
        <Btn onClick={() => void changeDir('')} disabled={!libraryRoot || busy}>
          デフォルトに戻す
        </Btn>
      </div>
      <div className="mt-3">
        <CheckRow
          checked={status?.enabled ?? false}
          disabled={!status || busy}
          onChange={(v) => void toggleSystemFolder(v)}
          label="データベースも動画の保存先に置く"
          hint="再生回数・タグ・マイリスト・履歴などを、動画の保存先の「system」フォルダに置きます。保存先を変えると、データベースも一緒に移ります。元のデータベースは消しません。"
        />
        {status?.pendingDir && (
          <div className="pl-6 space-y-1">
            <StatusText kind="warn">アプリを再起動すると、データベースの場所が変わります。</StatusText>
            <Hint className="break-all">今の場所: {status.currentDir}</Hint>
            <Hint className="break-all">再起動後: {status.pendingDir}</Hint>
            <Btn onClick={() => void window.nndd.invoke(window.nndd.channels.SYS_RELAUNCH)}>今すぐ再起動</Btn>
          </div>
        )}
      </div>
    </Section>
  );
}
