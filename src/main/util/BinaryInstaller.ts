import { exec, execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { promisify } from 'node:util';

const execAsync = promisify(exec);
const execFileAsync = promisify(execFile);
import fs from 'node:fs';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import { pipeline } from 'node:stream';
import { app } from 'electron';
import { getConfigStore } from '../config/ConfigStore';
import { createLogger } from './Logger';

const log = createLogger('BinaryInstaller');

/** ダウンロードした圧縮ファイルの展開を待つ時間の上限 */
const EXTRACT_TIMEOUT_MS = 120_000;

export interface BinaryStatus {
  found: boolean;
  path: string | null;
  version: string | null;
}

export class BinaryInstaller {
  static binDir(): string {
    return path.join(app.getPath('userData'), 'bin');
  }

  static ytDlpLocalPath(): string {
    const name = process.platform === 'win32' ? 'yt-dlp.exe' : 'yt-dlp';
    return path.join(this.binDir(), name);
  }

  static ffmpegLocalPath(): string {
    const name = process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg';
    return path.join(this.binDir(), name);
  }

  static async checkWinget(): Promise<boolean> {
    if (process.platform !== 'win32') return false;
    try {
      await execAsync('winget --version', { timeout: 5000 });
      return true;
    } catch {
      return false;
    }
  }

  /** FFmpegManager / StreamProtocol から同期で呼ぶ用 */
  static findFfmpeg(): string {
    const configured = getConfigStore().get('ffmpegPath');
    if (configured && fs.existsSync(configured)) return configured;
    const local = this.ffmpegLocalPath();
    if (fs.existsSync(local)) return local;
    return 'ffmpeg';
  }

  static async checkYtDlp(): Promise<BinaryStatus> {
    const configured = getConfigStore().get('ytDlpPath');
    if (configured && fs.existsSync(configured)) {
      return { found: true, path: configured, version: await getVersion(configured) };
    }
    const local = this.ytDlpLocalPath();
    if (fs.existsSync(local)) {
      return { found: true, path: local, version: await getVersion(local) };
    }
    try {
      await execAsync('yt-dlp --version', { timeout: 5000 });
      return { found: true, path: 'yt-dlp', version: await getVersion('yt-dlp') };
    } catch {
      return { found: false, path: null, version: null };
    }
  }

  static async checkFfmpeg(): Promise<BinaryStatus> {
    const configured = getConfigStore().get('ffmpegPath');
    if (configured && fs.existsSync(configured)) {
      return { found: true, path: configured, version: await getFfmpegVersion(configured) };
    }
    const local = this.ffmpegLocalPath();
    if (fs.existsSync(local)) {
      return { found: true, path: local, version: await getFfmpegVersion(local) };
    }
    try {
      await execAsync('ffmpeg -version', { timeout: 5000 });
      return { found: true, path: 'ffmpeg', version: await getFfmpegVersion('ffmpeg') };
    } catch {
      return { found: false, path: null, version: null };
    }
  }

  /** macOS はアーカイブ提供なし */
  static canAutoInstallFfmpeg(): boolean {
    return process.platform === 'win32' || process.platform === 'linux';
  }

  /**
   * yt-dlp のインストール/更新。
   * - 既存: `yt-dlp --update`
   * - 未インストール + winget: `winget install yt-dlp.yt-dlp`
   * - それ以外: GitHub releases からバイナリDL
   */
  static async installYtDlp(
    isUpdate: boolean,
    onProgress: (pct: number) => void,
    signal?: AbortSignal
  ): Promise<void> {
    if (isUpdate) {
      log.info('yt-dlp --update');
      const exePath = (await this.checkYtDlp()).path ?? 'yt-dlp';
      await runCommand(exePath, ['--update'], onProgress, signal);
      return;
    }
    if (await this.checkWinget()) {
      log.info('winget install yt-dlp.yt-dlp');
      await runWinget(['install', '--id', 'yt-dlp.yt-dlp', '-e', '--accept-package-agreements', '--accept-source-agreements'], onProgress, signal);
      return;
    }
    await this.downloadYtDlp(onProgress, signal);
  }

  /**
   * ffmpeg スイートのインストール/更新。
   * - winget: `winget install Gyan.FFmpeg` / `winget upgrade Gyan.FFmpeg` (更新は PATH 上の ffmpeg を使っているときだけ)
   * - それ以外: yt-dlp/FFmpeg-Builds アーカイブDL
   */
  static async installFfmpegSuite(
    isUpdate: boolean,
    onProgress: (pct: number) => void,
    signal?: AbortSignal
  ): Promise<void> {
    // 更新は、今使っている ffmpeg の入れ方に合わせる
    const current = isUpdate ? this.findFfmpeg() : null;
    if (current && path.isAbsolute(current) && current !== this.ffmpegLocalPath()) {
      throw new Error(`指定された場所の ffmpeg はここから更新できません。入手元で更新してください: ${current}`);
    }
    if (current !== this.ffmpegLocalPath() && (await this.checkWinget())) {
      const subCmd = isUpdate ? 'upgrade' : 'install';
      log.info(`winget ${subCmd} Gyan.FFmpeg`);
      await runWinget([subCmd, '--id', 'Gyan.FFmpeg', '-e', '--accept-package-agreements', '--accept-source-agreements'], onProgress, signal);
      return;
    }
    await this.downloadFfmpegSuite(onProgress, signal);
  }

  private static async downloadYtDlp(
    onProgress: (pct: number) => void,
    signal?: AbortSignal
  ): Promise<void> {
    const binDir = this.binDir();
    if (!fs.existsSync(binDir)) fs.mkdirSync(binDir, { recursive: true });

    const platform = process.platform;
    const remoteName = platform === 'win32' ? 'yt-dlp.exe'
      : platform === 'darwin' ? 'yt-dlp_macos'
      : 'yt-dlp_linux';
    const releaseBase = 'https://github.com/yt-dlp/yt-dlp/releases/latest/download';
    const url = `${releaseBase}/${remoteName}`;
    const destPath = this.ytDlpLocalPath();

    const expectedSha256 = await fetchExpectedSha256(`${releaseBase}/SHA2-256SUMS`, remoteName, signal);
    log.verbose(`Downloading yt-dlp from ${url}`);
    await downloadFile(url, destPath, onProgress, signal, expectedSha256);
    if (platform !== 'win32') fs.chmodSync(destPath, 0o755);
    log.info('yt-dlp download complete:', destPath);
  }

  private static async downloadFfmpegSuite(
    onProgress: (pct: number) => void,
    signal?: AbortSignal
  ): Promise<void> {
    const platform = process.platform;
    if (platform === 'darwin') {
      throw new Error('macOS は brew install ffmpeg でインストールしてください');
    }

    const binDir = this.binDir();
    if (!fs.existsSync(binDir)) fs.mkdirSync(binDir, { recursive: true });

    const tmpDir = path.join(os.tmpdir(), `nndd-ffmpeg-${Date.now()}`);
    fs.mkdirSync(tmpDir, { recursive: true });

    try {
      let archiveName: string;
      if (platform === 'win32') {
        archiveName = 'ffmpeg-master-latest-win64-gpl.zip';
      } else {
        const arch = process.arch === 'arm64' ? 'linuxarm64' : 'linux64';
        archiveName = `ffmpeg-master-latest-${arch}-gpl.tar.xz`;
      }

      const archivePath = path.join(tmpDir, archiveName);
      const releaseBase = 'https://github.com/yt-dlp/FFmpeg-Builds/releases/download/latest';
      const url = `${releaseBase}/${archiveName}`;

      const expectedSha256 = await fetchExpectedSha256(`${releaseBase}/checksums.sha256`, archiveName, signal);
      log.verbose(`Downloading ffmpeg from ${url}`);
      await downloadFile(url, archivePath, onProgress, signal, expectedSha256);

      // 展開には時間がかかるので、終わるまでアプリ全体を止めないよう非同期で動かす
      if (platform === 'win32') {
        // -Command は後続の引数を連結してスクリプトとして解釈するため、引数配列にしてもパス中の ' や " が構文になる。
        // パスはスクリプトに埋め込まず環境変数で渡す
        await execFileAsync(
          'powershell.exe',
          [
            '-NoProfile',
            '-NonInteractive',
            '-Command',
            'Expand-Archive -LiteralPath $env:NNDD_ARCHIVE_PATH -DestinationPath $env:NNDD_EXTRACT_DIR -Force'
          ],
          {
            timeout: EXTRACT_TIMEOUT_MS,
            signal,
            windowsHide: true,
            env: { ...process.env, NNDD_ARCHIVE_PATH: archivePath, NNDD_EXTRACT_DIR: tmpDir }
          }
        );
      } else {
        await execFileAsync('tar', ['-xf', archivePath, '-C', tmpDir], { timeout: EXTRACT_TIMEOUT_MS, signal });
      }

      const innerDir = archiveName.replace('.zip', '').replace('.tar.xz', '');
      const extractedBinDir = path.join(tmpDir, innerDir, 'bin');
      const ext = platform === 'win32' ? '.exe' : '';

      const ffmpegSrc = path.join(extractedBinDir, `ffmpeg${ext}`);
      const ffmpegDest = this.ffmpegLocalPath();
      await fs.promises.copyFile(ffmpegSrc, ffmpegDest);
      if (platform !== 'win32') fs.chmodSync(ffmpegDest, 0o755);

      log.info('ffmpeg download complete:', ffmpegDest);
    } finally {
      await fs.promises.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    }
  }
}

async function getVersion(exePath: string): Promise<string | null> {
  try {
    const quoted = exePath.includes(' ') ? `"${exePath}"` : exePath;
    const { stdout } = await execAsync(`${quoted} --version`, { timeout: 5000 });
    return stdout.trim().split('\n')[0] ?? null;
  } catch {
    return null;
  }
}

function getFfmpegVersion(exePath: string): Promise<string | null> {
  return new Promise((resolve) => {
    const proc = spawn(exePath, ['-version'], { windowsHide: true });
    let out = '';
    proc.stdout?.on('data', (d: Buffer) => { out += d.toString(); });
    proc.stderr?.on('data', (d: Buffer) => { out += d.toString(); });
    const timer = setTimeout(() => { proc.kill(); resolve(null); }, 5000);
    proc.on('close', () => {
      clearTimeout(timer);
      const first = out.trim().split('\n')[0] ?? '';
      const m = first.match(/\bversion\s+(\S+)/);
      resolve(m ? m[1] : null);
    });
    proc.on('error', () => { clearTimeout(timer); resolve(null); });
  });
}

/** 更新が無い (すでに最新) ときの winget の終了コード: APPINSTALLER_CLI_ERROR_UPDATE_NOT_APPLICABLE */
const WINGET_UPDATE_NOT_APPLICABLE = 0x8a15002b;
/** 対象が見つからないときの winget の終了コード: APPINSTALLER_CLI_ERROR_NO_APPLICATIONS_FOUND */
const WINGET_NO_APPLICATIONS_FOUND = 0x8a150014;

async function runWinget(args: string[], onProgress: (pct: number) => void, signal?: AbortSignal): Promise<void> {
  try {
    await runCommand('winget', args, onProgress, signal);
  } catch (e) {
    const code = e instanceof CommandError ? e.exitCode >>> 0 : null;
    if (code === WINGET_NO_APPLICATIONS_FOUND) {
      throw new Error('winget で入れたものではないため、ここから更新できません。入手元で更新してください');
    }
    if (code !== WINGET_UPDATE_NOT_APPLICABLE) throw e;
    log.info('winget: already up to date');
    onProgress(1);
  }
  await refreshUserPath();
}

/** winget が追加した PATH は起動中のアプリに届かないので、レジストリから読んで足す (再起動しなくても見つかるように) */
async function refreshUserPath(): Promise<void> {
  try {
    const { stdout } = await execAsync('reg query HKCU\\Environment /v Path', { timeout: 5000, windowsHide: true });
    const value = stdout.match(/\sPath\s+REG_(?:EXPAND_)?SZ\s+(.*)/i)?.[1].trim() ?? '';
    const current = (process.env.PATH ?? '').split(';');
    const known = new Set(current.map((p) => p.toLowerCase()));
    const added = value
      .split(';')
      .map((p) => p.trim().replace(/%([^%]+)%/g, (raw, name: string) => process.env[name] ?? raw))
      .filter((p) => p && !known.has(p.toLowerCase()));
    if (added.length > 0) process.env.PATH = [...current, ...added].join(';');
  } catch (e) {
    log.warn('user PATH refresh failed:', e);
  }
}

class CommandError extends Error {
  constructor(cmd: string, readonly exitCode: number) {
    super(`${cmd} の実行に失敗しました (終了コード ${exitCode})`);
  }
}

/** コマンドを spawn して完了を待つ。進捗は indeterminate (0.1 → 1.0 on done) */
function runCommand(
  cmd: string,
  args: string[],
  onProgress: (pct: number) => void,
  signal?: AbortSignal
): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(new Error('aborted')); return; }

    onProgress(0.1);
    const proc = spawn(cmd, args, { windowsHide: true });

    proc.stdout?.on('data', (d: Buffer) => log.verbose(`[${cmd}] ${d.toString().trim()}`));
    proc.stderr?.on('data', (d: Buffer) => log.verbose(`[${cmd}] stderr: ${d.toString().trim()}`));

    proc.on('error', (e) => reject(new Error(`${cmd} を起動できませんでした: ${e.message}`)));
    proc.on('close', (code) => {
      if (code === 0 || code === null) {
        onProgress(1.0);
        resolve();
      } else {
        reject(new CommandError(cmd, code));
      }
    });

    signal?.addEventListener('abort', () => {
      try { proc.kill(); } catch { /* ignore */ }
      reject(new Error('aborted'));
    }, { once: true });
  });
}

