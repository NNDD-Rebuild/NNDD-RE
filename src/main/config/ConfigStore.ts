import fs from 'node:fs';
import path from 'node:path';
import { app } from 'electron';
import Store from 'electron-store';
import { DEFAULT_CONFIG, type ConfigDotPath, type ConfigValueAt, type NnddConfig } from '@shared/config/nnddConfig';

export { DEFAULT_CONFIG, resolveBindMode } from '@shared/config/nnddConfig';
export type { ConfigKey, ConfigTopLevelKey, HttpBindMode, NnddConfig } from '@shared/config/nnddConfig';

const CONFIG_NAME = 'nndd-config';

/**
 * conf (electron-store の基盤) の型定義はドット記法キーの get を unknown として扱うため、
 * NnddConfig から値の型を引けるオーバーロードを先頭に足す。
 */
export type NnddConfigStore = {
  get<P extends ConfigDotPath>(key: P): ConfigValueAt<NnddConfig, P>;
} & Store<NnddConfig>;

let store: NnddConfigStore | null = null;

/** 読めなかった設定ファイルの退避先 (起動時に利用者へ知らせる)。問題が無ければ null */
let brokenConfigPath: string | null = null;

export function getBrokenConfigPath(): string | null {
  return brokenConfigPath;
}

type PlainObject = Record<string, unknown>;

function isPlainObject(v: unknown): v is PlainObject {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** 設定ファイルが JSON として読めなければ、別名にして既定値で起動できるようにする */
function setAsideBrokenConfig(): void {
  const file = path.join(app.getPath('userData'), `${CONFIG_NAME}.json`);
  if (!fs.existsSync(file)) return;
  const text = fs.readFileSync(file, 'utf-8');
  const body = text.replace(/^\uFEFF/, '');
  try {
    if (isPlainObject(JSON.parse(body))) {
      // メモ帳などで編集して BOM が付いただけなら、取り除いて使う
      if (body !== text) fs.writeFileSync(file, body, 'utf-8');
      return;
    }
  } catch {
    // 下で退避する
  }
  const broken = path.join(path.dirname(file), `${CONFIG_NAME}.${Date.now()}.broken.json`);
  fs.renameSync(file, broken);
  brokenConfigPath = broken;
}

/** value に無い項目を defaults から補う。変える必要が無ければ value をそのまま返す */
function withDefaults(value: PlainObject, defaults: PlainObject): PlainObject {
  let out = value;
  for (const [key, def] of Object.entries(defaults)) {
    // 既定値が undefined のものは、未設定であることに意味がある (httpServer.bindMode など)
    if (def === undefined) continue;
    const cur = value[key];
    let next: unknown = cur;
    if (cur === undefined || (cur === null && isPlainObject(def))) next = structuredClone(def);
    else if (isPlainObject(cur) && isPlainObject(def)) next = withDefaults(cur, def);
    if (next === cur) continue;
    if (out === value) out = { ...value };
    out[key] = next;
  }
  return out;
}

/** 保存済みの設定に、後から増えた項目の既定値を補う (electron-store は最上位の項目しか補わない)。バックアップの復元後にも呼ぶ */
export function fillConfigDefaults(): void {
  const s = getConfigStore();
  const current = s.store as unknown as PlainObject;
  const filled = withDefaults(current, DEFAULT_CONFIG as unknown as PlainObject);
  if (filled !== current) s.store = filled as unknown as NnddConfig;
}

export function getConfigStore(): NnddConfigStore {
  if (!store) {
    setAsideBrokenConfig();
    store = new Store<NnddConfig>({
      name: CONFIG_NAME,
      defaults: DEFAULT_CONFIG
    }) as NnddConfigStore;
    fillConfigDefaults();
  }
  return store;
}
