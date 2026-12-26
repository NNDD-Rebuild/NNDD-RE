import { useCallback, useEffect, useRef, useState } from 'react';
import {
  DEFAULT_CONFIG,
  type ConfigKey,
  type ConfigValueAt,
  type NnddConfig
} from '@shared/config/nnddConfig';
import { IpcChannel } from '@shared/types';
import { useAppStore } from '@renderer/store/useAppStore';

const changeListeners = new Set<(changedKey: string) => void>();
let subscribed = false;

/** 設定の変更通知を受け取る。フックの数だけ IPC を購読しないよう、ウィンドウで1つの購読を共有する */
function onConfigChanged(listener: (changedKey: string) => void): () => void {
  if (!subscribed) {
    subscribed = true;
    window.nndd.on(IpcChannel.CONFIG_CHANGED, (changedKey: string) => {
      for (const l of [...changeListeners]) l(changedKey);
    });
  }
  changeListeners.add(listener);
  return () => {
    changeListeners.delete(listener);
  };
}

/** 同じキーか、片方がもう片方を含むキー ('player' と 'player.volume') か */
function isRelatedKey(a: string, b: string): boolean {
  return a === b || a.startsWith(`${b}.`) || b.startsWith(`${a}.`);
}

/** 設定の既定値 (読み込みが終わるまで使う) */
function defaultValueOf(key: string): unknown {
  return key.split('.').reduce<unknown>((node, seg) => (node as Record<string, unknown> | undefined)?.[seg], DEFAULT_CONFIG);
}

/**
 * 設定値の読み書きフック。
 * 元: src/org/mineap/util/config/ConfigManager.as の薄いラッパ。
 *
 * key は dot-notation ("player.volume" 等) も指定可能。
 * 型と既定値は NnddConfig / DEFAULT_CONFIG から決まる。
 * 他の画面・ウィンドウで設定が変わると、読み直して反映する (ブラウザ版は設定をブラウザごとに持つため、通知は無い)。
 *
 * @param options.initialOnly 開いたときの値だけを使い、あとからの変更を反映しない。
 *   設定を「開いたときの初期値」として使い、ウィンドウごとに切り替えられるものに指定する
 */
export function useConfig<P extends ConfigKey>(
  key: P,
  { initialOnly = false }: { initialOnly?: boolean } = {}
): [ConfigValueAt<NnddConfig, P>, (next: ConfigValueAt<NnddConfig, P>) => Promise<void>, boolean] {
  type T = ConfigValueAt<NnddConfig, P>;
  const [value, setValue] = useState<T>(() => defaultValueOf(key) as T);
  const [loading, setLoading] = useState(true);

  /** この画面で値を変えるたびに増える番号。読み込みの間に値が変わっていたら、読んだ値を使わない */
  const saveSeqRef = useRef(0);
  /** 保存中の件数 */
  const savingRef = useRef(0);

  useEffect(() => {
    let cancelled = false;
    let loadSeq = 0;
    const load = (): void => {
      const seq = ++loadSeq;
      const saveSeq = saveSeqRef.current;
      window.nndd
        .invoke<T>(window.nndd.channels.CONFIG_GET, key)
        .then((v) => {
          if (cancelled || seq !== loadSeq) return;
          if (v !== undefined && v !== null && saveSeq === saveSeqRef.current) setValue(v);
          setLoading(false);
        })
        .catch(() => {
          if (!cancelled) setLoading(false);
        });
    };
    load();
    const off = initialOnly
      ? undefined
      : onConfigChanged((changedKey) => {
          // 自分の保存による通知では読み直さない (入力の途中で古い値に戻さないため)
          if (savingRef.current === 0 && isRelatedKey(changedKey, key)) load();
        });
    return () => {
      cancelled = true;
      off?.();
    };
  }, [key, initialOnly]);

  // 呼び出し側はほぼ await しないため、保存失敗はここで通知して reject させない。
  const update = useCallback(
    async (next: T): Promise<void> => {
      const seq = ++saveSeqRef.current;
      setValue(next);
      savingRef.current++;
      try {
        await window.nndd.invoke(window.nndd.channels.CONFIG_SET, key, next);
      } catch (e) {
        console.error(`[useConfig] 設定の保存に失敗しました: ${key}`, e);
        useAppStore.getState().showToast('設定の保存に失敗しました');
        if (seq !== saveSeqRef.current) return;
        // 画面の値を実際に保存されている値に戻す (より新しい保存が始まっていれば触らない)
        const stored = await window.nndd
          .invoke<T>(window.nndd.channels.CONFIG_GET, key)
          .catch(() => undefined);
        if (seq === saveSeqRef.current && stored !== undefined && stored !== null) setValue(stored);
      } finally {
        savingRef.current--;
      }
    },
    [key]
  );

  return [value, update, loading];
}
