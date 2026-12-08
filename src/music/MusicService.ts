/**
 * Obtém o áudio de um pedido. Único resultado de sucesso: o arquivo
 * BAIXADO e VALIDADO (ObtainedAudio). Todo o resto é um MusicError cujo
 * código diz o que de fato aconteceu (pesquisa ≠ download):
 *
 *  1. interpreta o pedido (queryParser: partes, participação, versão);
 *  2. em cada fonte, executa o plano de busca (searchPlan) até haver um
 *     candidato confiável e liberado (máx. 3 consultas);
 *  3. o TrackMatcher pontua e ordena os candidatos; artista diferente do
 *     pedido reprova, mesmo com o título igual;
 *  4. tenta os aprovados em ordem (máx. 3 downloads): licença, permissão de
 *     download, duração, download, validação (ffprobe) e conversão
 *     permitida. Falhou um? Tenta o próximo aprovado; nunca um reprovado.
 *
 * Falha de uma fonte nunca derruba o pedido: ela é pulada e o motivo vai
 * para o log, junto com o diagnóstico (pedido, consultas, candidatos, notas
 * e motivos). URLs de arquivo e chaves nunca vão para o log.
 */
import { cancelledError, HttpError, MusicError, type MusicErrorCode } from "./errors.ts";
import { allowsRedistribution, type License } from "./licensePolicy.ts";
import { parseQuery } from "./queryParser.ts";
import { buildSearchPlan } from "./searchPlan.ts";
import { DEFAULT_MATCH_RULES, rankCandidates, type MatchRules, type Ranking } from "./TrackMatcher.ts";
import type { DirectUrlSource } from "./sources/DirectUrlSource.ts";
import type { AudioCandidate, AudioPreparer, AuthorizedAudioSource, ObtainedAudio } from "./types.ts";
import { silentLogger, type Logger } from "../util/logger.ts";

export interface MusicServiceDeps {
  sources: AuthorizedAudioSource[];
  /** Validação e conversão. Obrigatório: nada é entregue sem validar. */
  preparer: AudioPreparer;
  /** Links diretos (opcional; sem ele, todo link é recusado). */
  direct?: Pick<DirectUrlSource, "fetch">;
  maxBytes: number;
  maxDurationSec: number;
  /** Nota mínima de confiança (MUSIC_MIN_MATCH_SCORE). */
  minMatchScore?: number;
  /** Downloads tentados por fonte (padrão 3). */
  maxDownloadTries?: number;
  logger?: Logger;
}

function formatLicense(lic: AudioCandidate["license"]): string {
  if (!lic || lic === "unknown") return "desconhecida";
  return lic.kind === "cc" ? lic.code : lic.kind;
}

function isKnownLicense(lic: AudioCandidate["license"]): lic is License {
  return Boolean(lic && lic !== "unknown");
}

/** Só o tipo e o status do erro (nunca URL ou chave). */
function failure(e: unknown): Record<string, unknown> {
  if (e instanceof HttpError) return { errorName: e.name, status: e.status };
  if (e instanceof MusicError) return { errorName: e.name, code: e.code, error: e.message };
  if (e instanceof Error) return { errorName: e.name, error: e.message.slice(0, 200) };
  return { errorName: typeof e };
}

/**
 * Motivo final quando nada foi entregue: o que aconteceu com uma música
 * ENCONTRADA vem antes do que aconteceu na pesquisa. Assim uma falha de
 * download nunca vira "não encontrei".
 */
const REASON_PRIORITY: MusicErrorCode[] = [
  "DOWNLOAD_FAILED",
  "DOWNLOAD_UNAVAILABLE",
  "NOT_AUTHORIZED",
  "INVALID_AUDIO",
  "TOO_LONG",
  "TOO_LARGE",
  "LOW_CONFIDENCE",
  "SOURCE_UNAVAILABLE",
  "NOT_FOUND",
];

/** Erro do download de um candidato ENCONTRADO → motivo. */
function downloadReason(e: unknown): MusicErrorCode {
  if (e instanceof MusicError) {
    if (e.code === "TOO_LARGE") return "TOO_LARGE";
    if (e.code === "INVALID_AUDIO") return "INVALID_AUDIO";
    if (e.code === "URL_NOT_ALLOWED") return "DOWNLOAD_UNAVAILABLE";
    return "DOWNLOAD_FAILED";
  }
  // 403/404/410: a fonte não oferece (mais) o arquivo. O resto é falha técnica.
  if (e instanceof HttpError && [401, 403, 404, 410, 451].includes(e.status)) return "DOWNLOAD_UNAVAILABLE";
  return "DOWNLOAD_FAILED";
}

