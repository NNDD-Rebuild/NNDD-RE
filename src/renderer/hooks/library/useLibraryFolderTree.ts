import { useEffect, useMemo, useRef, useState } from 'react';
import type { NNDDREVideo } from '@shared/types';
import { buildFolderTree, type FolderNode } from '@renderer/components/library/folderTree';
import { isSameOrSubFolder } from '@renderer/components/library/libraryUtils';

/**
 * ライブラリ左ペインのフォルダツリー。
 * 動画のあるフォルダ + 実在するフォルダ (fsFolders) からツリーを組み、展開状態と動画数を管理する。
 * includeSubfolders なら、動画数にその中のフォルダの分も含める
 */
export function useLibraryFolderTree(videos: NNDDREVideo[], fsFolders: string[], includeSubfolders: boolean) {
  const [expandedFolders, setExpandedFolders] = useState<Set<string>>(new Set());

  const folders = useMemo(() => {
    const set = new Set<string>();
    for (const v of videos) {
      const d = v.uri.replace(/[/\\][^/\\]+$/, '');
      set.add(d);
    }
    for (const d of fsFolders) {
      set.add(d);
    }
    return [...set].sort();
  }, [videos, fsFolders]);

  const folderTree = useMemo(() => buildFolderTree(folders), [folders]);

  // 初回ロード時のみ第一階層 (ツリーのルート) を展開状態にする
  const initialExpandDoneRef = useRef(false);
  useEffect(() => {
    if (initialExpandDoneRef.current || folderTree.length === 0) return;
    initialExpandDoneRef.current = true;
    setExpandedFolders((prev) => {
      const next = new Set(prev);
      for (const n of folderTree) next.add(n.path);
      return next;
    });
  }, [folderTree]);

  const folderVideoCounts = useMemo(() => {
    const map = new Map<string, number>();
    for (const v of videos) {
      const d = v.uri.replace(/[/\\][^/\\]+$/, '');
      map.set(d, (map.get(d) ?? 0) + 1);
    }
    if (!includeSubfolders) return map;
    const addUp = (node: FolderNode): number => {
      const total = (map.get(node.path) ?? 0) + node.children.reduce((sum, c) => sum + addUp(c), 0);
      map.set(node.path, total);
      return total;
    };
    folderTree.forEach(addUp);
    return map;
  }, [videos, folderTree, includeSubfolders]);

  const toggleFolderExpand = (path: string): void => {
    setExpandedFolders((prev) => {
      const next = new Set(prev);
      if (next.has(path)) next.delete(path); else next.add(path);
      return next;
    });
  };

  /** フォルダの名前や場所が変わったとき、その中で開いていたフォルダを開いたままにする */
  const remapExpandedFolders = (oldPath: string, newPath: string): void => {
    setExpandedFolders(
      (prev) => new Set([...prev].map((p) => (isSameOrSubFolder(p, oldPath) ? newPath + p.slice(oldPath.length) : p)))
    );
  };

  return { folderTree, folderVideoCounts, expandedFolders, toggleFolderExpand, remapExpandedFolders };
}
