/**
 * Internet Archive (archive.org): acervo de áudio com licença aberta
 * (netlabels, gravações independentes, domínio público). Sem chave.
 *
 * - Busca em /advancedsearch.php: só itens de áudio com licença Creative
 *   Commons (inclui CC0 e marca de domínio público). A busca é APROXIMADA
 *   (`palavra~`), então nomes digitados com erro também acham o item.
 * - Um item costuma ser um álbum: os arquivos de cada item (até 5 por
 *   consulta) vêm de /metadata/<id> e viram candidatos faixa a faixa, com o
 *   título e o artista do próprio arquivo. O TrackMatcher escolhe a faixa.
 * - Licença: a do item (`licenseurl`). Item restrito, sem licença aceita ou
 *   sem artista (atribuição) não é liberado.
 * - Download: arquivo MP3 (ou Ogg) do próprio archive.org, sempre pelo
 *   SafeDownloader (anti-SSRF) e só nos domínios liberados (archive.org e
 *   subdomínios, para onde o download redireciona).
 */
import { join } from "node:path";
import { HttpError } from "../errors.ts";
import { fetchJson, type FetchLike } from "../http.ts";
import { parseLicenseUrl } from "../licensePolicy.ts";
import type { SafeDownloader } from "../SafeDownloader.ts";
import type { SourceGuard } from "../SourceGuard.ts";
import { normalizeTokens } from "../TrackMatcher.ts";
import type { AudioCandidate, AudioFile, AuthorizedAudioSource, SearchAttempt } from "../types.ts";

const SEARCH = "https://archive.org/advancedsearch.php";
const METADATA = "https://archive.org/metadata/";
const ROWS = 10;
/** Itens abertos por consulta (cada um custa uma requisição de metadados). */
const MAX_ITEMS = 5;
const MAX_FILES_PER_ITEM = 60;
const CACHE_TTL_MS = 10 * 60_000;
const CACHE_MAX = 200;

interface SearchDoc {
  identifier?: string;
}
interface SearchResponse {
  response?: { docs?: SearchDoc[] };
}
interface ItemFile {
  name?: string;
  format?: string;
  source?: string;
  title?: string;
  artist?: string;
  creator?: string;
  album?: string;
  length?: string | number;
  size?: string;
}
interface ItemMetadata {
  is_dark?: boolean;
  metadata?: {
    identifier?: string;
    title?: string | string[];
    creator?: string | string[];
    licenseurl?: string | string[];
    subject?: string | string[];
    "access-restricted-item"?: string | boolean;
  };
  files?: ItemFile[];
}

const first = (v: string | string[] | undefined): string | undefined => (Array.isArray(v) ? v[0] : v)?.trim() || undefined;
const list = (v: string | string[] | undefined): string[] => (Array.isArray(v) ? v : v ? v.split(/[;,]/) : []).map((s) => s.trim()).filter(Boolean);

/** "125.07", "03:20", "1:02:03" → segundos. */
export function parseLength(v: string | number | undefined): number | undefined {
  if (typeof v === "number") return v > 0 ? v : undefined;
  if (!v) return undefined;
  const parts = v.split(":").map(Number);
  if (parts.some((n) => !Number.isFinite(n))) return undefined;
  const sec = parts.reduce((acc, n) => acc * 60 + n, 0);
  return sec > 0 ? sec : undefined;
}

/** Prioridade do formato (menor = melhor); undefined = não é áudio aceito. */
function formatRank(format: string | undefined): number | undefined {
  const f = (format ?? "").toLowerCase();
  if (f === "vbr mp3") return 0;
  if (/\bmp3\b/.test(f)) return 1;
  if (f === "ogg vorbis") return 2;
  return undefined;
}

/** Título a partir do nome do arquivo: "03 - Soriano - Dis-moi.mp3" → "Dis-moi". */
function titleFromName(name: string, artist: string | undefined): string {
  let t = name.replace(/^.*\//, "").replace(/\.[a-z0-9]{2,4}$/i, "").replace(/_/g, " ");
  t = t.replace(/^\s*\d{1,3}\s*[-.)]?\s*/, "");
  if (artist) {
    const parts = t.split(/\s+-\s+/);
    if (parts.length > 1 && normalizeTokens(parts[0]).join(" ") === normalizeTokens(artist).join(" ")) t = parts.slice(1).join(" - ");
  }
  return t.trim();
}

/**
 * Termos da busca: palavras sem acento e sem sinais (nada do texto do
 * usuário vira operador da busca). Palavras de 4+ letras ficam aproximadas.
 */
export function iaTerms(text: string | undefined, joiner: " AND " | " "): string | undefined {
  const words = normalizeTokens(text).filter((w) => /^[\p{L}\p{N}]+$/u.test(w));
  if (words.length === 0) return undefined;
  return `(${words.map((w) => (w.length >= 4 ? `${w}~` : w)).join(joiner)})`;
}

/** Consulta Lucene de uma tentativa do plano de busca. */
export function iaQuery(attempt: SearchAttempt): string | undefined {
  const base = "mediatype:audio AND licenseurl:*creativecommons*";
  const title = iaTerms(attempt.title, " AND ");
  const artist = iaTerms(attempt.artist, " AND ");
  let q: string | undefined;
  if (title && artist) q = `creator:${artist} AND (title:${title} OR description:${title})`;
  else if (title) q = `(title:${title} OR description:${title})`;
  else if (artist) q = `creator:${artist}`;
  else {
    const any = iaTerms(attempt.text, " ");
    if (any) q = `(title:${any} OR creator:${any})`;
  }
  return q ? `${base} AND ${q}` : undefined;
}

