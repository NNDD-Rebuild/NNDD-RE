import fs from 'node:fs';
import path from 'node:path';
import { CookieJar, type SerializedCookieJar } from 'tough-cookie';
import { NicoApi, NicoAuthCookieName } from '@shared/constants';
import { createLogger } from '../../util/Logger';
import { writeFileAtomicSync } from '../../util/atomicFile';

const log = createLogger('CookieStore');

/** Jar と保存先ファイルの組。アカウントを切り替えると別の組に替わる */
export interface CookieSession {
  jar: CookieJar;
  filePath: string;
  /** ログアウトなどで破棄した。遅れて届いた応答の Cookie を保存しない */
  discarded?: boolean;
  /** 最後に保存した内容 (saveKey() の値) と保存先。変化が無ければ書き直さない */
  saved?: { filePath: string; key: string };
}

/** 送信のたびに変わる lastAccessed を除いて、保存する内容を比べるための文字列 */
function saveKey(serialized: SerializedCookieJar): string {
  return JSON.stringify(serialized, (k, v: unknown) => (k === 'lastAccessed' ? undefined : v));
}

/**
 * tough-cookie の CookieJar をファイルにシリアライズして永続化する。
 *
 * 元のNNDD/AIRでは EncryptedLocalStore に保存していたが、
 * Electron では `app.getPath('userData')` 配下に JSON で保存する。
 * (将来 safeStorage で暗号化する余地を残す)
 */
export class CookieStore {
  private constructor(private state: CookieSession) {}

  /** 使用中のアカウントの Cookie を保存しているファイル */
  get filePath(): string {
    return this.state.filePath;
  }

  static async load(filePath: string): Promise<CookieStore> {
    return new CookieStore({ jar: await CookieStore.readJar(filePath), filePath });
  }

  private static async readJar(filePath: string): Promise<CookieJar> {
    if (fs.existsSync(filePath)) {
      try {
        const raw = fs.readFileSync(filePath, 'utf-8');
        const jar = await CookieJar.deserialize(JSON.parse(raw));
        log.verbose('Cookie jar loaded:', filePath);
        return jar;
      } catch (e) {
        log.warn('Failed to load cookie jar, creating new one:', e);
      }
    }
    return new CookieJar();
  }

  /**
   * 参照先ファイルを差し替えて Jar を読み直す (アカウント切替用)。
   * NicoHttp などが保持している CookieStore 参照をそのまま使い続けられる。
   */
  async switchFile(filePath: string): Promise<void> {
    this.state = { jar: await CookieStore.readJar(filePath), filePath };
  }

  /** 保存先を移して即保存する (旧ファイルは削除) */
  async relocate(filePath: string): Promise<void> {
    const old = this.state.filePath;
    this.state.filePath = filePath;
    await this.save();
    if (old !== filePath && fs.existsSync(old)) fs.unlinkSync(old);
  }

  /** 今の Jar と保存先の組。通信の開始時に控えておき、応答の Cookie を receive() で同じ組へ戻す */
  current(): CookieSession {
    return this.state;
  }

  /**
   * 控えておいた組 (current() の値) のアカウントの、今の Jar を返す。
   * 切り替えて戻ってきたときや、同じアカウントでログインし直したときは、読み直した方を使う
   */
  resolve(session?: CookieSession): CookieSession {
    return !session || session.filePath === this.state.filePath ? this.state : session;
  }

  /** Jar をJSON化して保存 */
  async save(): Promise<void> {
    await CookieStore.write(this.state);
  }

  private static async write(session: CookieSession): Promise<void> {
    const serialized = await session.jar.serialize();
    if (session.discarded) return;
    // 直列化を待つ間に relocate() で移ることがあるので、保存先はここで読む
    const { filePath } = session;
    const key = saveKey(serialized);
    const { saved } = session;
    if (saved && saved.filePath === filePath && saved.key === key && fs.existsSync(filePath)) return;
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    writeFileAtomicSync(filePath, JSON.stringify(serialized, null, 2));
    session.saved = { filePath, key };
  }