/** Candidato no log: só metadados públicos da faixa (nunca a URL do arquivo). */
function describe(c: AudioCandidate): Record<string, unknown> {
  return { artist: c.artist.slice(0, 80), title: c.title.slice(0, 80), ...(c.origin ? { origin: c.origin } : {}), ...(c.durationSec ? { durationSec: Math.round(c.durationSec) } : {}) };
}
const round = (n: number) => Math.round(n * 100) / 100;
const MAX_LOGGED_CANDIDATES = 10;

export class MusicService {
  private readonly d: MusicServiceDeps;
  private readonly log: Logger;
  private readonly rules: MatchRules;

  constructor(deps: MusicServiceDeps) {
    this.d = deps;
    this.log = deps.logger ?? silentLogger;
    this.rules = { ...DEFAULT_MATCH_RULES, ...(deps.minMatchScore !== undefined ? { minTitle: deps.minMatchScore } : {}) };
  }

  /** O candidato pode ser tentado (licença, permissão e duração)? Devolve o motivo se não. */
  private blocker(c: AudioCandidate): MusicErrorCode | undefined {
    // Sem licença nenhuma (fonte não informou) = recusa; "unknown" é declarado pela própria fonte.
    if (!c.license) return "NOT_AUTHORIZED";
    if (isKnownLicense(c.license) && !allowsRedistribution(c.license)) return "NOT_AUTHORIZED";
    if (c.downloadAllowed === false) return "DOWNLOAD_UNAVAILABLE";
    if (c.durationSec !== undefined && c.durationSec > this.d.maxDurationSec) return "TOO_LONG";
    return undefined;
  }

  /** `signal` cancela tudo (busca, download, conversão): vira TIMED_OUT, sem tentar outra fonte. */
  async obtain(query: string, workDir: string, signal?: AbortSignal): Promise<ObtainedAudio> {
    const stopIfCancelled = () => {
      if (signal?.aborted) throw cancelledError(signal);
    };
    const q = parseQuery(query);
    const plan = buildSearchPlan(q);
    const reasons = new Set<MusicErrorCode>();
    this.log.info("música: pesquisa iniciada", {
      state: "SEARCHING",
      request: query.slice(0, 120),
      ...(q.parts ? { partA: q.parts.left, partB: q.parts.right } : { title: q.text }),
      ...(q.featuring ? { featuring: q.featuring } : {}),
      ...(q.versions ? { versions: q.versions } : {}),
    });

    for (const source of this.d.sources) {
      stopIfCancelled();
      if (!source.available()) continue;
      const pool = new Map<string, AudioCandidate>();
      let ranking: Ranking | undefined;
      let searchFailed = false;
      for (const attempt of source.multiAttempt ? plan : plan.slice(0, 1)) {
        let found: AudioCandidate[];
        try {
          found = await source.find(attempt, signal);
        } catch (e) {
          stopIfCancelled();
          this.log.warn("música: consulta falhou", { source: source.id, query: attempt.label, ...failure(e) });
          searchFailed = true;
          break; // fonte com problema (ou em pausa): as próximas consultas falhariam também
        }
        let added = 0;
        for (const c of found) if (!pool.has(c.key)) (pool.set(c.key, c), added++);
        ranking = rankCandidates(q, [...pool.values()], this.rules);
        this.log.info("música: consulta executada", {
          source: source.id,
          query: attempt.label,
          ...(attempt.artist ? { artistField: attempt.artist } : {}),
          ...(attempt.title ? { titleField: attempt.title } : {}),
          results: found.length,
          new: added,
          approved: ranking.accepted.length,
        });
        // Para assim que houver um aprovado que pode ser tentado.
        if (ranking.accepted.some((r) => !this.blocker(r.candidate))) break;
      }
      if (!ranking) {
        if (searchFailed) reasons.add("SOURCE_UNAVAILABLE");
        continue;
      }
      this.logCandidates(source.id, ranking);
      if (ranking.accepted.length === 0) {
        const low = ranking.ambiguous || ranking.rejected.some((r) => r.titleMatched);
        reasons.add(low ? "LOW_CONFIDENCE" : searchFailed ? "SOURCE_UNAVAILABLE" : "NOT_FOUND");
        this.log.info("música: nenhum candidato aprovado", { source: source.id, state: low ? "LOW_CONFIDENCE" : "NO_MATCH", ambiguous: ranking.ambiguous });
        continue;
      }
      this.log.info("música: candidatos encontrados", { state: "CANDIDATES_FOUND", source: source.id, approved: ranking.accepted.length });

      let tries = 0;
      for (const r of ranking.accepted) {
        const c = r.candidate;
        const blocked = this.blocker(c);
        if (blocked) {
          reasons.add(blocked);
          this.log.info("música: candidato bloqueado", { source: source.id, ...describe(c), reason: blocked, license: formatLicense(c.license) });
          continue;
        }
        if (tries++ >= (this.d.maxDownloadTries ?? 3)) break;
        stopIfCancelled();
        const got = await this.tryCandidate(source, c, workDir, signal);
        if ("audio" in got) {
          this.log.info("música: candidato selecionado", { source: source.id, ...describe(c), score: round(r.score), identifiedArtist: r.identity.artist ?? "(não informado)", identifiedTitle: r.identity.title, attempt: tries });
          return got.audio;
        }
        reasons.add(got.reason);
      }
    }
    const code = REASON_PRIORITY.find((r) => reasons.has(r)) ?? "NOT_FOUND";
    throw new MusicError(code, "nenhuma fonte entregou o áudio");
  }

