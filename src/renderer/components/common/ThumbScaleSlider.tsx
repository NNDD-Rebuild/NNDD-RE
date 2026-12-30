import { IpcChannel } from '@shared/types';
import { THUMB_SCALE } from '@shared/config/nnddConfig';
import { useAppStore } from '../../store/useAppStore';
import { showFailure } from '../../util/openPlayer';

/** 倍率と、スライダーの値 (%) の変換。小数の刻みだと、つまみの位置が丸め誤差でずれることがあるため整数で扱う */
const toPercent = (scale: number): number => Math.round(scale * 100);
const toScale = (percent: string): number => Number(percent) / 100;

const SAVE_DELAY_MS = 300;
let saveTimer: number | undefined;

/**
 * 動かし終わってから1回だけ保存する。
 * 動かしている途中に保存すると、保存した値が設定の変更通知で返ってきて、その後に動かした分が戻ってしまう
 */
function saveLater(scale: number): void {
  window.clearTimeout(saveTimer);
  saveTimer = window.setTimeout(() => {
    window.nndd
      .invoke(IpcChannel.CONFIG_SET, 'ui.thumbScale', scale)
      .catch((e: unknown) => showFailure('表示サイズを保存できませんでした', e));
  }, SAVE_DELAY_MS);
}

/** 一覧のサムネイルと行の大きさを変えるスライダー。値は全画面で共有する */
export function ThumbScaleSlider(): JSX.Element {
  const scale = useAppStore((s) => s.thumbScale);
  const setScale = useAppStore((s) => s.setThumbScale);

  const change = (value: number): void => {
    setScale(value);
    saveLater(value);
  };

  return (
    <input
      type="range"
      min={toPercent(THUMB_SCALE.min)}
      max={toPercent(THUMB_SCALE.max)}
      step={toPercent(THUMB_SCALE.step)}
      value={toPercent(scale)}
      onChange={(e) => change(toScale(e.target.value))}
      onDoubleClick={() => change(1)}
      className="nndd-thumb-scale w-20 shrink-0"
      aria-label="表示サイズ"
      title={`表示サイズ: ${toPercent(scale)}% (ダブルクリックで元に戻す)`}
    />
  );
}
