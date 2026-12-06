/**
 * Erros centralizados do módulo de música. Só existe um resultado de
 * sucesso (áudio baixado, validado e enviado); todo o resto é um MusicError
 * com código, que vira UMA mensagem amigável (messages.ts).
 */
export type MusicErrorCode =
  | "EMPTY_QUERY"
  | "QUERY_TOO_LONG"
  | "RATE_LIMITED"
  /** NO_MATCH: nenhum resultado parecido com o pedido. */
  | "NOT_FOUND"
  /** LOW_CONFIDENCE: havia faixas com o título, mas de outro artista/versão, ou empate. */
  | "LOW_CONFIDENCE"
  /** Achou a faixa, mas a licença não permite enviar (ou exige alterar uma ND). */
  | "NOT_AUTHORIZED"
  /** DOWNLOAD_UNAVAILABLE: achou a faixa, mas a fonte não oferece o arquivo (sem download, 403/404/410, domínio não liberado). */
  | "DOWNLOAD_UNAVAILABLE"
  /** DOWNLOAD_FAILED: achou a faixa, mas o download falhou por motivo técnico (rede, 5xx, tempo). */
  | "DOWNLOAD_FAILED"
  | "TOO_LARGE"
  | "TOO_LONG"
  | "INVALID_AUDIO"
  /** Link direto recusado: links desligados, site fora da lista, endereço interno, protocolo/porta. */
  | "URL_NOT_ALLOWED"
  /** Link liberado, mas o download falhou (404, fora do ar, tempo esgotado). */
  | "URL_UNREACHABLE"
  /** Todas as fontes consultadas falharam (fora do ar, cota, rede). */
  | "SOURCE_UNAVAILABLE"
  /** Prazo total do pedido (MUSIC_REQUEST_TIMEOUT_MS) acabou: tudo foi cancelado. */
  | "TIMED_OUT"
  /** Limite de downloads por hora do bot inteiro (protege a cota das fontes). */
  | "GLOBAL_LIMIT"
  | "SEND_FAILED"
  | "INTERNAL";

export class MusicError extends Error {
  readonly code: MusicErrorCode;
  constructor(code: MusicErrorCode, message: string, opts?: { cause?: unknown }) {
    super(message, opts);
    this.name = "MusicError";
    this.code = code;
  }
}

/** Resposta HTTP fora de 2xx (ou erro lógico de uma API, com o status equivalente). */
export class HttpError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.name = "HttpError";
    this.status = status;
  }
}

/** Status que indicam cota/limite/credencial: a fonte entra em pausa (cooldown). */
export function isThrottleStatus(status: number): boolean {
  return status === 403 || status === 429;
}

export function toMusicError(e: unknown): MusicError {
  if (e instanceof MusicError) return e;
  return new MusicError("INTERNAL", e instanceof Error ? e.message : String(e), { cause: e });
}

/** Erro para um pedido cancelado (prazo esgotado ou bot encerrando). */
export function cancelledError(signal: AbortSignal): MusicError {
  return new MusicError("TIMED_OUT", "pedido cancelado", { cause: signal.reason });
}

/** Estado do pedido para o log (o que de fato aconteceu). */
export type MusicState =
  | "SEARCHING"
  | "CANDIDATES_FOUND"
  | "NO_MATCH"
  | "LOW_CONFIDENCE"
  | "SEARCH_FAILED"
  | "DOWNLOAD_UNAVAILABLE"
  | "DOWNLOAD_FAILED"
  | "VALIDATION_FAILED"
  | "DELIVERY_FAILED"
  | "CANCELLED"
  | "REJECTED"
  | "COMPLETED";

/** Estado final correspondente a um código de erro. */
export function stateOf(code: MusicErrorCode): MusicState {
  switch (code) {
    case "NOT_FOUND":
      return "NO_MATCH";
    case "LOW_CONFIDENCE":
      return "LOW_CONFIDENCE";
    case "SOURCE_UNAVAILABLE":
      return "SEARCH_FAILED";
    case "NOT_AUTHORIZED":
    case "DOWNLOAD_UNAVAILABLE":
    case "TOO_LARGE":
    case "TOO_LONG":
    case "URL_NOT_ALLOWED":
      return "DOWNLOAD_UNAVAILABLE";
    case "DOWNLOAD_FAILED":
    case "URL_UNREACHABLE":
      return "DOWNLOAD_FAILED";
    case "INVALID_AUDIO":
      return "VALIDATION_FAILED";
    case "SEND_FAILED":
      return "DELIVERY_FAILED";
    case "TIMED_OUT":
      return "CANCELLED";
    default:
      return "REJECTED";
  }
}
