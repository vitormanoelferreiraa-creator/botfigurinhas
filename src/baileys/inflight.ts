/**
 * Mensagens em tratamento pelo bot (do upsert até o fim do handle).
 *
 * Separa "a conexão parou" de "o tratamento travou": se o Baileys entrega as
 * mensagens mas alguma fica presa (download, ffmpeg, envio), aparece aqui.
 * Só contadores e tempos; nada de JID, id ou conteúdo.
 */
export interface ProcessingSnapshot {
  inFlight: number;
  /** Idade (s) da mensagem mais antiga ainda em tratamento. */
  oldestSec: number | undefined;
  started: number;
  finished: number;
}

export class InFlightTracker {
  private readonly now: () => number;
  private seq = 0;
  private readonly active = new Map<number, number>();
  private started = 0;
  private finished = 0;

  constructor(now: () => number = Date.now) {
    this.now = now;
  }

  /** Marca o início; devolve a função que marca o fim (chamar uma vez basta; repetir não conta de novo). */
  start(): () => void {
    const id = ++this.seq;
    this.active.set(id, this.now());
    this.started++;
    return () => {
      if (this.active.delete(id)) this.finished++;
    };
  }

  snapshot(): ProcessingSnapshot {
    let oldest: number | undefined;
    for (const at of this.active.values()) if (oldest === undefined || at < oldest) oldest = at;
    return {
      inFlight: this.active.size,
      oldestSec: oldest === undefined ? undefined : Math.round((this.now() - oldest) / 1000),
      started: this.started,
      finished: this.finished,
    };
  }
}