  /**
   * 応答の Set-Cookie を、送信時の組 (current() の値) に取り込んで保存する。
   * 待っている間にアカウントが切り替わっていても、切り替え先の Cookie には混ぜない
   */
  async receive(setCookies: string[], url: string, session: CookieSession): Promise<void> {
    if (session.discarded) return;
    // 別のアカウントへ替わってから戻ってきた場合は、読み直した今の Jar に入れる (古い Jar で上書きしない)
    const target = this.resolve(session);
    // 替わった後にファイルが消えていたら、アカウントの削除などで破棄されたもの
    if (target !== this.state && !fs.existsSync(target.filePath)) return;
    await CookieStore.applySetCookies(target.jar, setCookies, url);
    await CookieStore.write(target);
  }

  /** 指定URLに送信するCookieヘッダー文字列を組み立てる */
  async cookieHeader(url: string, session: CookieSession = this.state): Promise<string> {
    return session.jar.getCookieString(url);
  }

  /** Set-Cookie ヘッダーを取り込む */
  async setCookies(setCookies: string[] | string, url: string): Promise<void> {
    await CookieStore.applySetCookies(this.state.jar, Array.isArray(setCookies) ? setCookies : [setCookies], url);
  }

  private static async applySetCookies(jar: CookieJar, list: string[], url: string): Promise<void> {
    for (const c of list) {
      try {
        await jar.setCookie(c, url);
      } catch (e) {
        log.warn('Failed to set cookie:', c, e);
      }
    }
  }

  /** プレーンな name=value 形式で1件だけセット */
  async setCookieRaw(name: string, value: string, domain: string): Promise<void> {
    const cookieStr = `${name}=${value}; Domain=${domain}; Path=/; HttpOnly; Secure`;
    const url = `https://${domain.replace(/^\./, '')}/`;
    await this.state.jar.setCookie(cookieStr, url, { ignoreError: true });
  }

  /** 認証に必要な user_session が存在するか */
  async hasLoginCookie(): Promise<boolean> {
    const cookies = await this.state.jar.getCookies(NicoApi.TOP);
    return cookies.some((c) => c.key === NicoAuthCookieName.USER_SESSION);
  }

  /** すべての Cookie をクリア */
  async clear(): Promise<void> {
    const { filePath } = this.state;
    this.state.discarded = true;
    this.state = { jar: new CookieJar(), filePath };
    if (fs.existsSync(filePath)) {
      fs.unlinkSync(filePath);
    }
  }

  /** tough-cookie の Jar を Netscape 形式 (yt-dlp が読める) に変換して返す */
  async exportNetscape(): Promise<string> {
    const serialized = await this.state.jar.serialize();
    const cookies = (serialized.cookies ?? []) as Array<Record<string, unknown>>;
    const lines = ['# Netscape HTTP Cookie File', '# Generated by NNDD-RE', ''];
    for (const c of cookies) {
      const domain = String(c['domain'] ?? '');
      if (!domain) continue;
      const includeSubdomains = domain.startsWith('.') ? 'TRUE' : 'FALSE';
      const cookiePath = String(c['path'] ?? '/');
      const secure = c['secure'] ? 'TRUE' : 'FALSE';
      const expiresRaw = c['expires'];
      let expires = 0;
      if (expiresRaw && expiresRaw !== 'Infinity') {
        const t = new Date(String(expiresRaw)).getTime();
        if (!isNaN(t)) expires = Math.floor(t / 1000);
      }
      const name = String(c['key'] ?? '');
      const value = String(c['value'] ?? '');
      lines.push(`${domain}\t${includeSubdomains}\t${cookiePath}\t${secure}\t${expires}\t${name}\t${value}`);
    }
    return lines.join('\n');
  }

  /** 内部の jar (高度な操作用) */
  get rawJar(): CookieJar {
    return this.state.jar;
  }
}
