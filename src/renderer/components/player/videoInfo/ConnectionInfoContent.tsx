import { useEffect, useState } from 'react';
import { IpcChannel, type AccountsState, type NicoAccount, type WatchPageInfo } from '@shared/types';

/** 再生中の動画をどこから読んでいるか */
export interface PlaybackSource {
  kind: 'streaming' | 'embed' | 'local' | 'lan' | null;
  /** 映像の URL。署名やトークンを含むので、そのまま画面に出さないこと */
  src: string;
  isHls: boolean;
  /** ローカル再生のときの動画ファイル */
  localPath?: string;
  commentXmlPath?: string;
  qualityLabel?: string;
  /** ストリーミングのときの、ビットレートと長さから計算した容量の目安 (バイト) */
  estimatedBytes?: number;
}

const KIND_LABELS: Record<NonNullable<PlaybackSource['kind']>, string> = {
  streaming: 'ストリーミング',
  embed: 'ニコニコ公式プレイヤー (埋め込み)',
  local: 'ローカル',
  lan: 'LANライブラリ'
};

/** 映像の実寸と、画面に出ている大きさ */
interface VideoSize {
  original: string;
  displayed: string;
}

/** URL からホスト名だけを取り出す (クエリの署名などを画面に出さないため) */
function hostOf(url: string | undefined): string {
  if (!url) return '-';
  try {
    return new URL(url).hostname || '-';
  } catch {
    return '-';
  }
}

function videoServerOf(source: PlaybackSource): string {
  if (source.kind === 'local') return source.localPath ?? '-';
  if (source.kind === 'embed') return 'www.nicovideo.jp';
  const host = hostOf(source.src);
  if (source.kind === 'streaming' && (host === '127.0.0.1' || host === 'localhost' || source.src.startsWith('nndd-re-local:'))) {
    return source.isHls ? 'アプリ内のプロキシを経由' : 'アプリ内のキャッシュ';
  }
  return host;
}

function videoTypeOf(source: PlaybackSource): string {
  if (source.kind === 'local') return source.localPath?.match(/\.([^.\\/]+)$/)?.[1].toUpperCase() ?? '-';
  if (!source.src) return '-';
  return source.isHls ? 'HLS' : 'MP4';
}

const toMB = (bytes: number): string => `${(bytes / 1024 / 1024).toFixed(1)} MB`;

function measureVideo(video: HTMLVideoElement | null | undefined): VideoSize | null {
  if (!video || video.videoWidth === 0) return null;
  const { videoWidth: w, videoHeight: h } = video;
  // 映像は縦横比を保って要素の中に収まる
  const scale = Math.min(video.clientWidth / w, video.clientHeight / h);
  return {
    original: `${w} × ${h}`,
    displayed: `${Math.round(w * scale)} × ${Math.round(h * scale)} (${Math.round(scale * 100)}%)`
  };
}

/** 接続情報タブ: 動画の読み込み元・大きさ・ログイン中のアカウント */
export function ConnectionInfoContent({
  source,
  watch,
  video
}: {
  source: PlaybackSource;
  watch: WatchPageInfo | null;
  video?: HTMLVideoElement | null;
}): JSX.Element {
  const [account, setAccount] = useState<NicoAccount | null>(null);
  const [fileSize, setFileSize] = useState<number | null>(null);
  const [size, setSize] = useState<VideoSize | null>(null);

  useEffect(() => {
    window.nndd
      .invoke<AccountsState>(IpcChannel.ACCOUNT_LIST)
      .then(({ accounts, activeId }) => setAccount(accounts.find((a) => a.id === activeId) ?? null))
      .catch(() => {});
  }, []);

  const filePath = source.kind === 'local' ? source.localPath : undefined;
  useEffect(() => {
    setFileSize(null);
    if (!filePath) return;
    let cancelled = false;
    window.nndd
      .invoke<number | null>(IpcChannel.VIDEO_FILE_SIZE, filePath)
      .then((n) => { if (!cancelled) setFileSize(n); })
      .catch(() => {});
    return () => { cancelled = true; };
  }, [filePath]);

  // ウィンドウの大きさや画質が変わると表示中のサイズも変わるので、タブを開いている間だけ測り続ける
  useEffect(() => {
    const update = (): void => {
      const next = measureVideo(video);
      setSize((prev) => (prev?.original === next?.original && prev?.displayed === next?.displayed ? prev : next));
    };
    update();
    const id = window.setInterval(update, 500);
    return () => window.clearInterval(id);
  }, [video]);

  const rows: [label: string, value: string][] = [
    ['動画種別', videoTypeOf(source)],
    ['接続種別', source.kind ? KIND_LABELS[source.kind] : '-'],
    [source.kind === 'local' ? '動画ファイル' : '動画サーバー', videoServerOf(source)],
    source.kind === 'local'
      ? ['コメントファイル', source.commentXmlPath ?? '-']
      : ['コメントサーバー', source.kind === 'streaming' ? hostOf(watch?.commentServerUrl) : '-'],
    ['画質', source.qualityLabel ?? '-'],
    ['ニックネーム', account?.nickname ?? '未ログイン'],
    ['プレミアム会員', account ? (account.isPremium ? 'はい' : 'いいえ') : '-'],
    ['元のサイズ', size?.original ?? '-'],
    ['現在のサイズ', size?.displayed ?? '-'],
    ['動画の容量', fileSize !== null ? toMB(fileSize) : source.estimatedBytes ? `約 ${toMB(source.estimatedBytes)}` : '-']
  ];

  return (
    <dl className="h-full overflow-auto p-3 text-xs text-nndd-text grid grid-cols-[max-content_minmax(0,1fr)] content-start gap-x-3 gap-y-1.5">
      {rows.map(([label, value]) => (
        <div key={label} className="contents">
          <dt className="text-nndd-subtext">{label}</dt>
          <dd className="break-all select-text">{value}</dd>
        </div>
      ))}
    </dl>
  );
}
