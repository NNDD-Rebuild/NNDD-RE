import { useRef, useState } from 'react';
import { useConfig } from '@renderer/hooks/useConfig';
import { Btn, CommitInput, RadioGroup, Row, Section } from '../common';

const FONT_SCALES = [
  { value: 0.9, label: '小' },
  { value: 1, label: '標準' },
  { value: 1.15, label: '大' },
  { value: 1.35, label: '特大' }
];

/** パソコンに入っているフォントの名前の一覧 (Local Font Access API)。使えない環境では空 */
async function listFontFamilies(): Promise<string[]> {
  const query = (window as { queryLocalFonts?: () => Promise<{ family: string }[]> }).queryLocalFonts;
  if (!query) return [];
  const fonts = await query.call(window);
  return [...new Set(fonts.map((f) => f.family))].sort((a, b) => a.localeCompare(b, 'ja'));
}

/** 設定 > 表示・検索 > 画面の文字 (元: 本家の「フォント」「文字サイズ」) */
export function FontSection(): JSX.Element {
  const [family, setFamily] = useConfig('ui.fontFamily');
  const [scale, setScale] = useConfig('ui.fontScale');
  const [families, setFamilies] = useState<string[]>([]);
  const loadingRef = useRef(false);

  // 一覧の取得には利用者の操作が要るため、欄をクリックしたときに読み込む
  const loadFamilies = (): void => {
    if (loadingRef.current || families.length > 0) return;
    loadingRef.current = true;
    listFontFamilies()
      .then(setFamilies)
      .catch((e: unknown) => console.warn('フォントの一覧を取得できませんでした', e))
      .finally(() => {
        loadingRef.current = false;
      });
  };

  return (
    <Section title="画面の文字">
      <Row
        label="フォント"
        hint="空にすると標準のフォントになります。カンマで区切ると、前から順に使います。動画に流れるコメントのフォントは「プレイヤー」で設定します"
      >
        <CommitInput
          value={family}
          onCommit={(v) => void setFamily(v.trim())}
          onClick={loadFamilies}
          onKeyUp={loadFamilies}
          list="ui-font-families"
          placeholder="標準"
          aria-label="画面のフォント"
          className="w-64"
        />
        <datalist id="ui-font-families">
          {families.map((f) => (
            <option key={f} value={f} />
          ))}
        </datalist>
        {family && <Btn onClick={() => void setFamily('')}>標準に戻す</Btn>}
      </Row>
      <Row label="文字サイズ" hint="ボタンや余白の大きさも、文字に合わせて変わります">
        <RadioGroup name="ui-font-scale" value={scale} onChange={setScale} options={FONT_SCALES} />
      </Row>
    </Section>
  );
}
