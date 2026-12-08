/**
 * Decide se uma faixa de uma fonte liberada É a música pedida, e ordena os
 * candidatos aprovados (o serviço tenta o próximo se o download falhar).
 *
 * Pontuação (0..1), do mais ao menos importante:
 *  - título e artista: peso igual e alto. Com artista informado, artista
 *    diferente REPROVA a faixa, mesmo com o título idêntico;
 *  - duração: fora da tolerância (quando o pedido tem duração) reprova;
 *    trecho muito curto perde pontos;
 *  - versão: cover, karaokê e instrumental não pedidos reprovam; ao vivo,
 *    remix e acústico não pedidos perdem pontos (o original vem primeiro);
 *    versão pedida e ausente perde pontos;
 *  - tags da fonte: marcações de versão perdem poucos pontos.
 *
 * Normaliza acentos, pontuação, maiúsculas, "&"/"e", artigos ("The") e
 * pequenas diferenças de escrita (uma letra em nomes de 5+ letras).
 */
import type { AudioCandidate, TrackIdentity } from "./types.ts";

/** Palavras que não identificam a música (marcações de vídeo/upload). */
const NOISE = new Set(["official", "oficial", "video", "videoclipe", "clipe", "clip", "audio", "lyric", "lyrics", "letra", "hd", "hq", "4k", "mv", "topic", "vevo"]);

/** Minúsculas, sem acento, sem parênteses/colchetes, sem "feat ...", sem marcações. */
export function normalizeTokens(s: string | undefined): string[] {
  if (!s) return [];
  return words(
    deaccent(s)
      .replace(/\([^)]*\)|\[[^\]]*\]/g, " ")
      .replace(/\b(feat|ft|featuring)\b.*$/g, " "),
  );
}

function deaccent(s: string): string {
  return s.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();
}
function words(s: string): string[] {
  return s
    .replace(/&/g, " e ")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .split(" ")
    .filter((w) => w && !NOISE.has(w));
}

/** Fração dos tokens de `a` presentes em `b` (0..1). `a` vazio = 0. Igualdade exata. */
export function coverage(a: string[], b: string[]): number {
  if (a.length === 0) return 0;
  const set = new Set(b);
  return a.filter((w) => set.has(w)).length / a.length;
}

// ---------------- variações de escrita ----------------

/** Distância de edição limitada a 1 (basta saber se é 0, 1 ou mais). */
function withinOneEdit(a: string, b: string): boolean {
  if (a === b) return true;
  if (Math.abs(a.length - b.length) > 1) return false;
  let i = 0;
  let j = 0;
  let edits = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) {
      i++;
      j++;
      continue;
    }
    if (++edits > 1) return false;
    if (a.length > b.length) i++;
    else if (b.length > a.length) j++;
    else {
      i++;
      j++;
    }
  }
  return edits + (a.length - i) + (b.length - j) <= 1;
}

/**
 * Forma "pelo som" de uma palavra (já sem acento e minúscula), para erros
 * comuns de digitação em português e inglês: "chororo"="xororo",
 * "lenon"="lennon", "evidensias"="evidencias", "wesley"="uesley".
 */
export function phonetic(w: string): string {
  return w
    .replace(/ph/g, "f")
    .replace(/(sh|ch)/g, "x")
    .replace(/lh/g, "li")
    .replace(/nh/g, "n")
    .replace(/qu/g, "k")
    .replace(/c(?=[eiy])/g, "s")
    .replace(/c/g, "k")
    .replace(/g(?=[ei])/g, "j")
    .replace(/(?<=[aeiou])s(?=[aeiou])/g, "z")
    .replace(/ss/g, "s")
    .replace(/z/g, "s")
    .replace(/y/g, "i")
    .replace(/w/g, "u")
    .replace(/h/g, "")
    .replace(/(.)\1+/g, "$1");
}

/** Distância de edição (com troca de letras vizinhas), parando ao passar de `max`. */
function editDistance(a: string, b: string, max: number): number {
  if (Math.abs(a.length - b.length) > max) return max + 1;
  let prev2: number[] = [];
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    let best = i;
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      let v = Math.min(prev[j]! + 1, cur[j - 1]! + 1, prev[j - 1]! + cost);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) v = Math.min(v, prev2[j - 2]! + 1);
      cur.push(v);
      best = Math.min(best, v);
    }
    if (best > max) return max + 1;
    prev2 = prev;
    prev = cur;
  }
  return prev[b.length]!;
}

/** Erros tolerados pelo tamanho da palavra: curtas exigem igualdade. */
function tolerance(len: number): number {
  return len >= 8 ? 2 : len >= 5 ? 1 : 0;
}

/**
 * Mesma palavra apesar de erros de digitação: igual, igual "pelo som", ou
 * poucas letras de diferença (1 em palavras de 5 a 7 letras, 2 em 8+).
 */
