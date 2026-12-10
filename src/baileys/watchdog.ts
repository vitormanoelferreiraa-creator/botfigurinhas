/**
 * Watchdog da conexão: reinicia SÓ o socket (mesma sessão, nunca dois sockets
 * ao mesmo tempo) quando a conexão parece aberta mas não funciona.
 *
 * Gatilhos:
 *  - veredito "silent" do ConnectionHealth (socket aberto sem tráfego);
 *  - veredito "stalled": mensagens chegam pelo socket, mas o Baileys não as
 *    entrega ao bot (o WhatsApp mostra "conectado", mas o bot não responde);
 *  - prazos estourados em operações do WhatsApp (envio/download), N vezes
 *    dentro de uma janela: a conexão está "meio morta".
 *
 * NÃO age em "decrypt-failing": reiniciar o socket não conserta chaves da
 * sessão (isso fica com o alerta de sessão degradada). Nunca apaga a sessão.
 *
 * Limites: intervalo mínimo entre reinícios e teto por hora; passado o teto,
 * avisa uma vez e para de agir até a janela liberar (sem laço de reinícios).
 */
import type { Logger } from "../util/logger.ts";
import type { HealthVerdict } from "./health.ts";

export type RestartReason = "silent" | "stalled" | "timeouts";

export interface WatchdogOptions {
  health: { verdict(): HealthVerdict };
  /** Reinicia o socket; devolve false se não havia o que reiniciar (ex.: encerrando). */
  restart(reason: RestartReason): boolean;
  logger: Logger;
  now?: () => number;
  /** Prazos estourados dentro de `timeoutWindowMs` para reiniciar. Padrão 2. */
  timeoutsToRestart?: number;
  /** Padrão 10 min. */
  timeoutWindowMs?: number;
  /** Intervalo mínimo entre reinícios. Padrão 3 min (a nova conexão precisa de tempo). */
  cooldownMs?: number;
  /** Teto de reinícios por hora. Padrão 4. */
  maxRestartsPerHour?: number;
}

const HOUR_MS = 3600_000;

export class ConnectionWatchdog {
  private readonly o: Required<Omit<WatchdogOptions, "now">>;
  private readonly now: () => number;
  private timeouts: number[] = [];
  private restarts: number[] = [];
  private lastRestartAt = -Infinity;
  private capWarned = false;

  constructor(opts: WatchdogOptions) {
    this.now = opts.now ?? Date.now;
    this.o = {
      timeoutsToRestart: 2,
      timeoutWindowMs: 10 * 60_000,
      cooldownMs: 3 * 60_000,
      maxRestartsPerHour: 4,
      ...opts,
    };
  }

  /** Um prazo do WhatsApp estourou (BaileysChat.onTimeout). */
  onTimeout(): void {
    const t = this.now();
    this.timeouts = this.timeouts.filter((at) => t - at <= this.o.timeoutWindowMs);
    this.timeouts.push(t);
    if (this.timeouts.length >= this.o.timeoutsToRestart) this.tryRestart("timeouts", { timeoutsInWindow: this.timeouts.length });
  }

  /** Verificação periódica do veredito de saúde. */
  check(): void {
    const verdict = this.o.health.verdict();
    if (verdict === "silent" || verdict === "stalled") this.tryRestart(verdict, { verdict });
  }

  /** Verifica a cada `everyMs` (timer unref). Devolve a função que para. */
  start(everyMs = 30_000): () => void {
    const timer = setInterval(() => this.check(), everyMs);
    timer.unref();
    return () => clearInterval(timer);
  }

  private tryRestart(reason: RestartReason, fields: Record<string, unknown>): void {
    const t = this.now();
    if (t - this.lastRestartAt < this.o.cooldownMs) return;
    this.restarts = this.restarts.filter((at) => t - at < HOUR_MS);
    if (this.restarts.length >= this.o.maxRestartsPerHour) {
      if (!this.capWarned) {
        this.capWarned = true;
        this.o.logger.error("watchdog: limite de reinícios da conexão por hora atingido; parando de reiniciar até a janela liberar", {
          reason, restartsLastHour: this.restarts.length, ...fields,
        });
      }
      return;
    }
    this.capWarned = false;
    this.o.logger.warn("watchdog: conexão aberta mas sem funcionar; reiniciando só o socket (sessão mantida)", { reason, ...fields });
    if (!this.o.restart(reason)) return;
    this.lastRestartAt = t;
    this.restarts.push(t);
    this.timeouts = [];
  }
}