/**
 * 配布元のチェックサム一覧 (`<sha256>  <ファイル名>` 形式) から対象ファイルのハッシュを引く。
 * 一覧が取れない・該当行がないときは null を返し、検証なしでインストールを続ける
 * (一覧だけ一時的に取れない程度でインストール全体を止めないため)。
 */
async function fetchExpectedSha256(sumsUrl: string, fileName: string, signal?: AbortSignal): Promise<string | null> {
  try {
    const text = await fetchText(sumsUrl, signal);
    for (const line of text.split(/\r?\n/)) {
      const m = line.trim().match(/^([0-9a-fA-F]{64})\s+\*?(.+)$/);
      if (m && m[2].trim() === fileName) return m[1].toLowerCase();
    }
    log.warn(`checksum for ${fileName} not found in ${sumsUrl}, skip verification`);
  } catch (e) {
    if (signal?.aborted) return null;
    log.warn(`checksum list fetch failed (${sumsUrl}), skip verification:`, e);
  }
  return null;
}

function fetchText(url: string, signal?: AbortSignal, redirectCount = 0): Promise<string> {
  return new Promise((resolve, reject) => {
    if (redirectCount > 10) { reject(new Error('Too many redirects')); return; }
    const req = https.get(url, { signal }, (res) => {
      const status = res.statusCode ?? 0;
      if (status === 301 || status === 302 || status === 307 || status === 308) {
        res.resume();
        const location = res.headers['location'];
        if (!location) { reject(new Error('Redirect without location')); return; }
        fetchText(new URL(location, url).toString(), signal, redirectCount + 1).then(resolve, reject);
        return;
      }
      if (status !== 200) { res.resume(); reject(new Error(`HTTP ${status}`)); return; }
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (chunk: string) => { body += chunk; });
      res.on('end', () => resolve(body));
      res.on('error', reject);
    });
    req.setTimeout(15000, () => req.destroy(new Error('timeout')));
    req.on('error', reject);
  });
}

