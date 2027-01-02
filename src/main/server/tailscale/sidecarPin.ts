/**
 * 同梱せず取得する Tailscale サイドカー (NNDD-Rebuild/nndd-re-tailscale) のピン留め。
 *
 * 取得するバージョンとバイナリの SHA256 を本体に埋め込む。リリースの SHA256SUMS を同じ場所から取ると、
 * リポジトリやリリースが侵害されたときに改ざんを検知できないため。
 * 新しいリリースを使うときは `node scripts/update-sidecar-pin.mjs <タグ>` で更新し、レビューしてコミットする。
 *
 * version が空のときはサイドカーを取得できない (検証できないものは実行しない)。
 */
export const SIDECAR_REPO = 'NNDD-Rebuild/nndd-re-tailscale';

export interface SidecarPin {
  /** リリースタグ (例 `v0.1.0`)。空なら未設定 */
  version: string;
  /** 資産名 → SHA256 (16進小文字) */
  assets: Record<string, string>;
}

export const SIDECAR_PIN: SidecarPin = {
  version: 'v0.1.5',
  assets: {
    'nndd-re-tailscale-windows-amd64.exe': 'c4a3cc804ac662582c6fc5e68b30e27060e65e4917bb4eb1d76c54b1b483fb99',
    'nndd-re-tailscale-darwin-amd64': 'fbd079d9e0f288e730283a78d6583ef8a5d5cb1e7749f21b11f3e2b85eeae3b1',
    'nndd-re-tailscale-darwin-arm64': 'af54c612aafd62dd0d5208f1d7ba8c55e099f9b53a275341e2ab90aa6302ca2b',
    'nndd-re-tailscale-linux-amd64': '59c1d9f181d2a7afc0b84f5a0490191c6bb514c4f2d2b193004c0cfb8c7859c8'
  }
};

/** 本体が解釈できる制御プロトコルのバージョン (サイドカーの hello.protocol と一致が必要) */
export const SIDECAR_PROTOCOL = 1;