export interface InternetArchiveOptions {
  /** Domínios de onde os arquivos podem ser baixados (padrão: archive.org). */
  downloadDomains: readonly string[];
  guard: SourceGuard;
  downloadGuard: SourceGuard;
  downloader: Pick<SafeDownloader, "check" | "download">;
  fetch?: FetchLike;
}

export class InternetArchiveSource implements AuthorizedAudioSource {
  readonly id = "archive";
  readonly multiAttempt = true;
  private readonly o: InternetArchiveOptions;
  private readonly fetchFn: FetchLike;
  /** Metadados por item: as tentativas de um pedido costumam repetir itens. */
  private readonly cache = new Map<string, { at: number; value: AudioCandidate[] }>();

  constructor(opts: InternetArchiveOptions) {
    this.o = opts;
    this.fetchFn = opts.fetch ?? ((url, init) => fetch(url, { ...init, headers: { "user-agent": "sticker-bot-music/1.0" } }));
  }

  available(): boolean {
    return this.o.downloadDomains.length > 0;
  }

  find(attempt: SearchAttempt, outer?: AbortSignal): Promise<AudioCandidate[]> {
    return this.o.guard.run(async (signal) => {
      const q = iaQuery(attempt);
      if (!q) return [];
      const params = new URLSearchParams({ q, "fl[]": "identifier", rows: String(ROWS), output: "json" });
      const docs = (await fetchJson<SearchResponse>(this.fetchFn, `${SEARCH}?${params}`, signal)).response?.docs ?? [];
      const ids = [...new Set(docs.map((d) => d.identifier).filter((x): x is string => !!x && /^[A-Za-z0-9._-]{1,120}$/.test(x)))].slice(0, MAX_ITEMS);
      const perItem = await Promise.all(ids.map((id) => this.itemCandidates(id, signal).catch(() => [] as AudioCandidate[])));
      return perItem.flat();
    }, outer);
  }

  private async itemCandidates(id: string, signal: AbortSignal): Promise<AudioCandidate[]> {
    const hit = this.cache.get(id);
    if (hit && Date.now() - hit.at < CACHE_TTL_MS) return hit.value;
    const meta = await fetchJson<ItemMetadata>(this.fetchFn, `${METADATA}${encodeURIComponent(id)}`, signal);
    const value = this.toCandidates(id, meta);
    if (this.cache.size >= CACHE_MAX) this.cache.delete(this.cache.keys().next().value!);
    this.cache.set(id, { at: Date.now(), value });
    return value;
  }

  /** Arquivos de áudio do item → candidatos (um por faixa, no melhor formato). */
  toCandidates(id: string, meta: ItemMetadata): AudioCandidate[] {
    const m = meta.metadata ?? {};
    const license = parseLicenseUrl(first(m.licenseurl));
    const restricted = meta.is_dark === true || m["access-restricted-item"] === true || m["access-restricted-item"] === "true";
    const itemArtist = first(m.creator);
    const tags = list(m.subject).slice(0, 30);
    // Melhor formato de cada faixa (o mesmo áudio costuma vir em FLAC, MP3 e Ogg).
    const best = new Map<string, { f: ItemFile; rank: number }>();
    for (const f of meta.files ?? []) {
      const rank = formatRank(f.format);
      if (rank === undefined || !f.name || f.name.includes("..")) continue;
      const base = f.name.replace(/\.[a-z0-9]{2,4}$/i, "").toLowerCase();
      const cur = best.get(base);
      if (!cur || rank < cur.rank) best.set(base, { f, rank });
    }
    const out: AudioCandidate[] = [];
    for (const { f } of [...best.values()].slice(0, MAX_FILES_PER_ITEM)) {
      const artist = (f.artist ?? f.creator ?? itemArtist ?? "").trim();
      const title = (f.title?.trim() || titleFromName(f.name!, artist)).slice(0, 200);
      if (!title) continue;
      const fileUrl = `https://archive.org/download/${encodeURIComponent(id)}/${f.name!.split("/").map(encodeURIComponent).join("/")}`;
      const fileOk = this.allowedFile(fileUrl);
      const durationSec = parseLength(f.length);
      out.push({
        sourceId: this.id,
        key: `${id}/${f.name}`,
        title,
        artist,
        ...(durationSec ? { durationSec } : {}),
        downloadAllowed: fileOk && !restricted && !!artist && !!license,
        ...(license ? { license } : {}),
        shareUrl: `https://archive.org/details/${encodeURIComponent(id)}`,
        ...(tags.length ? { tags } : {}),
        ...(fileOk ? { fileUrl } : {}),
      });
    }
    return out;
  }

  private allowedFile(raw: string): boolean {
    try {
      this.o.downloader.check(raw, this.o.downloadDomains);
      return true;
    } catch {
      return false;
    }
  }

  fetch(candidate: AudioCandidate, destDir: string, maxBytes: number, outer?: AbortSignal): Promise<AudioFile> {
    return this.o.downloadGuard.run(async (signal) => {
      const url = candidate.fileUrl;
      if (!url) throw new HttpError(404, "faixa sem arquivo liberado");
      const path = join(destDir, "archive.audio");
      const r = await this.o.downloader.download(url, path, maxBytes, this.o.downloadDomains, signal);
      return { path, mimetype: r.contentType, bytes: r.bytes };
    }, outer);
  }
}
