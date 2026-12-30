import { BrowserWindow } from 'electron';
import { getConfigStore } from '../config/ConfigStore';

export interface PickerAccount {
  id: string;
  nickname: string;
}

export interface PickerResult {
  accountId: string;
  /** 「次回から確認しない」にチェックした */
  allowAlways: boolean;
}

/** フォームの送信先。実際には開かず、will-navigate で止めて内容だけを読む */
const SUBMIT_URL = 'https://handoff.invalid/submit';

function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}

function buildHtml(accounts: PickerAccount[], askAlways: boolean, light: boolean): string {
  const label = (a: PickerAccount): string => escapeHtml(`${a.nickname} (${a.id})`);
  const account =
    accounts.length === 1
      ? `<input type="hidden" name="account" value="${escapeHtml(accounts[0].id)}"><p class="one">${label(accounts[0])}</p>`
      : `<select name="account" autofocus>${accounts
          .map((a) => `<option value="${escapeHtml(a.id)}">${label(a)}</option>`)
          .join('')}</select>`;
  const always = askAlways
    ? `<label><input type="checkbox" name="always" value="1"><span>次回から確認しない
<small>設定「NNDD-REの関連アプリに認証情報を渡す」をONにします。TV版にも渡せるようになり、内蔵HTTPサーバーをLANに公開している間は、同じネットワーク内の機器もログイン情報を取得できます。</small></span></label>`
    : '';
  const colors = light
    ? '--bg:#f0f0f0;--panel:#fff;--border:#d0d0d0;--text:#202020;--sub:#606060;color-scheme:light'
    : '--bg:#1e1e1e;--panel:#2a2a2a;--border:#3a3a3a;--text:#e0e0e0;--sub:#a0a0a0;color-scheme:dark';
  return `<!doctype html><html lang="ja"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
<title>NNDD-RE</title><style>
:root{${colors}}
*{box-sizing:border-box}
body{margin:0;padding:18px 20px;background:var(--bg);color:var(--text);font:13px/1.6 "Yu Gothic UI","Meiryo","Hiragino Sans","Noto Sans CJK JP",sans-serif}
h1{margin:0 0 4px;font-size:15px}
p{margin:0 0 12px;color:var(--sub)}
select,.one{display:block;width:100%;margin:0 0 14px;padding:7px 8px;font:inherit;font-size:14px;color:var(--text);background:var(--panel);border:1px solid var(--border);border-radius:4px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
label{display:flex;gap:8px;align-items:flex-start}
label input{margin:4px 0 0}
small{display:block;color:var(--sub);font-size:11px}
footer{display:flex;justify-content:flex-end;gap:8px;margin-top:16px}
button{min-width:96px;padding:6px 14px;font:inherit;color:var(--text);background:var(--panel);border:1px solid var(--border);border-radius:4px;cursor:pointer}
button.primary{color:#fff;background:#e94e1b;border-color:#e94e1b}
:focus-visible{outline:2px solid #e94e1b;outline-offset:2px}
</style></head><body><form action="${SUBMIT_URL}" method="get">
<h1>NNDD にログイン情報を渡しますか？</h1>
<p>このPCで開いている NNDD のログイン画面から要求されています。</p>
${account}${always}
<footer><button class="primary" name="action" value="send"${accounts.length === 1 ? ' autofocus' : ''}>渡す</button><button name="action" value="cancel">キャンセル</button></footer>
</form></body></html>`;
}

/**
 * NNDD へ渡すアカウントを選んでもらう。複数あればプルダウンで選ぶ。先頭が最初に選ばれている。
 * 画面やライブラリを始めていない状態 (受け渡しだけの起動) でも使うため、レンダラーや IPC に頼らず単独で動かす。
 * やめたときは null
 */
export function pickHandoffAccount(accounts: PickerAccount[], askAlways: boolean): Promise<PickerResult | null> {
  return new Promise((resolve, reject) => {
    const light = getConfigStore().get('ui').theme === 'light';
    const win = new BrowserWindow({
      width: 440,
      height: askAlways ? 316 : 236,
      useContentSize: true,
      resizable: false,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      // NNDD の後ろに隠れると、要求に気付けない
      alwaysOnTop: true,
      show: false,
      autoHideMenuBar: true,
      title: 'NNDD-RE',
      backgroundColor: light ? '#f0f0f0' : '#1e1e1e',
      webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, javascript: false }
    });
    let result: PickerResult | null = null;
    // イベントの処理中に壊さないよう、閉じるのは処理が戻ってから行う
    const closeLater = (): void => {
      setImmediate(() => {
        if (!win.isDestroyed()) win.close();
      });
    };

    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    win.webContents.on('will-navigate', (details) => {
      details.preventDefault();
      if (!details.url.startsWith(`${SUBMIT_URL}?`)) return;
      const params = new URL(details.url).searchParams;
      const accountId = params.get('account');
      if (params.get('action') === 'send' && accountId && accounts.some((a) => a.id === accountId)) {
        result = { accountId, allowAlways: params.get('always') === '1' };
      }
      closeLater();
    });
    win.webContents.on('before-input-event', (_e, input) => {
      if (input.type === 'keyDown' && input.key === 'Escape') closeLater();
    });
    win.once('ready-to-show', () => {
      win.show();
      win.focus();
    });
    win.once('closed', () => resolve(result));

    win
      .loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(buildHtml(accounts, askAlways, light))}`)
      .catch((e) => {
        reject(e);
        closeLater();
      });
  });
}