export function sameToken(a: string, b: string): boolean {
  if (a === b) return true;
  const n = Math.min(a.length, b.length);
  if (n < 3) return false;
  const pa = phonetic(a);
  const pb = phonetic(b);
  if (pa === pb) return true;
  const tol = tolerance(n);
  return tol > 0 && (withinOneEdit(a, b) || editDistance(pa, pb, tol) <= tol);
}

/**
 * Como `coverage`, mas tolerante a erros de digitação e a palavras juntas ou
 * separadas ("johnlennon" = "john lennon").
 */
export function fuzzyCoverage(a: string[], b: string[]): number {
  if (a.length === 0) return 0;
  const joinedB = b.slice(0, -1).map((x, i) => x + b[i + 1]!);
  let hit = 0;
  for (let i = 0; i < a.length; i++) {
    const w = a[i]!;
    if (b.some((x) => sameToken(w, x)) || joinedB.some((x) => w.length >= 6 && sameToken(w, x))) {
      hit++;
      continue;
    }
    // Duas palavras do pedido que formam uma da faixa ("chitao zinho" = "chitaozinho").
    const next = a[i + 1];
    if (next !== undefined && b.some((x) => sameToken(w + next, x))) {
      hit += 2;
      i++;
    }
  }
  return Math.min(1, hit / a.length);
}

/** Artigos e conectivos que não distinguem artistas ("The Beatles" = "Beatles"). */
const ARTIST_STOP = new Set(["the", "os", "as", "o", "a", "e", "and", "y", "de", "da", "do", "dos", "das", "la", "el", "los", "las"]);
function artistTokens(s: string | undefined): string[] {
  const t = normalizeTokens(s);
  const filtered = t.filter((w) => !ARTIST_STOP.has(w));
  return filtered.length > 0 ? filtered : t;
}
/** Artistas convidados citados no título ou no artista ("Song (feat. X)", "A ft. B"). */
function featuredTokens(...texts: string[]): string[] {
  const out: string[] = [];
  for (const t of texts) {
    const m = /\b(?:feat|ft|featuring)\b\.?\s*([^)\]]*)/i.exec(deaccent(t));
    if (m?.[1]) out.push(...artistTokens(m[1]));
  }
  return out;
}

// ---------------- versões ----------------

export type Version = "live" | "remix" | "cover" | "acoustic" | "instrumental" | "karaoke";

const VERSION_PATTERNS: Array<[Version, RegExp]> = [
  ["live", /\b(ao vivo|en vivo|en directo|live)\b/],
  ["remix", /\b(remix|rmx|extended mix|club mix|radio mix|bootleg|mashup)\b/],
  ["cover", /\b(cover|covers|tribute|tributo)\b/],
  ["acoustic", /\b(acustico|acoustic|unplugged|voz e violao)\b/],
  ["instrumental", /\b(instrumental)\b/],
  ["karaoke", /\b(karaoke|playback)\b/],
];
/** Palavras de versão retiradas do título antes de comparar (a versão é avaliada à parte). */
const VERSION_WORDS = /\b(ao vivo|en vivo|en directo|live|remix|rmx|extended|club|radio|mix|bootleg|mashup|cover|tribute|tributo|acustico|acoustic|unplugged|instrumental|karaoke|playback|version|versao|edit|remaster|remastered|remasterizado)\b/g;

/** Versões citadas num texto (título, pedido ou tags). */
export function detectVersions(...texts: Array<string | undefined>): Version[] {
  const s = deaccent(texts.filter(Boolean).join(" ")).replace(/[^\p{L}\p{N}]+/gu, " ");
  return VERSION_PATTERNS.filter(([, re]) => re.test(s)).map(([v]) => v);
}

/** Tokens do título sem parênteses, sem feat e sem as palavras de versão. */
function titleTokens(s: string | undefined): string[] {
  if (!s) return [];
  return words(
    deaccent(s)
      .replace(/\([^)]*\)|\[[^\]]*\]/g, " ")
      .replace(/\b(feat|ft|featuring)\b.*$/g, " ")
      .replace(/[^\p{L}\p{N}&]+/gu, " ")
      .replace(VERSION_WORDS, " "),
  );
}

// ---------------- regras e avaliação ----------------

export interface MatchRules {
  /** Nota mínima de confiança (MUSIC_MIN_MATCH_SCORE). Também é o mínimo do título. */
  minTitle: number;
  /** Semelhança mínima do artista. */
  minArtist: number;
  /** Diferença de duração aceita: max(absSec, ratio × duração). */
  durationToleranceSec: number;
  durationToleranceRatio: number;
}

export const DEFAULT_MATCH_RULES: MatchRules = { minTitle: 0.8, minArtist: 0.6, durationToleranceSec: 5, durationToleranceRatio: 0.05 };

