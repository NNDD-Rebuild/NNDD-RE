/** ニコニコのサーバー (nicovideo.jp とそのサブドメイン) への https の URL か。ログイン Cookie を付けて代理送信する宛先の制限に使う */
export function isNicoHttpsUrl(url: string | URL): boolean {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return false;
  }
  return u.protocol === 'https:' && (u.hostname === 'nicovideo.jp' || u.hostname.endsWith('.nicovideo.jp'));
}
