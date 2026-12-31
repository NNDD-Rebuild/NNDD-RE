import { BrowserWindow } from 'electron';
import path from 'node:path';
import { is } from '@electron-toolkit/utils';
import { IpcChannel } from '@shared/types';
import { createLogger } from '../util/Logger';
import { guardWindowNavigation } from '../util/ExternalLinkOpener';
import { forwardRendererConsole } from '../util/RendererConsole';
import { getConfigStore } from '../config/ConfigStore';
import { revealWindow } from '../util/windowBounds';

const log = createLogger('CommentXmlWindowManager');

/**
 * コメントファイル (XML) の中身をそのまま一覧で見るウィンドウ。1つだけ開き、別のファイルを開いたら使い回す。
 * 元: 本家の CommentXmlViewer
 */
export class CommentXmlWindowManager {
  private static instance: CommentXmlWindowManager | null = null;
  static get(): CommentXmlWindowManager {
    if (!this.instance) this.instance = new CommentXmlWindowManager();
    return this.instance;
  }

  private win: BrowserWindow | null = null;
  /** 最後に開くよう指定されたファイル。画面は準備ができたときに取りに来る (COMMENT_XML_CURRENT) */
  private filePath: string | null = null;

  get currentFile(): string | null {
    return this.filePath;
  }

  open(filePath: string): void {
    this.filePath = filePath;
    if (this.win && !this.win.isDestroyed()) {
      this.win.webContents.send(IpcChannel.COMMENT_XML_SHOW, filePath);
      revealWindow(this.win);
      return;
    }

    const win = new BrowserWindow({
      width: 1200,
      height: 700,
      minWidth: 480,
      minHeight: 320,
      autoHideMenuBar: true,
      backgroundColor: getConfigStore().get('ui').theme === 'light' ? '#f0f0f0' : '#1e1e1e',
      title: 'コメントファイルの表示',
      show: false,
      webPreferences: {
        preload: path.join(__dirname, '../preload/index.js'),
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false
      }
    });
    guardWindowNavigation(win);
    forwardRendererConsole(win.webContents, log, 'comment-xml-renderer');
    win.once('ready-to-show', () => win.show());
    win.on('closed', () => {
      this.win = null;
    });

    if (is.dev && process.env['ELECTRON_RENDERER_URL']) {
      void win.loadURL(`${process.env['ELECTRON_RENDERER_URL']}/comment-xml.html`);
    } else {
      void win.loadFile(path.join(__dirname, '../renderer/comment-xml.html'));
    }
    this.win = win;
  }
}
