import fs from 'node:fs';
import path from 'node:path';
import type { LiveProgramInfo, NNDDREComment, WatchPageInfo } from '@shared/types';
import { VideoFileSuffix } from '@shared/constants';
import type { NowCommentId } from '@shared/utils/nowComment';
import { NicoContext } from '../NicoContext';
import { createLogger } from '../../util/Logger';
import { writeFileAtomicSync } from '../../util/atomicFile';

const log = createLogger('LocalFile');

/**
 * ローカルファイル名生成ヘルパー。
 *
 * NNDD 互換: `タイトル - [sm12345].mp4` 形式。
 */
export class LocalFileNaming {
  /**
   * ファイル名として使えない文字をエスケープ。
   */
  static sanitize(name: string): string {
    let s = name
      .replace(/[\\/:*?"<>|\r\n\t]/g, '_')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 100);
    // Linux は 1 つの名前が 255 バイトまで。後ろに付く ID とサフィックスの分を空ける
    const maxBytes = process.platform === 'linux' ? 190 : Infinity;
    // 絵文字などのサロゲートペアの途中で切れたら、残った半分も落とす
    while (Buffer.byteLength(s) > maxBytes || /[\uD800-\uDBFF]$/.test(s)) s = s.slice(0, -1);
    return s;
  }

  /** フォルダ名として使えるようにする。Windows では末尾の空白・ドットと予約名が使えない */
  static sanitizeDirName(name: string): string {
    const s = this.sanitize(name).replace(/[. ]+$/, '');
    if (!s) return '_';
    return /^(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/i.test(s) ? `_${s}` : s;
  }

  /**
   * "{タイトル} - [{videoId}]" のベース名を作る (NNDD 互換)。
   */
  static baseName(title: string, videoId: string): string {
    const cleanTitle = this.sanitize(title) || videoId;
    return `${cleanTitle} - [${videoId}]`;
  }

  /**
   * 動画本体のファイル名 (拡張子付き)
   */
  static videoFileName(
    title: string,
    videoId: string,
    ext = 'mp4'
  ): string {
    return `${this.baseName(title, videoId)}.${ext}`;
  }

  /** コメントXML */
  static commentXmlFileName(title: string, videoId: string): string {
    return `${this.baseName(title, videoId)}${VideoFileSuffix.COMMENT_XML}`;
  }

  /** 投コメ */
  static ownerCommentXmlFileName(title: string, videoId: string): string {
    return `${this.baseName(title, videoId)}${VideoFileSuffix.OWNER_COMMENT_XML}`;
  }

  /** サムネ画像 */
  static thumbImageFileName(title: string, videoId: string): string {
    return `${this.baseName(title, videoId)}${VideoFileSuffix.THUMB_IMAGE}`;
  }

  /** サムネ情報XML (NNDD 互換 `[ThumbInfo].xml`) */
  static thumbInfoXmlFileName(title: string, videoId: string): string {
    return `${this.baseName(title, videoId)}${VideoFileSuffix.THUMB_INFO_XML}`;
  }

  /** 今コメント no 配列 JSON */
  static nowCommentJsonFileName(title: string, videoId: string): string {
    return `${this.baseName(title, videoId)}${VideoFileSuffix.NOW_COMMENT_JSON}`;
  }


}

/**
 * 付帯ファイル (コメント / サムネ / 動画情報) の保存。
 *
 * 元: NNDD V4 の保存形式を再現するため、互換XMLを書き出す。
 */
export class LocalFileHandler {
  /**
   * コメント一覧を旧仕様 (V2 packet/chat) のXMLに書き出す。
   *
   * 形式:
   * <packet>
   *   <thread thread="..." last_res="N" />
   *   <chat thread="..." no="..." vpos="..." date="..." mail="..." user_id="..." premium="0|1">本文</chat>
   *   ...
   * </packet>
   *
   * vpos は元の単位 (1/100秒) に戻して書く。
   *
   * @param completeUntil この時刻 (Unix秒) より新しいコメントに抜けがあるとき指定する
   */
  static writeCommentXml(
    filePath: string,
    comments: NNDDREComment[],
    threadId: string,
    videoId?: string,
    fork?: string,
    completeUntil?: number
  ): void {
    // 投稿者フィルターは今の API からは取得できないため、本家 NNDD などで保存した分を引き継ぐ
    const ngups = fork === 'owner' ? this.readNgupsElement(filePath) : null;
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    const lines: string[] = [];
    lines.push('<?xml version="1.0" encoding="utf-8"?>');
    if (videoId) {
      lines.push(`<!--BoonSutazioData=${videoId}-->`);
    }
    // 途中で切れた取得をつなぎ直すための印 (CommentXmlStore)。XML のコメントなので他のアプリには影響しない
    if (completeUntil !== undefined) lines.push(`<!--NNDDRE-CompleteUntil=${completeUntil}-->`);
    lines.push('<packet>');

    // <thread> 要素 (本家 NNDD 互換)
    const serverTime = Math.floor(Date.now() / 1000);
    const forkNum = fork === 'owner' ? 1 : fork === 'easy' ? 2 : null;
    const lastRes = comments.reduce((max, c) => Math.max(max, c.no), 0);
    if (forkNum === null) {
      // 通常コメント: last_res あり、fork なし
      lines.push(
        `  <thread resultcode="0" thread="${threadId}" last_res="${lastRes}" ticket="0" revision="1" server_time="${serverTime}"/>`
      );
      lines.push(`  <leaf thread="${threadId}" count="${comments.length}"/>`);
    } else {
      // 投コメ/easyコメ: fork あり、last_res なし
      lines.push(
        `  <thread resultcode="0" thread="${threadId}" ticket="0" revision="1" fork="${forkNum}" server_time="${serverTime}"/>`
      );
      lines.push(`  ${ngups ?? '<ngups/>'}`);
    }

    // 属性順序: thread, fork, no, vpos, date, date_usec, user_id, mail, score, anonymity
    // (Niconicome / 旧 NNDD V4 互換)
    for (const c of comments) {
      const vpos = Math.floor(c.vposMs / 10); // ms → 1/100秒
      const attrs = [
        `thread="${this.xmlAttr(c.thread)}"`,
        c.fork ? `fork="${this.xmlAttr(c.fork)}"` : null,
        `no="${c.no}"`,
        `vpos="${vpos}"`,
        `date="${c.date}"`,
        `date_usec="0"`,
        `user_id="${this.xmlAttr(c.userId)}"`,
        `mail="${this.xmlAttr(c.mail)}"`,
        c.score !== undefined ? `score="${c.score}"` : null,
        `anonymity="${c.isAnonymity ? 1 : 0}"`,
        c.nicoruCount !== undefined ? `nicoru="${c.nicoruCount}"` : null,
        c.isPremium ? 'premium="1"' : null
      ]
        .filter(Boolean)
        .join(' ');
      lines.push(`  <chat ${attrs}>${this.xmlBody(c.text)}</chat>`);
    }
    lines.push('</packet>');
    writeFileAtomicSync(filePath, lines.join('\n'));
  }

  /** 既存の投稿者コメントXMLから、中身のある <ngups> 要素をそのまま取り出す */
  private static readNgupsElement(filePath: string): string | null {
    if (!fs.existsSync(filePath)) return null;
    return /<ngups>\s*<ngup[\s\S]*?<\/ngups>/.exec(fs.readFileSync(filePath, 'utf-8'))?.[0] ?? null;
  }

  /**
   * サムネ情報XMLを書く (旧 getthumbinfo 互換)。
   */
  static writeThumbInfoXml(filePath: string, watch: WatchPageInfo): void {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    const e = (s: string): string => this.xmlBody(s);
    const lines: string[] = [];
    lines.push('<?xml version="1.0" encoding="UTF-8"?>');
    lines.push('<nicovideo_thumb_response status="ok">');
    lines.push('  <thumb>');
    lines.push(`    <video_id>${e(watch.videoId)}</video_id>`);
    lines.push(`    <title>${e(watch.title)}</title>`);
    lines.push(`    <description>${e(watch.description)}</description>`);
    lines.push(`    <thumbnail_url>${e(watch.thumbnail.largeUrl || watch.thumbnail.url)}</thumbnail_url>`);
    lines.push(`    <first_retrieve>${e(watch.registeredAt)}</first_retrieve>`);
    lines.push(`    <length>${this.formatLength(watch.duration)}</length>`);
    lines.push(`    <view_counter>${watch.count.view}</view_counter>`);
    lines.push(`    <comment_num>${watch.count.comment}</comment_num>`);
    lines.push(`    <mylist_counter>${watch.count.mylist}</mylist_counter>`);
    lines.push('    <tags domain="jp">');
    for (const t of watch.tags) {
      lines.push(`      <tag>${e(t)}</tag>`);
    }
    lines.push('    </tags>');
    if (watch.owner) {
      lines.push(`    <user_id>${watch.owner.id}</user_id>`);
      lines.push(`    <user_nickname>${e(watch.owner.nickname)}</user_nickname>`);
      lines.push(`    <user_icon_url>${e(watch.owner.iconUrl)}</user_icon_url>`);
    }
    if (watch.channel) {
      lines.push(`    <ch_id>${e(watch.channel.id)}</ch_id>`);
      lines.push(`    <ch_name>${e(watch.channel.name)}</ch_name>`);
    }
    lines.push('  </thumb>');
    lines.push('</nicovideo_thumb_response>');
    writeFileAtomicSync(filePath, lines.join('\n'));
  }

  /**
   * 生放送のタイムシフトの情報を [ThumbInfo].xml に書く (通常動画と同じ形式で、再生時の動画情報表示に使う)。
   * 視聴数・マイリスト数は無いので 0。放送者がユーザーなら user_*、チャンネルなら ch_* に入れる
   */
  static writeLiveThumbInfoXml(
    filePath: string,
    program: LiveProgramInfo,
    commentCount: number,
    /** 動画の長さ (秒)。省略時は番組の放送時間 */
    durationSec?: number
  ): void {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    const e = (s: string): string => this.xmlBody(s);
    const lengthSec =
      durationSec ?? (program.endTimeMs > program.beginTimeMs ? (program.endTimeMs - program.beginTimeMs) / 1000 : 0);
    const lines: string[] = [];
    lines.push('<?xml version="1.0" encoding="UTF-8"?>');
    lines.push('<nicovideo_thumb_response status="ok">');
    lines.push('  <thumb>');
    lines.push(`    <video_id>${e(program.programId)}</video_id>`);
    lines.push(`    <title>${e(program.title)}</title>`);
    lines.push(`    <description>${e(program.description)}</description>`);
    lines.push(`    <thumbnail_url>${e(program.thumbnailUrl)}</thumbnail_url>`);
    lines.push(
      `    <first_retrieve>${program.beginTimeMs > 0 ? new Date(program.beginTimeMs).toISOString() : ''}</first_retrieve>`
    );
    lines.push(`    <length>${this.formatLength(lengthSec)}</length>`);
    lines.push('    <view_counter>0</view_counter>');
    lines.push(`    <comment_num>${commentCount}</comment_num>`);
    lines.push('    <mylist_counter>0</mylist_counter>');
    lines.push('    <tags domain="jp">');
    for (const t of program.tags) {
      lines.push(`      <tag>${e(t)}</tag>`);
    }
    lines.push('    </tags>');
    const supplier = program.supplier;
    if (supplier?.type === 'user') {
      lines.push(`    <user_id>${e(supplier.id)}</user_id>`);
      lines.push(`    <user_nickname>${e(supplier.name)}</user_nickname>`);
      lines.push(`    <user_icon_url>${e(supplier.iconUrl)}</user_icon_url>`);
    } else if (supplier) {
      lines.push(`    <ch_id>${e(supplier.id)}</ch_id>`);
      lines.push(`    <ch_name>${e(supplier.name)}</ch_name>`);
    }
    lines.push('  </thumb>');
    lines.push('</nicovideo_thumb_response>');
    writeFileAtomicSync(filePath, lines.join('\n'));
  }

  /**
   * 今コメントの ID 一覧 (toNowCommentIds) を JSON で保存 (再生時に今コメ/過去コメを切り分けるため)。
   */
  static writeNowCommentJson(filePath: string, ids: NowCommentId[]): void {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    writeFileAtomicSync(filePath, JSON.stringify(ids));
  }

  /**
   * サムネ画像をダウンロードして保存。
   */
  static async downloadThumbnail(
    url: string,
    filePath: string
  ): Promise<void> {
    if (!url) return;
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    try {
      const buf = await NicoContext.get().http.getBinary(url, {
        noCookieReceive: true
      });
      writeFileAtomicSync(filePath, buf);
    } catch (e) {
      log.warn('thumbnail download failed:', url, e);
    }
  }

  /**
   * XML 1.0 で許可されていない制御文字を除去。
   * ニコニコAPIのコメントに稀に含まれる \x00-\x08, \x0B, \x0C, \x0E-\x1F 等を除去する。
   * 参照: https://www.w3.org/TR/xml/#charsets
   */
  // eslint-disable-next-line no-control-regex -- 不正な制御文字を除去するため意図的に制御文字を範囲指定している
  private static readonly INVALID_XML_CHARS = /[\x00-\x08\x0B\x0C\x0E-\x1F￾￿]/g;

  private static xmlAttr(s: string): string {
    return String(s ?? '')
      .replace(this.INVALID_XML_CHARS, '')
      .replace(/&/g, '&amp;')
      .replace(/"/g, '&quot;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;');
  }

  private static xmlBody(s: string): string {
    return String(s ?? '')
      .replace(this.INVALID_XML_CHARS, '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;');
  }

  private static formatLength(durationSec: number): string {
    const m = Math.floor(durationSec / 60);
    const s = Math.floor(durationSec % 60);
    return `${m}:${String(s).padStart(2, '0')}`;
  }
}
