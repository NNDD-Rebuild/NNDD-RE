import { XMLParser } from 'fast-xml-parser';

/** 本家NNDD (AIR版) の永続化ファイルの純粋なパーサ。ファイルI/Oは行わない */

const parser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: '@_',
  textNodeName: '#text',
  parseTagValue: false,
  parseAttributeValue: false,
  trimValues: true,
  isArray: (name) =>
    name === 'item' ||
    name === 'tag' ||
    name === 'myList' ||
    name === 'searchItem' ||
    name === 'historyItem'
});

function safeDecode(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

function str(v: unknown): string {
  if (v === undefined || v === null) return '';
  if (typeof v === 'object') {
    const t = (v as Record<string, unknown>)['#text'];
    return t === undefined ? '' : String(t);
  }
  return String(v);
}

function asArray<T>(v: T | T[] | undefined): T[] {
  if (v === undefined || v === null || (v as unknown) === '') return [];
  return Array.isArray(v) ? v : [v];
}

type Node = Record<string, unknown>;

function root(xml: string, name: string): Node {
  const doc = parser.parse(xml) as Record<string, unknown>;
  const r = doc[name];
  return r && typeof r === 'object' ? (r as Node) : {};
}

/** config.xml: `<config><key>value</key>...</config>` */
export function parseConfigXml(xml: string): Record<string, string> {
  const r = root(xml, 'config');
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(r)) {
    if (k.startsWith('@_') || k === '#text') continue;
    out[k] = str(v);
  }
  return out;
}

export interface HonkeInputHistory {
  search: string[];
  myList: { name: string; url: string }[];
}

/**
 * config.xml の検索履歴 (searchHistory0-10: encodeURIComponent 済み) と
 * マイリスト履歴 (myListHistoryName0-9 / myListHistoryUrl0-9) を新しい順に取り出す。
 */
export function extractInputHistory(cfg: Record<string, string>): HonkeInputHistory {
  const search: string[] = [];
  for (let i = 0; i <= 10; i++) {
    const raw = cfg[`searchHistory${i}`];
    const word = raw ? safeDecode(raw).trim() : '';
    if (word) search.push(word);
  }
  const myList: { name: string; url: string }[] = [];
  for (let i = 0; i < 10; i++) {
    const url = (cfg[`myListHistoryUrl${i}`] ?? '').trim();
    if (!url) break;
    myList.push({ name: (cfg[`myListHistoryName${i}`] ?? '').trim() || url, url });
  }
  return { search, myList };
}

export interface HonkeNgItem {
  kind: string;
  value: string;
}

/** ngList.xml: `<ng><item kind="...">encoded</item></ng>` */
export function parseNgListXml(xml: string): HonkeNgItem[] {
  const r = root(xml, 'ng');
  return asArray(r.item as Node | Node[]).map((it) => ({
    kind: typeof it === 'object' ? str(it['@_kind']) : '',
    value: safeDecode(str(it))
  }));
}

/** ngTags.xml: `<ngTags><tag>encoded</tag></ngTags>` */
export function parseNgTagsXml(xml: string): string[] {
  const r = root(xml, 'ngTags');
  return asArray(r.tag as unknown[]).map((t) => safeDecode(str(t)));
}

export interface HonkeMyList {
  name: string;
  url: string;
  type: string;
  isDir: boolean;
  /** 所属フォルダの、返却配列内でのインデックス。ルート直下は -1 */
  parent: number;
}

/** myLists.xml: フォルダは myList のネスト。親子関係は parent (配列内インデックス) で表した平坦な配列で返す (親は子より前) */
export function parseMyListsXml(xml: string): HonkeMyList[] {
  const out: HonkeMyList[] = [];
  const walk = (nodes: Node[], parent: number): void => {
    for (const n of nodes) {
      const isDir = str(n['@_isDir']) === 'true';
      const index = out.length;
      out.push({
        name: safeDecode(str(n['@_name'])),
        url: safeDecode(str(n['@_url'])),
        type: str(n['@_type']),
        isDir,
        parent
      });
      if (n.myList) walk(asArray(n.myList as Node | Node[]), index);
    }
  };
  walk(asArray(root(xml, 'myLists').myList as Node | Node[]), -1);
  return out;
}

export interface HonkeSearchItem {
  name: string;
  word: string;
  sortType: number;
  searchType: number;
  isDir: boolean;
  /** 所属フォルダの、返却配列内でのインデックス。ルート直下は -1 */
  parent: number;
}

/** searchItems.xml: フォルダは searchItem のネスト。親子関係は parent (配列内インデックス) で表した平坦な配列で返す (親は子より前) */
export function parseSearchItemsXml(xml: string): HonkeSearchItem[] {
  const out: HonkeSearchItem[] = [];
  const walk = (nodes: Node[], parent: number): void => {
    for (const n of nodes) {
      const index = out.length;
      out.push({
        name: safeDecode(str(n['@_name'])),
        word: safeDecode(str(n['@_searchWord'])),
        sortType: Number.parseInt(str(n['@_sortType']), 10) || 0,
        searchType: Number.parseInt(str(n['@_searchType']), 10) || 0,
        isDir: str(n['@_isDir']) === 'true',
        parent
      });
      if (n.searchItem) walk(asArray(n.searchItem as Node | Node[]), index);
    }
  };
  walk(asArray(root(xml, 'searchItems').searchItem as Node | Node[]), -1);
  return out;
}

