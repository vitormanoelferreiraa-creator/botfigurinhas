/**
 * Espera `p` por no máximo `ms`. Estourado o prazo, chama `onTimeout` (ex.:
 * destruir um stream) e rejeita com o erro de `makeError`.
 *
 * A promessa original não é cancelada (o Baileys não aceita AbortSignal): ela
 * só deixa de ser esperada, e uma rejeição tardia dela é ignorada.
 */
export function withTimeout<T>(p: Promise<T>, ms: number, makeError: () => Error, onTimeout?: () => void): Promise<T> {
  if (!(ms > 0) || !Number.isFinite(ms)) return p;
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      try {
        onTimeout?.();
      } finally {
        reject(makeError());
      }
    }, ms);
  });
  p.catch(() => {});
  return Promise.race([p, deadline]).finally(() => clearTimeout(timer));
}