/** Versões que mudam a música (outra interpretação/sem voz): só com pedido explícito. */
const HARD_VERSIONS: Version[] = ["cover", "karaoke", "instrumental"];
const SOFT_VERSION_PENALTY = 0.1;
const MISSING_VERSION_PENALTY = 0.15;
const TAG_PENALTY = 0.05;
const SHORT_CLIP_SEC = 30;
const SHORT_CLIP_PENALTY = 0.1;

export interface Evaluation {
  /** Nota final (undefined = reprovada). */
  score?: number;
  /** Motivo da reprovação ou das perdas de pontos (para o log). */
  reason?: string;
  /** O título bateu (base para "achei parecida, mas não é"). */
  titleMatched: boolean;
  /** Versões identificadas no candidato. */
  versions: Version[];
}

/** Avalia uma faixa contra a identidade pedida. */
export function evaluate(id: TrackIdentity, c: AudioCandidate, rules: MatchRules = DEFAULT_MATCH_RULES): Evaluation {
  const versions = detectVersions(c.title);
  const tagVersions = detectVersions(...(c.tags ?? [])).filter((v) => !versions.includes(v));
  // Versões pedidas + palavras de versão que fazem parte do NOME pedido
  // ("Live Forever"): o parser já tirou as versões explícitas do título.
  const wanted = [...(id.versions ?? []), ...detectVersions(id.title, id.artist)];
  const reject = (reason: string, titleMatched: boolean): Evaluation => ({ reason, titleMatched, versions });

  if (id.durationSec !== undefined && c.durationSec !== undefined) {
    const tol = Math.max(rules.durationToleranceSec, rules.durationToleranceRatio * id.durationSec);
    if (Math.abs(id.durationSec - c.durationSec) > tol) return reject("duração diferente", true);
  }
  const idTitle = titleTokens(id.title);
  const cTitle = titleTokens(c.title);
  if (idTitle.length === 0 || cTitle.length === 0) return reject("sem título comparável", false);

  let base: number;
  let titleMatched: boolean;
  if (id.artist) {
    const title = Math.min(fuzzyCoverage(idTitle, cTitle), fuzzyCoverage(cTitle, idTitle));
    titleMatched = title >= rules.minTitle;
    if (!titleMatched) return reject("título diferente", false);
    const wantedArtist = artistTokens(id.artist);
    const main = artistTokens(c.artist);
    if (main.length === 0) return reject("faixa sem artista identificado", true);
    const all = [...main, ...featuredTokens(c.title, c.artist)];
    const recall = fuzzyCoverage(wantedArtist, all);
    if (recall < rules.minArtist) return reject("artista diferente", true);
    const precision = fuzzyCoverage(main, wantedArtist);
    const artist = 0.75 * recall + 0.25 * Math.max(precision, recall === 1 ? 0.5 : 0);
    base = (title + artist) / 2;
    // Participação pedida e presente: confirma a identificação.
    if (id.featuring?.length && fuzzyCoverage(id.featuring.flatMap(artistTokens), all) >= 0.5) base = Math.min(1, base + 0.05);
  } else {
    // Só o texto do pedido: todo o título da faixa precisa estar no pedido, e
    // o pedido precisa estar coberto por "artista + título" da faixa.
    const all = [...artistTokens(c.artist), ...featuredTokens(c.title, c.artist), ...cTitle];
    const titleInQuery = fuzzyCoverage(cTitle, idTitle);
    titleMatched = titleInQuery >= rules.minTitle;
    if (!titleMatched) return reject("título da faixa fora do pedido", false);
    const queryCovered = fuzzyCoverage(idTitle, all);
    if (queryCovered < rules.minTitle) return reject("pedido não coberto (artista diferente?)", true);
    base = (titleInQuery + queryCovered) / 2;
  }

  const notes: string[] = [];
  let penalty = 0;
  for (const v of versions) {
    if (wanted.includes(v)) continue;
    if (HARD_VERSIONS.includes(v)) return reject(`versão ${v} não pedida`, titleMatched);
    penalty += SOFT_VERSION_PENALTY;
    notes.push(`versão ${v}`);
  }
  for (const v of wanted) {
    if (!versions.includes(v)) {
      penalty += MISSING_VERSION_PENALTY;
      notes.push(`sem a versão ${v} pedida`);
    }
  }
  for (const v of tagVersions) {
    if (!wanted.includes(v)) {
      penalty += TAG_PENALTY;
      notes.push(`tag ${v}`);
    }
  }
  if (c.durationSec !== undefined && c.durationSec < SHORT_CLIP_SEC) {
    penalty += SHORT_CLIP_PENALTY;
    notes.push("trecho curto");
  }
  const score = Math.max(0, base - penalty);
  if (score < rules.minTitle) return { reason: `confiança baixa (${notes.join(", ") || "semelhança parcial"})`, titleMatched, versions };
  return { score, ...(notes.length ? { reason: notes.join(", ") } : {}), titleMatched, versions };
}