/** expectedSha256 を渡すと、保存先へ置く前にハッシュを照合し、不一致なら破棄して失敗にする */
export function downloadFile(
  url: string,
  destPath: string,
  onProgress: (pct: number) => void,
  signal?: AbortSignal,
  expectedSha256: string | null = null
): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(new Error('aborted')); return; }

    const doRequest = (reqUrl: string, redirectCount = 0): void => {
      if (redirectCount > 10) { reject(new Error('Too many redirects')); return; }
      // https 以外へのリダイレクトは拒否する (https.get が同期例外を投げて Promise が解決しなくなるのも防ぐ)
      let target: URL;
      try {
        target = new URL(reqUrl);
      } catch {
        reject(new Error(`Invalid URL: ${reqUrl}`));
        return;
      }
      if (target.protocol !== 'https:') { reject(new Error(`Refusing non-https URL: ${reqUrl}`)); return; }

      const req = https.get(target, (res) => {
        if (res.statusCode === 301 || res.statusCode === 302 || res.statusCode === 307 || res.statusCode === 308) {
          const location = res.headers['location'];
          if (!location) { reject(new Error('Redirect without location')); return; }
          res.resume();
          doRequest(new URL(location, target).toString(), redirectCount + 1);
          return;
        }
        if (res.statusCode !== 200) {
          reject(new Error(`HTTP ${res.statusCode}`));
          return;
        }

        const total = parseInt(res.headers['content-length'] ?? '0', 10);
        let received = 0;
        const tmpPath = `${destPath}.tmp`;
        const fileStream = fs.createWriteStream(tmpPath);
        const hash = createHash('sha256');

        res.on('data', (chunk: Buffer) => {
          received += chunk.length;
          hash.update(chunk);
          if (total > 0) onProgress(received / total);
        });

        // pipe だけでは通信が途中で切れても終わりが分からず、待ち続けてしまう
        pipeline(res, fileStream, (err) => {
          try {
            if (err) throw err;
            if (total > 0 && received !== total) throw new Error(`ダウンロードが途中で終わりました (${received}/${total})`);
            if (expectedSha256) {
              const actual = hash.digest('hex');
              if (actual !== expectedSha256) {
                throw new Error(`ダウンロードしたファイルが壊れているか、配布元のものと一致しません。もう一度試してください (${path.basename(destPath)})`);
              }
              log.info(`sha256 verified: ${path.basename(destPath)}`);
            }
            if (fs.existsSync(destPath)) fs.unlinkSync(destPath);
            fs.renameSync(tmpPath, destPath);
            resolve();
          } catch (e) {
            try { fs.unlinkSync(tmpPath); } catch { /* 無ければ何もしない */ }
            reject(e);
          }
        });
      });

      req.setTimeout(30_000, () => req.destroy(new Error('通信が途切れたため中止しました')));
      req.on('error', reject);

      signal?.addEventListener('abort', () => {
        req.destroy();
        try { fs.unlinkSync(`${destPath}.tmp`); } catch { /* ignore */ }
        reject(new Error('aborted'));
      }, { once: true });
    };

    doRequest(url);
  });
}
