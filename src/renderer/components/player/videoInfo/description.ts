import { IpcChannel } from '@shared/types';
import { NicoApi } from '@shared/constants';
import { openVideo } from '@renderer/util/openPlayer';

/** 説明文 (sanitizeDescription 済み) のクリック位置からリンク URL を取り出す */
export function descriptionLinkUrl(e: React.MouseEvent<HTMLElement>): string | null {
  const target = e.target as HTMLElement;
  return target.dataset.url || target.closest('[data-url]')?.getAttribute('data-url') || null;
}

/**
 * 説明文中のリンクを開く。マイリスト・シリーズはアプリ内のタブ、
 * 動画は設定 player.openVideoLinkInPlayer が ON ならプレイヤー、それ以外は外部ブラウザで開く
 */
export function openDescriptionUrl(url: string, openVideoLinkInPlayer: boolean): void {
  const mylistMatch = url.match(/nicovideo\.jp\/(?:my\/|user\/\d+\/)?mylist\/(\d+)/);
  const seriesMatch = url.match(/nicovideo\.jp\/(?:user\/\d+\/)?series\/(\d+)/);
  const videoMatch = openVideoLinkInPlayer
    ? url.match(/nicovideo\.jp\/watch\/((?:sm|nm|so|ss)\d+)/)
    : null;
  if (mylistMatch) {
    window.nndd.invoke(IpcChannel.NAV_MYLIST, mylistMatch[1]);
  } else if (seriesMatch) {
    window.nndd.invoke(IpcChannel.NAV_SERIES, seriesMatch[1]);
  } else if (videoMatch) {
    openVideo({ videoId: videoMatch[1] });
  } else {
    window.nndd.invoke(window.nndd.channels.SYS_OPEN_PATH, url);
  }
}

const LINK_STYLE = 'color:#e94e1b;text-decoration:underline;cursor:pointer;pointer-events:auto';

/** そのまま残すタグ。ここに無いタグは外し、中身だけ残す */
const ALLOWED_TAGS = new Set([
  'B', 'BIG', 'BLOCKQUOTE', 'BR', 'CENTER', 'DIV', 'EM', 'FONT', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'HR', 'I', 'IMG',
  'LI', 'OL', 'P', 'PRE', 'S', 'SMALL', 'SPAN', 'STRIKE', 'STRONG', 'SUB', 'SUP', 'TABLE', 'TBODY', 'TD', 'TH', 'THEAD',
  'TR', 'U', 'UL'
]);
/** 中身ごと捨てるタグ */
const DROPPED_TAGS = new Set([
  'EMBED', 'IFRAME', 'MATH', 'NOSCRIPT', 'OBJECT', 'SCRIPT', 'SELECT', 'STYLE', 'SVG', 'TEMPLATE', 'TEXTAREA', 'TITLE'
]);
/** 残す属性 (全タグ共通)。URL を持つ属性と style は別に扱う */
const ALLOWED_ATTRS = ['align', 'alt', 'color', 'colspan', 'height', 'rowspan', 'size', 'width'];
/** 残す style。位置を指定できるもの (position 等) は、画面のほかの部分に重ねられるので残さない */
const ALLOWED_STYLES = ['background-color', 'color', 'font-size', 'font-style', 'font-weight', 'text-align', 'text-decoration'];

/** 説明文のリンク先。http(s) 以外は null。`//` や `/watch/…` の形はニコニコの URL として補う */
function safeUrl(url: string | null): string | null {
  if (!url) return null;
  try {
    const u = new URL(url.trim(), NicoApi.WWW_BASE);
    return u.protocol === 'https:' || u.protocol === 'http:' ? u.href : null;
  } catch {
    return null;
  }
}

/** リンク。href は付けず data-url に入れる (クリックは descriptionLinkUrl で拾う) */
function createLink(doc: Document, url: string): HTMLElement {
  const a = doc.createElement('a');
  a.setAttribute('data-url', url);
  a.setAttribute('style', LINK_STYLE);
  return a;
}

/** URL の後ろに続く閉じかっこを外す。URL の中に開きかっこがあれば、URL の一部とみなす */
function trimClosingParens(url: string): string {
  let end = url.length;
  while (url[end - 1] === ')' && url.slice(0, end).split(')').length > url.slice(0, end).split('(').length) end--;
  return url.slice(0, end);
}

/** 文字の中の URL・動画ID (sm/nm/so/ss)・mylist/数字 をリンクにして追加する */
function appendLinkified(doc: Document, text: string, out: Node): void {
  const re = /(https?:\/\/[a-zA-Z0-9\-._~:/?#[\]@!$&'()*+,;=%]+)|\b((?:sm|nm|so|ss)\d+)\b|\bmylist\/(\d+)\b/g;
  let last = 0;
  for (const m of text.matchAll(re)) {
    const label = m[1] ? trimClosingParens(m[1]) : m[0];
    const url = safeUrl(m[1] ? label : (m[2] ? `${NicoApi.WATCH_PAGE}${m[2]}` : `${NicoApi.MYLIST_PAGE}${m[3]}`));
    if (!url) continue;
    out.appendChild(doc.createTextNode(text.slice(last, m.index)));
    const a = createLink(doc, url);
    a.textContent = label;
    out.appendChild(a);
    last = m.index + label.length;
  }
  out.appendChild(doc.createTextNode(text.slice(last)));
}

/** src の子を、許可したものだけ out へ写す */
function copyAllowed(doc: Document, src: Node, out: Node, inLink: boolean): void {
  for (const node of src.childNodes) {
    if (node.nodeType === Node.TEXT_NODE) {
      const text = node.textContent ?? '';
      if (inLink) out.appendChild(doc.createTextNode(text));
      else appendLinkified(doc, text, out);
      continue;
    }
    if (node.nodeType !== Node.ELEMENT_NODE) continue;
    const el = node as HTMLElement;
    const tag = el.tagName.toUpperCase();
    if (DROPPED_TAGS.has(tag)) continue;
    const url = tag === 'A' && !inLink ? safeUrl(el.getAttribute('href')) : null;
    if (url) {
      const a = createLink(doc, url);
      copyAllowed(doc, el, a, true);
      out.appendChild(a);
      continue;
    }
    const imgSrc = tag === 'IMG' ? safeUrl(el.getAttribute('src')) : null;
    if (!ALLOWED_TAGS.has(tag) || (tag === 'IMG' && !imgSrc)) {
      copyAllowed(doc, el, out, inLink);
      continue;
    }
    const copy = doc.createElement(tag);
    if (imgSrc) copy.setAttribute('src', imgSrc);
    for (const name of ALLOWED_ATTRS) {
      const value = el.getAttribute(name);
      if (value !== null) copy.setAttribute(name, value);
    }
    for (const name of ALLOWED_STYLES) {
      const value = el.style.getPropertyValue(name);
      if (value) copy.style.setProperty(name, value);
    }
    copyAllowed(doc, el, copy, inLink);
    out.appendChild(copy);
  }
}

/** 説明文の HTML を、許可したタグと属性だけに組み直す。リンクは押しても画面が移動しない形にする */
export function sanitizeDescription(html: string): string {
  // DOMParser の文書では、スクリプトも画像の読み込みも動かない
  const doc = new DOMParser().parseFromString(html, 'text/html');
  const out = doc.createElement('div');
  copyAllowed(doc, doc.body, out, false);
  return out.innerHTML;
}
