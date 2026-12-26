import { useEffect, useState } from 'react';
import { IpcChannel } from '@shared/types';
import { toUserFriendlyErrorMessage } from '@shared/utils/errorMessage';
import { Btn, CheckRow, Hint, NumberCommitInput, Row, Section, StatusText } from '../common';

interface CacheInfo { sizeBytes: number; fileCount: number; dir: string }

/** 設定 > 全般 > 画像キャッシュ (サムネイル・アイコン) */
export function ImageCacheSection(): JSX.Element {
  const [imgCacheEnabled, setImgCacheEnabled] = useState(true);
  const [imgCacheMaxSizeMb, setImgCacheMaxSizeMb] = useState(1000);
  const [imgCacheInfo, setImgCacheInfo] = useState<CacheInfo | null>(null);
  const [imgCacheBusy, setImgCacheBusy] = useState(false);

  const [error, setError] = useState<string | null>(null);
  const attempt = async (label: string, action: () => Promise<unknown>): Promise<boolean> => {
    setError(null);
    try {
      await action();
      return true;
    } catch (e) {
      setError(`${label}: ${toUserFriendlyErrorMessage(e)}`);
      return false;
    }
  };

  const refreshImgCacheInfo = (): void => {
    window.nndd
      .invoke<CacheInfo>(IpcChannel.IMAGE_CACHE_INFO)
      .then(setImgCacheInfo)
      .catch(() => {});
  };

  useEffect(() => {
    window.nndd
      .invoke<boolean>(window.nndd.channels.CONFIG_GET, 'imageCache.enabled')
      .then((v) => setImgCacheEnabled(v !== false))
      .catch(() => {});
    window.nndd
      .invoke<number>(window.nndd.channels.CONFIG_GET, 'imageCache.maxSizeMb')
      .then((v) => { if (typeof v === 'number') setImgCacheMaxSizeMb(v); })
      .catch(() => {});
    refreshImgCacheInfo();
  }, []);

  return (
    <Section title="画像キャッシュ (サムネイル・アイコン)">
      <CheckRow
        checked={imgCacheEnabled}
        onChange={async (v) => {
          setImgCacheEnabled(v);
          const ok = await attempt('設定を保存できませんでした', () =>
            window.nndd.invoke(IpcChannel.IMAGE_CACHE_ENABLED_SET, v)
          );
          if (!ok) setImgCacheEnabled(!v);
        }}
        label="キャッシュを有効にする"
      />
      <Row label="上限サイズ">
        <NumberCommitInput
          min={0}
          step={100}
          value={imgCacheMaxSizeMb}
          onCommit={async (v) => {
            const previous = imgCacheMaxSizeMb;
            setImgCacheMaxSizeMb(v);
            const ok = await attempt('設定を保存できませんでした', () =>
              window.nndd.invoke(IpcChannel.IMAGE_CACHE_MAX_SIZE_SET, v)
            );
            if (!ok) setImgCacheMaxSizeMb(previous);
          }}
        />
        <Hint>MB (0 = 無制限)</Hint>
      </Row>
      {imgCacheInfo && (
        <Hint className="mb-2">
          {imgCacheInfo.fileCount} ファイル /{' '}
          {(imgCacheInfo.sizeBytes / 1024 / 1024).toFixed(1)} MB
          <span className="ml-2 opacity-60 truncate" title={imgCacheInfo.dir}>
            ({imgCacheInfo.dir})
          </span>
        </Hint>
      )}
      <div className="flex gap-2">
        <Btn onClick={refreshImgCacheInfo}>更新</Btn>
        <Btn
          disabled={imgCacheBusy}
          onClick={async () => {
            if (!confirm('画像キャッシュをすべて削除しますか？')) return;
            setImgCacheBusy(true);
            await attempt('キャッシュを削除できませんでした', () => window.nndd.invoke(IpcChannel.IMAGE_CACHE_CLEAR));
            refreshImgCacheInfo();
            setImgCacheBusy(false);
          }}
        >
          {imgCacheBusy ? '削除中…' : 'キャッシュを削除'}
        </Btn>
      </div>
      {error && <StatusText kind="error">{error}</StatusText>}
      <Hint className="mt-2">
        動画再生時に取得したサムネイルとユーザーアイコンをローカルに保存します。
        次回同じ動画を開く際にオフラインでも表示できます。
      </Hint>
    </Section>
  );
}
