/**
 * Comando de música por SUFIXO: "NOME DA MÚSICA.msc" (sem diferenciar
 * maiúsculas). Espaço antes do sufixo é opcional: "Evidências.msc" e
 * "Evidências .msc" valem. Só o sufixo ("" + ".msc") pede a ajuda.
 *
 * Link direto: ".msc https://site/musica.mp3" (prefixo, só para links) ou
 * "https://site/musica.mp3 .msc".
 */
export const DEFAULT_MUSIC_SUFFIX = ".msc";
export const MAX_QUERY_LENGTH = 100;
export const MAX_URL_LENGTH = 2048;

/** O pedido inteiro é um link http(s)? Devolve o link; senão undefined. */
export function directUrlOf(query: string): string | undefined {
  return /^https?:\/\/\S+$/i.test(query) ? query : undefined;
}

export type MusicCommand = { matched: false } | { matched: true; query: string };

export function parseMusicCommand(text: string | undefined, suffix = DEFAULT_MUSIC_SUFFIX): MusicCommand {
  if (!text || !suffix) return { matched: false };
  const t = text.trim();
  // Prefixo: só quando o resto é um link.
  if (t.slice(0, suffix.length).toLowerCase() === suffix.toLowerCase() && /\s/.test(t.charAt(suffix.length))) {
    const rest = t.slice(suffix.length).trim();
    if (directUrlOf(rest)) return { matched: true, query: rest };
  }
  if (t.length < suffix.length || t.slice(-suffix.length).toLowerCase() !== suffix.toLowerCase()) return { matched: false };
  // Controle e espaços repetidos viram um espaço só.
  const query = t
    .slice(0, -suffix.length)
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return { matched: true, query };
}
