import fs from 'node:fs';
import path from 'node:path';
import { app } from 'electron';
import { SESSION_START_MARK } from './LogExtract';
import { format } from './LogFormat';

/**
 * ロガー (元: src/org/mineap/nndd/LogManager.as)
 *
 * - コンソール出力
 * - ファイル出力 (`<userData>/log/nndd.log`)
 * - サイズが大きくなったら自動ローテート (設定 > logRotation で上限サイズ・保持世代数を変更可能)
 *
 * ログレベル:
 * - info / warn / error: 常に出力 (標準)
 * - verbose: 設定 > ログ が「詳細」のとき、または開発実行 (npm run dev) のとき出力
 * - debug: 開発実行 (npm run dev) のときだけ出力。設定には連動しない
 */

let logFilePath: string | null = null;
let initialized = false;
let currentLogLevel: 'standard' | 'verbose' = 'standard';

/** 上限サイズと保持世代数。設定を読み終えるまでは null (ローテートしない) */
let rotation: { maxSizeMb: number; maxFiles: number } | null = null;

/** 開発実行 (未パッケージ) か。app 未取得時は false 扱い */
function isDevRun(): boolean {
  return app ? !app.isPackaged : false;
}

export function setLogLevel(level: 'standard' | 'verbose'): void {
  currentLogLevel = level;
}

export function getLogLevel(): 'standard' | 'verbose' {
  return currentLogLevel;
}

export function setLogRotation(value: { maxSizeMb: number; maxFiles: number }): void {
  rotation = value;
}

function writeSessionMarker(): void {
  if (!logFilePath) return;
  fs.appendFileSync(
    logFilePath,
    `${formatLocalTimestamp(new Date())} [INFO][Session] ${SESSION_START_MARK} v${app.getVersion()} ${process.platform}\n`,
    'utf-8'
  );
}

/**
 * 起動の目印行を書く。「n回前の起動からのログ」を切り出せるようにするため、
 * 多重起動で終了する2つ目のインスタンスには付けないよう、single instance lock 取得後に呼ぶ。
 */
export function markSessionStart(): void {
  ensureInit();
  try {
    writeSessionMarker();
  } catch {
    // 書き込み失敗は無視
  }
}

function ensureInit(): void {
  if (initialized) return;
  try {
    const dir = path.join(app.getPath('userData'), 'log');
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    logFilePath = path.join(dir, 'nndd.log');
    initialized = true;
  } catch {
    // app が ready 前に呼ばれた場合などは諦めてコンソールのみ
  }
}

/**
 * 本体 → .1 → .2 ... の順に世代をずらす。
 * 空いている世代があればそこまでしかずらさない。本体を rename できない状態 (ほかのアプリが開いているなど) で
 * 書き込みのたびに呼ばれても、.1 が空いた後は何も動かさないので、古い世代が次々に消えることはない
 */
function rotateLogFile(filePath: string, maxFiles: number): void {
  let vacant = 1;
  while (vacant < maxFiles && fs.existsSync(`${filePath}.${vacant}`)) vacant++;
  const oldest = `${filePath}.${vacant}`;
  if (fs.existsSync(oldest)) fs.unlinkSync(oldest);
  for (let i = vacant - 1; i >= 1; i--) {
    fs.renameSync(`${filePath}.${i}`, `${filePath}.${i + 1}`);
  }
  fs.renameSync(filePath, `${filePath}.1`);
}

/** ローカルタイムゾーンのオフセット付き ISO 風文字列 (例: 2026-08-30T03:13:05.123+09:00) */
function formatLocalTimestamp(d: Date): string {
  const pad = (n: number, len = 2) => String(n).padStart(len, '0');
  const offsetMin = -d.getTimezoneOffset();
  const sign = offsetMin >= 0 ? '+' : '-';
  const offsetH = pad(Math.floor(Math.abs(offsetMin) / 60));
  const offsetM = pad(Math.abs(offsetMin) % 60);
  return (
    `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}` +
    `T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${pad(d.getMilliseconds(), 3)}` +
    `${sign}${offsetH}:${offsetM}`
  );
}

function writeToFile(level: string, tag: string, message: string): void {
  if (!initialized) ensureInit();
  if (!logFilePath) return;
  try {
    const size = fs.statSync(logFilePath, { throwIfNoEntry: false })?.size ?? 0;
    if (rotation && size > rotation.maxSizeMb * 1_000_000) {
      try {
        rotateLogFile(logFilePath, Math.max(1, rotation.maxFiles));
      } catch {
        // 世代をずらせなくても、今回の行は本体に書く
      }
    }
    const line = `${formatLocalTimestamp(new Date())} [${level}][${tag}] ${message}\n`;
    fs.appendFileSync(logFilePath, line, 'utf-8');
  } catch {
    // ファイル書き込み失敗は無視
  }
}

export class Logger {
  constructor(private readonly tag: string) {}

  info(...args: unknown[]): void {
    console.log(`[INFO][${this.tag}]`, ...args);
    writeToFile('INFO', this.tag, format(args));
  }
  warn(...args: unknown[]): void {
    console.warn(`[WARN][${this.tag}]`, ...args);
    writeToFile('WARN', this.tag, format(args));
  }
  error(...args: unknown[]): void {
    console.error(`[ERROR][${this.tag}]`, ...args);
    writeToFile('ERROR', this.tag, format(args));
  }
  verbose(...args: unknown[]): void {
    if (currentLogLevel === 'verbose' || isDevRun()) {
      console.log(`[VERBOSE][${this.tag}]`, ...args);
      writeToFile('VERBOSE', this.tag, format(args));
    }
  }
  debug(...args: unknown[]): void {
    if (isDevRun()) {
      console.debug(`[DEBUG][${this.tag}]`, ...args);
      writeToFile('DEBUG', this.tag, format(args));
    }
  }
}

export function createLogger(tag: string): Logger {
  return new Logger(tag);
}

/**
 * ログファイルの読み出し (末尾 maxBytes バイトのみ)。
 */
export function readLogTail(maxBytes = 64 * 1024): string {
  ensureInit();
  if (!logFilePath || !fs.existsSync(logFilePath)) return '';
  try {
    const stat = fs.statSync(logFilePath);
    const start = Math.max(0, stat.size - maxBytes);
    const fd = fs.openSync(logFilePath, 'r');
    try {
      const buf = Buffer.alloc(stat.size - start);
      fs.readSync(fd, buf, 0, buf.length, start);
      return buf.toString('utf-8');
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return '';
  }
}

export function getLogFilePath(): string | null {
  ensureInit();
  return logFilePath;
}

/** ログを消す。ローテートした過去の世代も消す */
export function clearLog(): void {
  ensureInit();
  if (logFilePath) {
    const dir = path.dirname(logFilePath);
    const prefix = `${path.basename(logFilePath)}.`;
    for (const name of fs.readdirSync(dir)) {
      if (!name.startsWith(prefix) || !/^\d+$/.test(name.slice(prefix.length))) continue;
      try {
        fs.unlinkSync(path.join(dir, name));
      } catch (e) {
        console.warn('[Logger] 過去のログを消せませんでした:', name, e);
      }
    }
  }
  if (logFilePath && fs.existsSync(logFilePath)) {
    fs.writeFileSync(logFilePath, '', 'utf-8');
    // 現在の起動の目印を失わないよう書き直す
    writeSessionMarker();
  }
}
