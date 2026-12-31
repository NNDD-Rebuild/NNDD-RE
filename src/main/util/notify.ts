import { Notification } from 'electron';

/** クリックを待つ通知を残しておく数。これより古いものは、クリックされても何も起きない */
const MAX_KEPT = 50;

/**
 * 出した通知。参照を残さないとメモリから片付けられて、クリックが届かなくなる。
 * Windows では、時間切れの close の後も通知センターからクリックできるので、close では捨てない
 */
const kept: Notification[] = [];

/** 通知を出す */
export function showNotification(title: string, body: string, onClick?: () => void): void {
  if (!Notification.isSupported()) return;
  const n = new Notification({ title, body, silent: false });
  if (onClick) {
    kept.push(n);
    if (kept.length > MAX_KEPT) kept.shift();
    n.on('click', onClick);
  }
  n.show();
}