  /** Download + validação de UM candidato. Erro vira motivo (o serviço tenta o próximo). */
  private async tryCandidate(source: AuthorizedAudioSource, c: AudioCandidate, workDir: string, signal?: AbortSignal): Promise<{ audio: ObtainedAudio } | { reason: MusicErrorCode }> {
    this.log.info("música: download iniciado", { source: source.id, ...describe(c), license: formatLicense(c.license) });
    let file;
    try {
      file = await source.fetch(c, workDir, this.d.maxBytes, signal);
    } catch (e) {
      if (signal?.aborted) throw cancelledError(signal);
      const reason = downloadReason(e);
      this.log.warn("música: download falhou; tentando o próximo candidato", { source: source.id, state: reason === "INVALID_AUDIO" ? "VALIDATION_FAILED" : reason, ...failure(e) });
      return { reason };
    }
    this.log.info("música: download concluído", { source: source.id, bytes: file.bytes });
    try {
      const prepared = await this.d.preparer.prepare(file, c.license, workDir, signal);
      this.log.info("música: validação aprovada", { source: source.id, durationSec: Math.round(prepared.durationSec), converted: prepared.converted });
      return { audio: { candidate: c, file: prepared } };
    } catch (e) {
      if (signal?.aborted) throw cancelledError(signal);
      const code = e instanceof MusicError ? e.code : "INVALID_AUDIO";
      const reason: MusicErrorCode = code === "NOT_AUTHORIZED" || code === "TOO_LONG" || code === "TOO_LARGE" ? code : "INVALID_AUDIO";
      this.log.warn("música: validação reprovada; tentando o próximo candidato", { source: source.id, state: reason === "INVALID_AUDIO" ? "VALIDATION_FAILED" : reason, ...failure(e) });
      return { reason };
    }
  }

  /** Diagnóstico: cada candidato com nota ou motivo da reprovação. */
  private logCandidates(sourceId: string, r: Ranking): void {
    this.log.info("música: candidatos avaliados", {
      source: sourceId,
      approved: r.accepted.slice(0, MAX_LOGGED_CANDIDATES).map((a) => ({ ...describe(a.candidate), score: round(a.score), ...(a.note ? { note: a.note } : {}) })),
      rejected: r.rejected.slice(0, MAX_LOGGED_CANDIDATES).map((x) => ({ ...describe(x.candidate), reason: x.reason })),
      totalRejected: r.rejected.length,
      ambiguous: r.ambiguous,
    });
  }

  /**
   * Link direto: baixa (SafeDownloader), valida e prepara. Sucesso só com o
   * arquivo validado. O link nunca vai para o log.
   */
  async obtainFromUrl(url: string, workDir: string, signal?: AbortSignal): Promise<ObtainedAudio> {
    if (!this.d.direct) throw new MusicError("URL_NOT_ALLOWED", "links diretos desligados");
    this.log.info("música: link direto recebido", { urlLength: url.length });
    let got;
    try {
      got = await this.d.direct.fetch(url, workDir, this.d.maxBytes, signal);
    } catch (e) {
      if (signal?.aborted) throw cancelledError(signal);
      this.log.warn("música: link direto falhou", failure(e));
      if (e instanceof MusicError) throw e;
      throw new MusicError("URL_UNREACHABLE", "download do link falhou", { cause: e });
    }
    const domain =
      typeof got.candidate.license === "object" && got.candidate.license && "domain" in got.candidate.license
        ? String(got.candidate.license.domain)
        : "unknown";
    this.log.info("música: download concluído", { source: "direct", domain, bytes: got.file.bytes });
    const prepared = await this.d.preparer.prepare(got.file, got.candidate.license, workDir, signal).catch((e: unknown) => {
      throw signal?.aborted ? cancelledError(signal) : e;
    });
    return { candidate: got.candidate, file: prepared };
  }
}