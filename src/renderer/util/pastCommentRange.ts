/** 過去コメントの日時の指定 (date: YYYY-MM-DD, time: HH:mm) を Unix 秒にする。空にした欄は補う */
const toUnixSec = (date: string, time: string): number => {
  const ms = new Date(`${date}T${time}`).getTime();
  return Number.isNaN(ms) ? NaN : Math.floor(ms / 1000);
};

/** この日時まで。日付が空なら今、時刻が空ならその日の終わりまで */
export function pastUntilUnixSec(date: string, time: string): number {
  const now = Math.floor(Date.now() / 1000);
  return date ? toUnixSec(date, time || '23:59') || now : now;
}

/** この日時から。日付が空なら 0 (指定なし)、時刻が空ならその日の始めから */
export function pastFromUnixSec(date: string, time: string): number {
  return date ? toUnixSec(date, time || '00:00') || 0 : 0;
}
