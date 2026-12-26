import { toUserFriendlyErrorMessage } from '@shared/utils/errorMessage';
import { useAppStore } from '@renderer/store/useAppStore';
import { useConfig } from '@renderer/hooks/useConfig';
import { Btn, CheckRow, Section } from '../common';

/** 設定 > 全般 > システムトレイ */
export function TraySection(): JSX.Element {
  const [trayEnabled, setTrayEnabled] = useConfig<boolean>('tray.enabled', true);
  const [minimizeToTray, setMinimizeToTray] = useConfig<boolean>(
    'tray.minimizeToTray',
    true
  );

  return (
    <Section title="システムトレイ">
      <CheckRow checked={trayEnabled} onChange={setTrayEnabled} label="トレイアイコンを表示" />
      <CheckRow
        checked={minimizeToTray}
        onChange={setMinimizeToTray}
        label="ウィンドウを閉じたらトレイに最小化"
        hint="DLが続行できます。トレイアイコンを表示しているときだけ有効です"
      />
    </Section>
  );
}

/** 設定 > 全般 > ウィンドウの大きさ・位置をリセット */
export function WindowResetSection(): JSX.Element {
  const showToast = useAppStore((s) => s.showToast);
  const reset = (): void => {
    window.nndd.invoke(window.nndd.channels.WIN_RESET_BOUNDS).catch((e: unknown) => {
      showToast(`ウィンドウをリセットできませんでした: ${toUserFriendlyErrorMessage(e)}`, 5000);
    });
  };

  return (
    <Section title="ウィンドウの大きさ・位置をリセットする">
      <Btn onClick={reset}>リセット</Btn>
    </Section>
  );
}
