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
  version: 'v0.1.4',
  assets: {
    'nndd-re-tailscale-windows-amd64.exe': '2d107571ffda06b56be116a3e4a0e24b014573d5cf6581556439fe012a3b5f74',
    'nndd-re-tailscale-darwin-amd64': '26785328630988d3af484437571ca6ed72ebd8679db087c8ace3bdc9e87e26a3',
    'nndd-re-tailscale-darwin-arm64': 'ba879bb6bb457ef03c9d8f891f0c70171df8f8b6b446ac81446ad14f1519951f',
    'nndd-re-tailscale-linux-amd64': '97240d07fc116722f0e3a9ec429329cdc5a53b52186bddbef69587d23dab9964'
  }
};

/** 本体が解釈できる制御プロトコルのバージョン (サイドカーの hello.protocol と一致が必要) */
export const SIDECAR_PROTOCOL = 1;
