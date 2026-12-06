/**
 * Isola cada fonte externa: tempo limite por chamada e pausa (cooldown)
 * depois de 403/429 (cota estourada ou bloqueio). Durante a pausa a fonte é
 * pulada sem chamar a API — o resto do bot segue funcionando.
 */
import { HttpError, isThrottleStatus } from "./errors.ts";

export interface GuardOptions {
  timeoutMs: number;
  cooldownMs: number;
  now?: () => number;
}

export class SourceGuard {
  private pausedUntil = 0;
  private readonly timeoutMs: number;
  private readonly cooldownMs: number;
  private readonly now: () => number;

  constructor(opts: GuardOptions) {
    this.timeoutMs = opts.timeoutMs;
    this.cooldownMs = opts.cooldownMs;
    this.now = opts.now ?? Date.now;
  }

  /** true enquanto a fonte está em pausa por 403/429. */
  get paused(): boolean {
    return this.now() < this.pausedUntil;
  }

  /**
   * Executa `fn` com um AbortSignal de tempo limite (somado ao `outer`, o
   * cancelamento do pedido). Lança se a fonte está em pausa.
   */
  async run<T>(fn: (signal: AbortSignal) => Promise<T>, outer?: AbortSignal): Promise<T> {
    if (this.paused) throw new HttpError(429, "fonte em pausa (cooldown)");
    outer?.throwIfAborted();
    const timeout = AbortSignal.timeout(this.timeoutMs);
    try {
      return await fn(outer ? AbortSignal.any([timeout, outer]) : timeout);
    } catch (e) {
      if (e instanceof HttpError && isThrottleStatus(e.status)) this.pausedUntil = this.now() + this.cooldownMs;
      throw e;
    }
  }
}