/** Nota 0..1 da faixa para a identidade; undefined = reprovada. */
export function scoreCandidate(id: TrackIdentity, c: AudioCandidate, rules: MatchRules = DEFAULT_MATCH_RULES): number | undefined {
  return evaluate(id, c, rules).score;
}

/** Pedido interpretado (ver queryParser.ts). */
export interface MatchTarget {
  text: string;
  parts?: { left: string; right: string };
  featuring?: string[];
  versions?: Version[];
}

/** Hipóteses de leitura do pedido: "A - B" pode ser "Artista - Música" ou "Música - Artista". */
export function hypotheses(t: MatchTarget): TrackIdentity[] {
  const extra = { ...(t.featuring?.length ? { featuring: t.featuring } : {}), ...(t.versions?.length ? { versions: t.versions } : {}) };
  if (!t.parts) return [{ title: t.text, ...extra }];
  return [
    { artist: t.parts.left, title: t.parts.right, ...extra },
    { artist: t.parts.right, title: t.parts.left, ...extra },
  ];
}

/** "A - B" nos dois sentidos; fica com a melhor nota (ou nenhuma). */
export function scoreParts(parts: { left: string; right: string }, c: AudioCandidate, rules: MatchRules = DEFAULT_MATCH_RULES): number | undefined {
  const scores = hypotheses({ text: "", parts }).map((h) => scoreCandidate(h, c, rules)).filter((s): s is number => s !== undefined);
  return scores.length ? Math.max(...scores) : undefined;
}

export interface RankedCandidate {
  candidate: AudioCandidate;
  score: number;
  /** Leitura do pedido que aprovou a faixa (título/artista identificados). */
  identity: TrackIdentity;
  note?: string;
}
export interface RejectedCandidate {
  candidate: AudioCandidate;
  reason: string;
  titleMatched: boolean;
}
export interface Ranking {
  /** Aprovados, do melhor para o pior. */
  accepted: RankedCandidate[];
  rejected: RejectedCandidate[];
  /** Com artista informado, empate entre músicas diferentes: nada é escolhido. */
  ambiguous: boolean;
}

function identityKey(c: AudioCandidate): string {
  return `${artistTokens(c.artist).join(" ")}|${titleTokens(c.title).join(" ")}`;
}

/** Download liberado E licença conhecida ("unknown" não conta). */
function isReleasable(c: AudioCandidate): boolean {
  return !!c.downloadAllowed && !!c.license && c.license !== "unknown";
}

/**
 * Avalia todos os candidatos (na ordem de relevância da fonte) e devolve os
 * aprovados ordenados por: nota, sem versão não pedida, liberado, posição
 * na fonte.
 */
export function rankCandidates(target: MatchTarget, candidates: AudioCandidate[], rules: MatchRules = DEFAULT_MATCH_RULES): Ranking {
  const ids = hypotheses(target);
  const accepted: Array<RankedCandidate & { pos: number; clean: boolean }> = [];
  const rejected: RejectedCandidate[] = [];
  candidates.forEach((c, pos) => {
    let best: { e: Evaluation; id: TrackIdentity } | undefined;
    let titleMatched = false;
    let reason = "sem correspondência";
    for (const id of ids) {
      const e = evaluate(id, c, rules);
      titleMatched ||= e.titleMatched;
      if (e.score === undefined) {
        // Motivo da hipótese que chegou mais perto (título bateu).
        if (e.reason && (e.titleMatched || reason === "sem correspondência")) reason = e.reason;
        continue;
      }
      if (!best || e.score > best.e.score!) best = { e, id };
    }
    if (!best) {
      rejected.push({ candidate: c, reason, titleMatched });
      return;
    }
    const clean = best.e.versions.every((v) => target.versions?.includes(v) || detectVersions(best!.id.title, best!.id.artist).includes(v));
    accepted.push({ candidate: c, score: best.e.score!, identity: best.id, ...(best.e.reason ? { note: best.e.reason } : {}), pos, clean });
  });
  accepted.sort((a, b) => b.score - a.score || Number(b.clean) - Number(a.clean) || Number(isReleasable(b.candidate)) - Number(isReleasable(a.candidate)) || a.pos - b.pos);

  let ambiguous = false;
  const [top] = accepted;
  if (top && target.parts) {
    // Mesma música em dois álbuns (mesmo artista + título) não é dúvida.
    const tied = accepted.filter((x) => Math.abs(x.score - top.score) < 1e-9);
    ambiguous = tied.some((x) => identityKey(x.candidate) !== identityKey(top.candidate));
  }
  return { accepted: ambiguous ? [] : accepted.map(({ pos: _p, clean: _c, ...r }) => r), rejected, ambiguous };
}
