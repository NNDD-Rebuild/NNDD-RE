import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { watchUrl } from '@shared/utils/nicoUrl';
import { NicoContext } from '../NicoContext';
import { getConfigStore } from '../../config/ConfigStore';
import { BinaryInstaller } from '../../util/BinaryInstaller';
import { createLogger } from '../../util/Logger';

const log = createLogger('YtDlpDownloader');

export interface YtDlpDownloadOptions {
  outputPath: string;
  /** 中間ファイルを置く専用フォルダ。終わったら呼び出し側で消す */
  tempDir: string;
  onProgress?: (percent: number, speed: string, eta: string) => void;
  signal?: AbortSignal;
}

/** プロセスを、起動した子プロセス (ffmpeg など) ごと止める */
function killTree(proc: ChildProcess): void {
  if (process.platform === 'win32' && proc.pid) {
    spawn('taskkill', ['/PID', String(proc.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' })
      .on('error', () => proc.kill());
  } else {
    proc.kill('SIGTERM');
  }
}

export class YtDlpDownloader {
  static findExe(): string {
    const configured = getConfigStore().get('ytDlpPath');
    if (configured && fs.existsSync(configured)) return configured;
    const local = BinaryInstaller.ytDlpLocalPath();
    if (fs.existsSync(local)) return local;
    return 'yt-dlp';
  }

  static async download(videoId: string, opts: YtDlpDownloadOptions): Promise<void> {
    const exePath = this.findExe();
    const cookieStore = NicoContext.get().cookieStore;

    const netscape = await cookieStore.exportNetscape();
    // ログイン情報なので、このユーザーだけが読める専用のフォルダに置く
    const cookiesDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nndd-cookies-'));
    const cookiesPath = path.join(cookiesDir, 'cookies.txt');

    // 書きかけを保存先に残さず、保存済みの動画も成功するまで残すため、一時フォルダへ保存してから置き換える
    const workDir = path.join(opts.tempDir, 'yt-dlp');
    const workName = 'video.mp4';
    const workPath = path.join(workDir, workName);
    const partPath = `${opts.outputPath}.part`;
    try {
      fs.writeFileSync(cookiesPath, netscape, { mode: 0o600 });
      fs.mkdirSync(path.dirname(opts.outputPath), { recursive: true });
      // 前回の残りがあると「ダウンロード済み」とみなされる
      await fs.promises.rm(workDir, { recursive: true, force: true });
      fs.mkdirSync(workDir, { recursive: true });

      const url = watchUrl(videoId);
      const args = [
        '--cookies', cookiesPath,
        // 出力先はテンプレートとして解釈される。パスに含まれる % や $ が置き換わらないよう、作業フォルダからの名前だけを渡す
        '--output', workName,
        '--format', 'bestvideo[ext=mp4]+bestaudio[ext=m4a]/bestvideo+bestaudio/best',
        '--merge-output-format', 'mp4',
        '--no-playlist',
        '--newline',
        '--no-part',
        '--no-warnings',
      ];

      const rateLimitMbps = getConfigStore().get('downloadRateLimitMbps') ?? 0;
      if (rateLimitMbps > 0) {
        // yt-dlp の --limit-rate はバイト/秒。Mbps → バイト/秒 (÷8)
        args.push('--limit-rate', `${Math.round((rateLimitMbps * 1_000_000) / 8)}`);
      }
      // 設定や自動インストールの ffmpeg は PATH に無いので、場所を渡す
      const ffmpegPath = BinaryInstaller.findFfmpeg();
      if (path.isAbsolute(ffmpegPath)) args.push('--ffmpeg-location', ffmpegPath);
      args.push(url);

      log.info('yt-dlp start:', exePath, url);
      log.verbose('yt-dlp args:', args.join(' '));

      // video/audio 別フェーズで 0→50→100 にマッピングする
      let phase = 0; // 0=video, 1=audio
      let lastVideoPercent = 0;

      await new Promise<void>((resolve, reject) => {
        const proc = spawn(exePath, args, { windowsHide: true, cwd: workDir });

        // 止めたあと、プロセスの終了 (close) を待ってから戻る。待たずに再開すると同じファイルへ同時に書いてしまう
        const onAbort = (): void => killTree(proc);
        opts.signal?.addEventListener('abort', onAbort, { once: true });
        if (opts.signal?.aborted) onAbort();

        proc.stdout.on('data', (data: Buffer) => {
          const text = data.toString();
          for (const line of text.split('\n')) {
            // フェーズ判定: yt-dlp は video→audio の順でダウンロードする
            if (line.includes('[download] Destination:') && phase === 0 && lastVideoPercent >= 99) {
              phase = 1;
            }
            const m = line.match(/\[download\]\s+([\d.]+)%(?:.*?at\s+([\S]+))?(?:.*?ETA\s+(\S+))?/);
            if (m) {
              const pct = parseFloat(m[1]);
              const speed = m[2] ?? '';
              // 始めのうちは、残り時間が分からず Unknown になる
              const eta = m[3] && m[3] !== 'Unknown' ? m[3] : '';
              if (phase === 0) {
                lastVideoPercent = pct;
                opts.onProgress?.(pct / 2, speed, eta);
              } else {
                opts.onProgress?.(50 + pct / 2, speed, eta);
              }
            }
          }
        });

        proc.stderr.on('data', (data: Buffer) => {
          log.warn('yt-dlp stderr:', data.toString().trim());
        });

        proc.on('error', (err) => {
          opts.signal?.removeEventListener('abort', onAbort);
          reject(new Error(`yt-dlp を起動できませんでした: ${err.message}`));
        });

        proc.on('close', (code) => {
          opts.signal?.removeEventListener('abort', onAbort);
          if (opts.signal?.aborted) {
            reject(new Error('ダウンロードがキャンセルされました'));
          } else if (code === 0) {
            resolve();
          } else {
            reject(new Error(`yt-dlp でダウンロードできませんでした。yt-dlp が古い場合は、設定から更新してください (終了コード ${code ?? '不明'})`));
          }
        });
      });
      await fs.promises.copyFile(workPath, partPath);
      await fs.promises.rename(partPath, opts.outputPath);
      opts.onProgress?.(100, '', '');
    } catch (e) {
      await fs.promises.rm(partPath, { force: true }).catch(() => {});
      throw e;
    } finally {
      await fs.promises
        .rm(cookiesDir, { recursive: true, force: true })
        .catch((e) => log.warn('cookie file cleanup failed:', e));
    }
  }
}
