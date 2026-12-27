import { DEFAULT_CONFIG } from './ConfigStore';

type PlainObject = Record<string, unknown>;

function isPlainObject(v: unknown): v is PlainObject {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** 既定値と違う型の値も取る項目 (キー → 既定値と同じ型ではないときの判定) */
const EXTRA_TYPES: Record<string, (value: unknown) => boolean> = {
  // 'highest' か、画質の高さ (1080 など)
  'player.defaultQuality': (v) => typeof v === 'number' && Number.isFinite(v)
};

/** 値の型が既定値と同じか。既定値が undefined / null の項目は、型が分からないので通す */
function matchesType(value: unknown, def: unknown, key: string): boolean {
  if (EXTRA_TYPES[key]?.(value)) return true;
  if (def === undefined || def === null) return true;
  if (Array.isArray(def)) return Array.isArray(value);
  if (isPlainObject(def)) {
    return (
      isPlainObject(value) &&
      Object.entries(value).every(([k, v]) => v === undefined || !Object.hasOwn(def, k) || matchesType(v, def[k], `${key}.${k}`))
    );
  }
  // NaN や Infinity は JSON では null になり、次の起動で既定の動作が変わる
  if (typeof def === 'number') return typeof value === 'number' && Number.isFinite(value);
  return typeof value === typeof def;
}

/** renderer から渡された値を設定として保存してよいか (key は DEFAULT_CONFIG にあるものに限る) */
export function isValidConfigValue(key: string, value: unknown): boolean {
  const def = key.split('.').reduce<unknown>((node, seg) => (node as PlainObject)[seg], DEFAULT_CONFIG);
  return matchesType(value, def, key);
}
