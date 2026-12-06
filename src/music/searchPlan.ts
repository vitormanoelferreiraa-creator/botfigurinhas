/**
 * Tentativas de busca para um pedido, da mais à menos específica. O serviço
 * executa uma por vez e PARA assim que houver um candidato confiável e
 * liberado, então a maioria dos pedidos usa só a primeira. O limite protege
 * a cota do provedor (Openverse: 1000 consultas/dia sem chave).
 *
 * Para o Openverse, a busca comum (`q`) não procura no nome do artista e
 * exige todas as palavras; a busca por campo (`title`, `creator`) aceita
 * qualquer palavra do campo. Por isso as variações são por campo, e não com
 * palavras como "official audio", que só zerariam os resultados.
 *
 *   "A - B" →  1. artista=A, título=B
 *              2. artista=B, título=A        (não presume a ordem)
 *              3. título="A B"               (nome do artista escrito diferente)
 *   texto   →  1. texto
 *              2. título=texto               ("Imagine John Lennon")
 *              3. artista=texto              (só com 2+ palavras)
 */
import type { ParsedQuery } from "./queryParser.ts";
import type { SearchAttempt } from "./types.ts";

export const MAX_SEARCH_ATTEMPTS = 3;

export function buildSearchPlan(q: ParsedQuery, max = MAX_SEARCH_ATTEMPTS): SearchAttempt[] {
  const attempts: SearchAttempt[] = [];
  if (q.parts) {
    const { left, right } = q.parts;
    attempts.push(
      { text: q.text, artist: left, title: right, label: "artista+título" },
      { text: q.text, artist: right, title: left, label: "artista+título invertidos" },
      { text: q.text, title: `${left} ${right}`, label: "só título" },
    );
  } else {
    attempts.push({ text: q.text, label: "texto" }, { text: q.text, title: q.text, label: "título" });
    if (q.text.split(/\s+/).length > 1) attempts.push({ text: q.text, artist: q.text, label: "artista" });
  }
  return attempts.slice(0, Math.max(1, max));
}
