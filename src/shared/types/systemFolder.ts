/** ライブラリの DB の場所 (SYSTEM_FOLDER_STATUS) */
export interface SystemFolderStatus {
  /** 動画の保存先の system フォルダに置く設定か */
  enabled: boolean;
  /** 今使っている DB のフォルダ */
  currentDir: string;
  /** 次の起動で移す先。移さないなら null */
  pendingDir: string | null;
}
