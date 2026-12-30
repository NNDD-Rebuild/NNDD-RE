/** 要素を from から to の位置へ移した、新しい配列を返す */
export function moveInList<T>(list: readonly T[], from: number, to: number): T[] {
  const next = [...list];
  const [moving] = next.splice(from, 1);
  next.splice(to, 0, moving);
  return next;
}

/** 無作為に並べ替えた、新しい配列を返す */
export function shuffleList<T>(list: readonly T[]): T[] {
  const next = [...list];
  for (let i = next.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [next[i], next[j]] = [next[j], next[i]];
  }
  return next;
}