export interface HonkeHistoryItem {
  thumbUrl: string;
  videoName: string;
  /** epoch ms */
  playDate: number;
  url: string;
}

/** history.xml */
export function parseHistoryXml(xml: string): HonkeHistoryItem[] {
  const r = root(xml, 'history');
  return asArray(r.historyItem as Node | Node[]).map((n) => ({
    thumbUrl: safeDecode(str(n['@_thumbUrl'])),
    videoName: safeDecode(str(n['@_videoName'])),
    playDate: Number(str(n['@_playDate'])) || 0,
    url: safeDecode(str(n['@_url']))
  }));
}

export interface HonkeLibraryItem {
  /** 動画ファイルの `file:///...` (エスケープを外したもの) */
  url: string;
  /** サムネイルの URL。無ければ空 */
  thumbUrl: string;
  /** epoch ms。記録が無ければ null */
  modificationDate: number | null;
  creationDate: number | null;
  lastPlayDate: number | null;
  pubDate: number | null;
  playCount: number;
  tags: string[];
}

/**
 * library.xml (古い版の本家のライブラリ):
 * `<libraryItem><item playCount="3" creationDate="…" …>escape した file:///...<tags><tag>…</tag></tags></item></libraryItem>`
 */
export function parseLibraryXml(xml: string): HonkeLibraryItem[] {
  const doc = parser.parse(xml) as Record<string, unknown>;
  if (doc.libraryItem === undefined) throw new Error('本家NNDDのライブラリの形式ではありません');
  const ms = (v: unknown): number | null => {
    const s = str(v);
    return s === '' || !Number.isFinite(Number(s)) ? null : Number(s);
  };
  return asArray(root(xml, 'libraryItem').item as (Node | string)[]).map((it) => {
    // 属性もタグも無い項目は、文字列だけになる
    const n: Node = typeof it === 'object' ? it : { '#text': it };
    const tags = n.tags && typeof n.tags === 'object' ? asArray((n.tags as Node).tag as unknown[]) : [];
    return {
      url: safeDecode(str(n)),
      thumbUrl: safeDecode(str(n['@_thumbImgUrl'])),
      modificationDate: ms(n['@_modificationDate']),
      creationDate: ms(n['@_creationDate']),
      lastPlayDate: ms(n['@_lastPlayDate']),
      pubDate: ms(n['@_pubDate']),
      playCount: Number(str(n['@_playCount'])) || 0,
      tags: tags.map((t) => safeDecode(str(t))).filter(Boolean)
    };
  });
}

export interface HonkeM3uEntry {
  title: string;
  lengthSec: number;
  path: string;
}

/**
 * playList/*.m3u を読む。本家は「パス → その動画の `#EXTINF:sec,name`」の順で書く。
 * 一般的な m3u は `#EXTINF` が先なので、最初に出てくる方で見分ける
 */
export function parseM3u(text: string): HonkeM3uEntry[] {
  const lines = text
    .replace(/^\uFEFF/, '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && (!l.startsWith('#') || l.startsWith('#EXTINF:')));
  const infoFirst = lines[0]?.startsWith('#EXTINF:') ?? false;
  const out: HonkeM3uEntry[] = [];
  let info = { title: '', lengthSec: 0 };
  for (const line of lines) {
    if (line.startsWith('#EXTINF:')) {
      const body = line.slice('#EXTINF:'.length);
      const comma = body.indexOf(',');
      info = {
        lengthSec: Math.max(0, Number.parseFloat(comma >= 0 ? body.slice(0, comma) : body) || 0),
        title: comma >= 0 ? body.slice(comma + 1).trim() : ''
      };
      const last = out[out.length - 1];
      if (!infoFirst && last) Object.assign(last, info);
      continue;
    }
    out.push({ title: infoFirst ? info.title : '', lengthSec: infoFirst ? info.lengthSec : 0, path: line });
    info = { title: '', lengthSec: 0 };
  }
  return out;
}

export interface HonkeDownloadItem {
  videoUrl: string;
  videoName: string;
}

/** downloadList.xml: ルート直下の各要素が videoUrl / videoName を子に持つ */
export function parseDownloadListXml(xml: string): HonkeDownloadItem[] {
  const doc = parser.parse(xml) as Record<string, unknown>;
  const rootNode = Object.values(doc).find((v) => v && typeof v === 'object') as Node | undefined;
  if (!rootNode) return [];
  const out: HonkeDownloadItem[] = [];
  for (const v of Object.values(rootNode)) {
    for (const n of asArray(v as Node | Node[])) {
      if (!n || typeof n !== 'object' || n.videoUrl === undefined) continue;
      out.push({
        videoUrl: safeDecode(str(n.videoUrl)),
        videoName: safeDecode(str(n.videoName))
      });
    }
  }
  return out;
}
