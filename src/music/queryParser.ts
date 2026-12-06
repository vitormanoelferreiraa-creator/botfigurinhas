/**
 * Interpreta o pedido:
 *  - "A - B" vira duas partes, SEM presumir qual é o título: o matcher testa
 *    "Artista - Música" e "Música - Artista";
 *  - participações ("feat.", "ft.", "featuring", "part.", "participação")
 *    saem do texto e viram `featuring`;
 *  - versão pedida ("(ao vivo)", "(remix)", "acústico", "cover"...) sai do
 *    texto e vira `versions`. Entre parênteses vale qualquer versão; no fim
 *    do texto, só expressões que não costumam ser título ("ao vivo",
 *    "remix", "acústico", "instrumental", "karaokê", "cover").
 * Texto livre ("Evidências Chitãozinho") fica só como texto; o matcher exige
 * que a faixa cubra o pedido.
 */
import { detectVersions, type Version } from "./TrackMatcher.ts";

export interface ParsedQuery {
  /** Texto usado na busca (sem participação e sem versão). */
  text: string;
  /** Presentes quando o pedido veio como "A - B". */
  parts?: { left: string; right: string };
  /** Artistas convidados citados no pedido. */
  featuring?: string[];
  /** Versões pedidas (ao vivo, remix...). Vazio = original. */
  versions?: Version[];
}

const FEAT = /\s+(?:feat\.?|ft\.?|featuring|part\.?|participa[cç][aã]o(?:\s+especial)?(?:\s+de)?)\s+(.+)$/i;
/** Trecho que é só a versão ("ao vivo", "(remix)"). */
const ONLY_VERSION = /^\s*[([]?\s*(ao vivo|en vivo|live|remix|ac[uú]stico|acoustic|unplugged|instrumental|karaok[eê]|cover)\s*[)\]]?\s*$/i;
const TRAILING_VERSION = /\s+(?:-\s+)?(ao vivo|en vivo|remix|ac[uú]stico|acoustic|unplugged|instrumental|karaok[eê]|cover)\s*$/i;

/** Tira participação e versão de um trecho; devolve o que foi encontrado. */
function clean(segment: string): { text: string; featuring: string[]; versions: Version[] } {
  let text = segment;
  const versions: Version[] = [];
  const featuring: string[] = [];
  // Parênteses/colchetes: versão ou participação.
  text = text.replace(/[([]([^)\]]*)[)\]]/g, (whole, inner: string) => {
    const v = detectVersions(inner);
    if (v.length) {
      versions.push(...v);
      return " ";
    }
    const f = /^(?:feat\.?|ft\.?|featuring|part\.?|com)\s+(.+)$/i.exec(inner.trim());
    if (f?.[1]) {
      featuring.push(f[1].trim());
      return " ";
    }
    return whole;
  });
  const f = FEAT.exec(text);
  if (f?.[1]) {
    featuring.push(f[1].trim());
    text = text.slice(0, f.index);
  }
  for (let m = TRAILING_VERSION.exec(text); m && text.trim().split(/\s+/).length > 1; m = TRAILING_VERSION.exec(text)) {
    versions.push(...detectVersions(m[1]));
    text = text.slice(0, m.index);
  }
  return { text: text.replace(/\s+/g, " ").trim(), featuring, versions };
}

export function parseQuery(query: string): ParsedQuery {
  const raw = query.replace(/\s+/g, " ").trim();
  const m = /\s[-–—]\s/.exec(raw);
  const featuring: string[] = [];
  const versions: Version[] = [];
  const take = (s: string) => {
    const c = clean(s);
    featuring.push(...c.featuring);
    versions.push(...c.versions);
    return c.text;
  };
  let out: ParsedQuery;
  const sideRaw: [string, string] | undefined = m ? [raw.slice(0, m.index), raw.slice(m.index + m[0].length)] : undefined;
  // "Música - ao vivo": o lado depois do traço é só a versão.
  if (sideRaw && ONLY_VERSION.test(sideRaw[1])) {
    out = { text: take(`${sideRaw[0]} (${sideRaw[1]})`) };
  } else if (sideRaw) {
    const left = take(sideRaw[0]);
    const right = take(sideRaw[1]);
    out = left && right ? { text: `${left} ${right}`, parts: { left, right } } : { text: `${left} ${right}`.trim() };
  } else {
    out = { text: take(raw) };
  }
  if (!out.text) out.text = raw;
  const uniqueVersions = [...new Set(versions)];
  return { ...out, ...(featuring.length ? { featuring } : {}), ...(uniqueVersions.length ? { versions: uniqueVersions } : {}) };
}
