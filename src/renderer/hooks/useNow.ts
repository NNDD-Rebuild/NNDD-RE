import { useEffect, useState } from 'react';

/** 現在時刻 (unix ms)。1 秒ごとに更新するので、時刻を表示する小さな部品の中だけで使う */
export function useNow(): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(t);
  }, []);
  return now;
}
