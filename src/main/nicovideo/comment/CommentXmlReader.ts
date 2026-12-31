import fs from 'node:fs';
import { XMLParser } from 'fast-xml-parser';
import {
  type CommentXmlRow,
  type NNDDREComment,
  type NgUpReplacement,
  CommentPosition,
  CommentSize
} from '@shared/types';
import { CommentCommandParser } from './CommentCommandParser';

/**
 * fast-xml-parser は、実体参照 (&amp;amp; など) の展開回数に上限があり、超えると例外になる。
 * コメント数の多い動画では通常の内容でも超えるため、上限を外す
 */
const PROCESS_ENTITIES = {
  enabled: true,
  maxTotalExpansions: Infinity,
  maxExpandedLength: Infinity
};

/**
 * ローカル保存された旧仕様のコメントXML (packet/chat) を読み込んで NNDDREComment 配列に変換する。
 *
 * 元のNNDDで保存していたXML形式 (および新仕様で書き出した V2 互換XML) を扱う。
 *  <packet>
 *    <thread thread="..." last_res="..." />
 *    <chat thread="..." no="..." vpos="..." date="..." mail="..." user_id="..." premium="0|1"
 *          anonymity="0|1" fork="..." nicoru="..." score="...">本文</chat>
 *    ...
 *  </packet>
 *
 * - `vpos` は 1/100秒 単位の場合があるので ms に変換する。
 */
export class CommentXmlReader {
  static readFile(filePath: string): NNDDREComment[] {
    if (!fs.existsSync(filePath)) return [];
    const xml = fs.readFileSync(filePath, 'utf-8');
    return this.parse(xml);
  }

  /**
   * 投稿者コメントXMLの <ngups><ngup ngword="..." changeValue="..."/></ngups> を読む (投稿者フィルター)。
   * 値は encodeURIComponent されて保存されている。無い・壊れているときは空配列
   */
  static readNgUps(filePath: string): NgUpReplacement[] {
    if (!fs.existsSync(filePath)) return [];
    const parser = new XMLParser({ ignoreAttributes: false, attributeNamePrefix: '@_', trimValues: false, processEntities: PROCESS_ENTITIES });
    const doc = parser.parse(fs.readFileSync(filePath, 'utf-8'));
    const root = doc?.packet?.ngups ?? doc?.ngups;
    const raw = root && typeof root === 'object' ? (root as Record<string, unknown>).ngup : undefined;
    const list = Array.isArray(raw) ? raw : raw ? [raw] : [];
    const decode = (v: unknown): string => {
      const s = String(v ?? '');
      try {
        return decodeURIComponent(s);
      } catch {
        return s;
      }
    };
    const out: NgUpReplacement[] = [];
    for (const item of list) {
      const o = item as Record<string, unknown>;
      const ngWord = decode(o['@_ngword']);
      if (ngWord) out.push({ ngWord, changeValue: decode(o['@_changeValue']) });
    }
    return out;
  }

  /** コメントXMLの <chat> を、属性も本文も書かれているままで返す (ビューア用)。コメントのファイルでなければ例外 */
  static parseRaw(xml: string): CommentXmlRow[] {
    const parser = new XMLParser({
      ignoreAttributes: false,
      attributeNamePrefix: '@_',
      cdataPropName: '__cdata',
      trimValues: false,
      parseTagValue: false,
      processEntities: PROCESS_ENTITIES
    });
    const doc = parser.parse(xml) as Record<string, unknown> | undefined;
    // 空の <packet></packet> は '' になる
    if (!doc || !('packet' in doc)) throw new Error('コメントのファイルではありません');
    const packet = doc.packet as { chat?: unknown } | string | undefined;
    const chats = typeof packet === 'object' && packet ? packet.chat : undefined;
    const list = Array.isArray(chats) ? chats : chats !== undefined ? [chats] : [];
    return list.map((ch: unknown) => {
      // 属性の無い <chat>本文</chat> は文字列になる
      if (typeof ch !== 'object' || ch === null) return { attrs: {}, text: String(ch ?? '') };
      const obj = ch as Record<string, unknown>;
      const attrs: Record<string, string> = {};
      for (const [k, v] of Object.entries(obj)) if (k.startsWith('@_')) attrs[k.slice(2)] = String(v);
      return { attrs, text: String(obj['#text'] ?? obj['__cdata'] ?? '') };
    });
  }

  static parse(xml: string): NNDDREComment[] {
    const parser = new XMLParser({
      ignoreAttributes: false,
      attributeNamePrefix: '@_',
      textNodeName: '#text',
      cdataPropName: '__cdata',
      preserveOrder: false,
      trimValues: false,
      // 本文を数値に変換させない (「007」が「7」、「1.0」が「1」になる)
      parseTagValue: false,
      processEntities: PROCESS_ENTITIES
    });
    const doc = parser.parse(xml);
    const packet = doc?.packet;
    if (!packet) return [];
    const chats = packet.chat;
    const chatArr = Array.isArray(chats) ? chats : chats ? [chats] : [];

    const out: NNDDREComment[] = [];
    for (const ch of chatArr) {
      const obj = ch as Record<string, unknown>;
      const text = String(obj['#text'] ?? obj['__cdata'] ?? '');
      const mail = String(obj['@_mail'] ?? '');
      const userId = String(obj['@_user_id'] ?? '');
      const isPremium = String(obj['@_premium'] ?? '') === '1';
      const isAnonymity = String(obj['@_anonymity'] ?? '') === '1';
      const cmd = CommentCommandParser.parse(mail, isPremium);
      const vposRaw = Number(obj['@_vpos'] ?? 0);
      const vposMs = vposRaw * 10; // 1/100秒 → ms

      out.push({
        thread: String(obj['@_thread'] ?? ''),
        no: Number(obj['@_no'] ?? 0),
        vposMs,
        date: Number(obj['@_date'] ?? 0),
        mail,
        userId,
        text,
        isPremium,
        isAnonymity,
        isShow: true,
        sizeCommand: cmd.size ?? CommentSize.MEDIUM,
        positionCommand: cmd.position ?? CommentPosition.NAKA,
        color: cmd.color,
        strokeColor: cmd.strokeColor,
        nicoruCount: obj['@_nicoru'] !== undefined
          ? Number(obj['@_nicoru'])
          : undefined,
        score: obj['@_score'] !== undefined
          ? Number(obj['@_score'])
          : undefined,
        fork: obj['@_fork'] ? String(obj['@_fork']) : undefined
      });
    }
    return out;
  }
}
