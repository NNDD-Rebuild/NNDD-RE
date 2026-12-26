import { useEffect } from 'react';
import { useConfig } from '@renderer/hooks/useConfig';
import { CheckRow, Section } from '../common';

interface DeveloperSectionProps {
  onDeveloperModeChange?: (enabled: boolean) => void;
}

/** 設定 > 全般 > 開発者オプション */
export function DeveloperSection({ onDeveloperModeChange }: DeveloperSectionProps): JSX.Element {
  const [developerEnabled, setDeveloperEnabled, loading] = useConfig<boolean>('developer.enabled', false);

  // 「デバッグ」項目の表示は、ここの値に合わせる (保存に失敗して値が戻ったときも含む)
  useEffect(() => {
    if (!loading) onDeveloperModeChange?.(developerEnabled);
  }, [developerEnabled, loading, onDeveloperModeChange]);

  return (
    <Section title="開発者オプション">
      <CheckRow
        checked={developerEnabled}
        onChange={(v) => void setDeveloperEnabled(v)}
        label={<span className="font-bold">開発者モードを有効にする</span>}
        hint="有効にすると、設定画面に「デバッグ」項目が表示され、API生データの保存先選択やダンプ対象の設定ができるようになります。"
      />
    </Section>
  );
}
