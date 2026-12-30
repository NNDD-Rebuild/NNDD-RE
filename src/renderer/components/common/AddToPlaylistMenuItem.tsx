import { useState } from 'react';
import type { Playlist } from '@shared/types';
import { IpcChannel } from '@shared/types';
import { compareText } from '../../util/compareText';
import { lengthToSec } from '../../util/videoLength';
import { SubMenuPanel } from './SubMenuPanel';
import type { VideoCardData } from './VideoCard';
import { isPlainKey } from '@renderer/util/keyboard';
import { showFailure } from '@renderer/util/openPlayer';

type PlaylistVideo = Pick<VideoCardData, 'videoId' | 'title' | 'thumbnailUrl'> & { length?: VideoCardData['length'] };

interface Props {
  /** 追加する動画。複数渡すと、まとめて追加・解除する */
  data: PlaylistVideo | PlaylistVideo[];
}

/**
 * VideoCard の右クリックメニューに常時挿入される「プレイリストに追加」項目。
 * クリックでサブポップオーバーを開き、複数プレイリストへのトグル追加・新規作成ができる。
 * 動画が複数のときは、全部入っているプレイリストだけにチェックが付く。
 */
export function AddToPlaylistMenuItem({ data }: Props): JSX.Element {
  const videos = Array.isArray(data) ? [...new Map(data.map((v) => [v.videoId, v])).values()] : [data];
  const [open, setOpen] = useState(false);
  const [loading, setLoading] = useState(false);
  const [playlists, setPlaylists] = useState<Playlist[]>([]);
  /** プレイリスト → 入っている動画 (このメニューの動画だけ) */
  const [contained, setContained] = useState<Map<number, Set<string>>>(new Map());
  const [newName, setNewName] = useState('');

  const loadState = async (): Promise<void> => {
    setLoading(true);
    try {
      const [list, ...ids] = await Promise.all([
        window.nndd.invoke<Playlist[]>(IpcChannel.PLAYLIST_LIST),
        ...videos.map((v) => window.nndd.invoke<number[]>(IpcChannel.PLAYLIST_LIST_CONTAINING, v.videoId))
      ]);
      setPlaylists(list);
      const map = new Map(list.map((p) => [p.id, new Set<string>()]));
      videos.forEach((v, i) => ids[i].forEach((id) => map.get(id)?.add(v.videoId)));
      setContained(map);
    } finally {
      setLoading(false);
    }
  };

  const handleToggleOpen = (): void => {
    if (!open) loadState().catch((e: unknown) => showFailure('プレイリストの一覧を読み込めませんでした', e));
    setOpen(!open);
  };

  const hasAll = (playlistId: number): boolean => contained.get(playlistId)?.size === videos.length;

  /** 全部入っていれば外し、そうでなければ入っていない動画を追加する */
  const toggleVideos = async (playlistId: number): Promise<void> => {
    const removing = hasAll(playlistId);
    const next = new Set(contained.get(playlistId));
    try {
      for (const v of videos) {
        if (removing) {
          await window.nndd.invoke(IpcChannel.PLAYLIST_REMOVE_VIDEO, { playlistId, videoId: v.videoId });
          next.delete(v.videoId);
        } else if (!next.has(v.videoId)) {
          await window.nndd.invoke(IpcChannel.PLAYLIST_ADD_VIDEO, {
            playlistId,
            videoId: v.videoId,
            title: v.title,
            thumbnailUrl: v.thumbnailUrl,
            lengthSec: v.length === undefined ? 0 : lengthToSec(v.length)
          });
          next.add(v.videoId);
        }
      }
    } finally {
      setContained((prev) => new Map(prev).set(playlistId, next));
    }
  };

  const createAndAdd = async (): Promise<void> => {
    const name = newName.trim();
    if (!name) return;
    const created = await window.nndd.invoke<Playlist>(IpcChannel.PLAYLIST_CREATE, name);
    setPlaylists((prev) => [...prev, created].sort((a, b) => compareText(a.name, b.name)));
    setNewName('');
    await toggleVideos(created.id);
  };
  const handleCreate = (): void => {
    createAndAdd().catch((e: unknown) => showFailure('新しいプレイリストに追加できませんでした', e));
  };

  return (
    <div className="relative">
      <button
        onClick={handleToggleOpen}
        className="w-full px-3 py-1.5 text-left hover:bg-nndd-border whitespace-nowrap flex items-center justify-between gap-2"
      >
        <span>📑 プレイリストに追加{videos.length > 1 ? ` (${videos.length}件)` : ''}</span>
        <span>▸</span>
      </button>
      {open && (
        <SubMenuPanel className="min-w-[180px]">
          {loading && <div className="px-3 py-1.5 text-nndd-subtext">読み込み中...</div>}
          {!loading && playlists.length === 0 && (
            <div className="px-3 py-1.5 text-nndd-subtext">プレイリストがありません</div>
          )}
          {!loading &&
            playlists.map((p) => (
              <label
                key={p.id}
                className="flex items-center gap-2 px-3 py-1.5 hover:bg-nndd-border cursor-pointer"
              >
                <input
                  type="checkbox"
                  checked={hasAll(p.id)}
                  onChange={() => {
                    toggleVideos(p.id).catch((e: unknown) => showFailure('プレイリストを変更できませんでした', e));
                  }}
                />
                <span className="truncate">{p.name}</span>
              </label>
            ))}
          <div className="border-t border-nndd-border mt-1 pt-1 px-2 flex gap-1">
            <input
              type="text"
              value={newName}
              onChange={(e) => setNewName(e.target.value)}
              onKeyDown={(e) => {
                if (isPlainKey(e, 'Enter')) handleCreate();
              }}
              placeholder="新規作成"
              className="flex-1 min-w-0 bg-nndd-bg border border-nndd-border rounded px-1.5 py-0.5"
            />
            <button
              onClick={handleCreate}
              className="px-1.5 bg-nndd-accent text-white rounded"
            >
              ＋
            </button>
          </div>
        </SubMenuPanel>
      )}
    </div>
  );
}
