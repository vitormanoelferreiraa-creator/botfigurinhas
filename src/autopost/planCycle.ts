/** Embaralha (Fisher–Yates) sem alterar a lista original. */
export function shuffle<T>(items: readonly T[], rng: () => number): T[] {
  const a = [...items];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [a[i], a[j]] = [a[j]!, a[i]!];
  }
  return a;
}

/**
 * Escolhe até `count` itens com a proporção `soundShare` de figurinhas com
 * som. Faltando um tipo, completa com o outro. O sorteio é sobre TODOS os
 * itens (cada tipo aparece na proporção natural); só depois os "pesados"
 * acima de `maxHeavy` são trocados por leves do mesmo tipo de som (ou saem,
 * se não houver). A ordem final é sorteada.
 */
export function planCycle<T extends { sound: boolean; heavy?: boolean }>(
  items: readonly T[],
  count: number,
  soundShare: number,
  rng: () => number = Math.random,
  maxHeavy = Infinity,
): T[] {
  const sound = shuffle(items.filter((it) => it.sound), rng);
  const mute = shuffle(items.filter((it) => !it.sound), rng);
  const chosen = sound.splice(0, Math.min(sound.length, Math.round(count * soundShare)));
  chosen.push(...mute.splice(0, count - chosen.length));
  chosen.push(...sound.splice(0, count - chosen.length));
  const left = [...sound, ...mute];
  const out: T[] = [];
  let heavy = 0;
  for (const it of chosen) {
    if (!it.heavy || heavy < maxHeavy) {
      if (it.heavy) heavy++;
      out.push(it);
      continue;
    }
    const idx = left.findIndex((x) => !x.heavy && x.sound === it.sound);
    if (idx >= 0) out.push(left.splice(idx, 1)[0]!);
  }
  return shuffle(out, rng);
}
