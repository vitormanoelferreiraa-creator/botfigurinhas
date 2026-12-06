/**
 * Openverse (api.openverse.org, mantido pela WordPress.org): catálogo de
 * áudio com licença aberta. Única fonte externa de catálogo do .msc.
 *
 * - Busca em /v1/audio/ sem chave (limite anônimo: 100/min, 1000/dia).
 *   Cada tentativa do plano de busca (searchPlan.ts) vira uma consulta: com
 *   título/artista, busca por campo (`title`, `creator`); senão, `q`.
 *   Só as fontes configuradas (padrão: jamendo e wikimedia_audio; o
 *   Freesound fica de fora porque são efeitos sonoros).
 * - Licença: lida de `license_url` e conferida contra o campo `license`.
 *   Se os dois não baterem, ou a licença for desconhecida (ex.: sampling+),
 *   a faixa é recusada.
 * - Download: o `url` do próprio resultado, sempre pelo SafeDownloader
 *   (anti-SSRF) e só nos domínios liberados. Faixa com arquivo fora desses
 *   domínios ou sem autor (exigido para a atribuição) não é liberada.
 */
import { join } from "node:path";
import { HttpError } from "../errors.ts";
import { fetchJson, type FetchLike } from "../http.ts";
import { parseLicenseUrl, type License } from "../licensePolicy.ts";
import type { SafeDownloader } from "../SafeDownloader.ts";
import type { SourceGuard } from "../SourceGuard.ts";
import type { AudioCandidate, AudioFile, AuthorizedAudioSource, SearchAttempt } from "../types.ts";

const API = "https://api.openverse.org/v1/audio/";
/** Máximo de resultados por página sem autenticação. */
const PAGE_SIZE = 20;

interface OpenverseAudio {
  id?: string;
  title?: string;
  creator?: string | null;
  url?: string | null;
  license?: string;
  license_url?: string | null;
  foreign_landing_url?: string | null;
  source?: string;
  duration?: number | null;
  tags?: Array<{ name?: string }> | null;
}
interface OpenverseResponse {
  results?: OpenverseAudio[];
}

/** Nome da licença no Openverse a partir da licença lida da URL ("cc0", "pdm", "by-sa"...). */
function openverseCode(l: License): string | undefined {
  if (l.kind === "cc") return l.code;
  if (l.kind === "cc0") return /publicdomain\/mark/i.test(l.url) ? "pdm" : "cc0";
  return undefined;
}

/** Licença conferida: a URL é de uma licença aceita E bate com o campo `license`. */
export function openverseLicense(t: Pick<OpenverseAudio, "license" | "license_url">): License | undefined {
  const l = parseLicenseUrl(t.license_url ?? undefined);
  if (!l || !t.license) return undefined;
  return openverseCode(l) === t.license.toLowerCase() ? l : undefined;
}

export interface OpenverseOptions {
  /** Fontes do Openverse aceitas (ex.: ["jamendo", "wikimedia_audio"]). */
  sources: readonly string[];
  /** Domínios de onde os arquivos podem ser baixados. */
  downloadDomains: readonly string[];
  guard: SourceGuard;
  downloadGuard: SourceGuard;
  downloader: Pick<SafeDownloader, "check" | "download">;
  fetch?: FetchLike;
}

export class OpenverseSource implements AuthorizedAudioSource {
  readonly id = "openverse";
  readonly multiAttempt = true;
  private readonly o: OpenverseOptions;
  private readonly fetchFn: FetchLike;

  constructor(opts: OpenverseOptions) {
    this.o = opts;
    this.fetchFn = opts.fetch ?? ((url, init) => fetch(url, { ...init, headers: { "user-agent": "sticker-bot-music/1.0" } }));
  }

  available(): boolean {
    return this.o.sources.length > 0;
  }

  find(attempt: SearchAttempt, outer?: AbortSignal): Promise<AudioCandidate[]> {
    return this.o.guard.run(async (signal) => {
      const fields: Record<string, string> =
        attempt.title || attempt.artist ? { ...(attempt.title ? { title: attempt.title } : {}), ...(attempt.artist ? { creator: attempt.artist } : {}) } : { q: attempt.text };
      const params = new URLSearchParams({ ...fields, page_size: String(PAGE_SIZE), source: this.o.sources.join(",") });
      const results = (await fetchJson<OpenverseResponse>(this.fetchFn, `${API}?${params}`, signal)).results ?? [];
      const out: AudioCandidate[] = [];
      for (const t of results) {
        if (!t.id || !t.title || !t.source || !this.o.sources.includes(t.source)) continue;
        const license = openverseLicense(t);
        const creator = t.creator?.trim();
        const fileOk = !!t.url && this.allowedFile(t.url);
        out.push({
          sourceId: this.id,
          key: t.id,
          title: t.title,
          artist: creator || "",
          ...(typeof t.duration === "number" && t.duration > 0 ? { durationSec: t.duration / 1000 } : {}),
          // Liberada = arquivo https num domínio liberado + autor conhecido (atribuição).
          downloadAllowed: fileOk && !!creator,
          ...(license ? { license } : {}),
          ...(t.foreign_landing_url ? { shareUrl: t.foreign_landing_url } : {}),
          origin: t.source,
          ...(t.tags?.length ? { tags: t.tags.map((x) => x.name ?? "").filter(Boolean).slice(0, 30) } : {}),
          ...(fileOk ? { fileUrl: t.url! } : {}),
        });
      }
      return out;
    }, outer);
  }

  /** Mesmas regras do download (https, porta, sem IP, domínio liberado). */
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
      const path = join(destDir, "openverse.audio");
      const r = await this.o.downloader.download(url, path, maxBytes, this.o.downloadDomains, signal);
      return { path, mimetype: r.contentType, bytes: r.bytes };
    }, outer);
  }
}
