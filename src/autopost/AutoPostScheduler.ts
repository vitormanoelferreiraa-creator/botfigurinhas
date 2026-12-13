import { errorFields, silentLogger, type Logger } from "../util/logger.ts";
import type { AutoPostConfig } from "./config.ts";
import { planCycle, shuffle } from "./planCycle.ts";
import type { Candidate, CandidateSource, StickerPayload, StickerPublisher } from "./types.ts";

const DAY_MS = 24 * 3600_000;
/** Falhas seguidas que encerram o ciclo (provável conexão caída). */
const MAX_CONSECUTIVE_FAILS = 3;
/** Substitutas tentadas quando uma figurinha não carrega (ex.: download do Telegram falhou). */
const MAX_LOAD_RETRIES = 2;
/** Pausa entre o aviso e a primeira figurinha. */
const ANNOUNCE_LEAD_MS = 10_000;

type Timer = ReturnType<typeof setTimeout>;

export interface SchedulerDeps {
  config: Pick<AutoPostConfig, "intervalMin" | "perCycle" | "gapMinSec" | "gapMaxSec" | "soundShare" | "repeatDays" | "quietStartHour" | "quietEndHour" | "tzOffsetMin" | "runOnStartSec"> & {
    /** Aviso antes da primeira figurinha ({n} = quantidade, {min} = minutos). Ausente = sem aviso. */
    announceText?: string | undefined;
    /** Máximo de figurinhas "pesadas" (vídeo convertido) por ciclo. Padrão: sem limite. */
    maxHeavyPerCycle?: number;
  };
  /** Fontes de figurinhas (acervo do grupo, Telegram…). */
  sources: CandidateSource[];
  publisher: StickerPublisher;
  /** Conversas de destino (lidas a cada ciclo). */
  targets: () => string[];
  logger?: Logger;
  now?: () => number;
  rng?: () => number;
  setTimer?: (fn: () => void, ms: number) => Timer;
  clearTimer?: (t: Timer) => void;
}

export interface CycleReport {
  status: "sent" | "quiet" | "empty" | "busy" | "aborted" | "stopped";
  planned: number;
  sent: number;
  failed: number;
}

/** Próximo horário de ciclo, alinhado à meia-noite local (ex.: 0h, 4h, 8h…). */
export function nextSlot(nowMs: number, intervalMin: number, tzOffsetMin: number): number {
  const interval = intervalMin * 60_000;
  const local = nowMs + tzOffsetMin * 60_000;
  const dayStart = Math.floor(local / DAY_MS) * DAY_MS;
  let next = dayStart + (Math.floor((local - dayStart) / interval) + 1) * interval;
  if (next > dayStart + DAY_MS) next = dayStart + DAY_MS;
  return next - tzOffsetMin * 60_000;
}

/** Texto do aviso: troca {n} pela quantidade e {min} pelos minutos estimados do ciclo. */
export function announceMessage(template: string, count: number, gapMinSec: number, gapMaxSec: number): string {
  const sec = ANNOUNCE_LEAD_MS / 1000 + Math.max(0, count - 1) * ((gapMinSec + gapMaxSec) / 2);
  const min = Math.max(1, Math.round(sec / 60));
  return template.replace(/\{n\}/g, String(count)).replace(/\{min\}/g, String(min));
}

/** A hora local está no horário de silêncio [início, fim)? Aceita faixa que passa da meia-noite. */
export function isQuietHour(nowMs: number, startHour: number, endHour: number, tzOffsetMin: number): boolean {
  if (startHour === endHour) return false;
  const h = new Date(nowMs + tzOffsetMin * 60_000).getUTCHours();
  return startHour < endHour ? h >= startHour && h < endHour : h >= startHour || h < endHour;
}

/**
 * Ciclo de figurinhas automáticas: a cada `intervalMin`, sorteia `perCycle`
 * figurinhas das fontes e envia UMA DE CADA VEZ, com um intervalo sorteado
 * entre `gapMinSec` e `gapMaxSec` (nunca em rajada). Pula o horário de
 * silêncio. Nunca roda dois ciclos ao mesmo tempo.
 */
export class AutoPostScheduler {
  private readonly d: SchedulerDeps;
  private readonly log: Logger;
  private readonly now: () => number;
  private readonly rng: () => number;
  private readonly setTimer: (fn: () => void, ms: number) => Timer;
  private readonly clearTimer: (t: Timer) => void;
  private timer: Timer | undefined;
  private waitTimer: { t: Timer; resolve: () => void } | undefined;
  private running = false;
  private started = false;
  /** stop() foi chamado: encerra o ciclo em andamento e não agenda outro. */
  private halted = false;

  constructor(d: SchedulerDeps) {
    this.d = d;
    this.log = d.logger ?? silentLogger;
    this.now = d.now ?? Date.now;
    this.rng = d.rng ?? Math.random;
    this.setTimer = d.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
    this.clearTimer = d.clearTimer ?? ((t) => clearTimeout(t));
  }

  start(): void {
    if (this.started) return;
    this.started = true;
    this.halted = false;
    const first = this.d.config.runOnStartSec;
    if (first > 0) {
      this.log.info("figurinhas automáticas: ciclo de teste agendado", { inSec: first });
      this.arm(first * 1000, true);
    } else {
      this.armNext();
    }
  }

  stop(): void {
    this.started = false;
    this.halted = true;
    if (this.timer) this.clearTimer(this.timer);
    this.timer = undefined;
    if (this.waitTimer) {
      this.clearTimer(this.waitTimer.t);
      this.waitTimer.resolve();
      this.waitTimer = undefined;
    }
  }

  private armNext(): void {
    const at = nextSlot(this.now(), this.d.config.intervalMin, this.d.config.tzOffsetMin);
    this.log.info("figurinhas automáticas: próximo ciclo", { at: new Date(at).toISOString() });
    this.arm(Math.max(1000, at - this.now()), false);
  }

  private arm(ms: number, ignoreQuiet: boolean): void {
    if (!this.started) return;
    const t = this.setTimer(() => {
      this.timer = undefined;
      void this.runCycle({ ignoreQuiet })
        .catch((e) => this.log.error("figurinhas automáticas: falha no ciclo", errorFields(e)))
        .finally(() => this.armNext());
    }, ms);
    (t as { unref?: () => void }).unref?.();
    this.timer = t;
  }

  /** Espera cancelável (stop() encerra a espera na hora). */
  private wait(ms: number): Promise<void> {
    if (ms <= 0) return Promise.resolve();
    return new Promise((resolve) => {
      const t = this.setTimer(() => {
        this.waitTimer = undefined;
        resolve();
      }, ms);
      (t as { unref?: () => void }).unref?.();
      this.waitTimer = { t, resolve };
    });
  }

  async runCycle(opts: { ignoreQuiet?: boolean } = {}): Promise<CycleReport> {
    const c = this.d.config;
    const report: CycleReport = { status: "sent", planned: 0, sent: 0, failed: 0 };
    if (this.running) {
      this.log.warn("figurinhas automáticas: ciclo anterior ainda em andamento; pulando");
      return { ...report, status: "busy" };
    }
    if (!opts.ignoreQuiet && isQuietHour(this.now(), c.quietStartHour, c.quietEndHour, c.tzOffsetMin)) {
      this.log.info("figurinhas automáticas: horário de silêncio; ciclo pulado");
      return { ...report, status: "quiet" };
    }
    this.running = true;
    try {
      const targets = this.d.targets();
      const all: Candidate[] = [];
      const bySource: Record<string, number> = {};
      for (const src of this.d.sources) {
        let list: Candidate[] = [];
        try {
          list = await src.candidates(c.repeatDays);
        } catch (e) {
          this.log.warn("figurinhas automáticas: fonte indisponível", { source: src.name, ...errorFields(e) });
        }
        bySource[src.name] = list.length;
        all.push(...list);
      }
      const maxHeavy = c.maxHeavyPerCycle ?? Infinity;
      const picked = planCycle(all, c.perCycle, c.soundShare, this.rng, maxHeavy);
      let heavyLeft = maxHeavy - picked.filter((p) => p.heavy).length;
      const chosen = new Set(picked.map((p) => p.key));
      const spares = shuffle(all.filter((x) => !chosen.has(x.key)), this.rng);
      report.planned = picked.length;
      if (!picked.length || !targets.length) {
        this.log.warn("figurinhas automáticas: nada para enviar", { disponiveis: bySource, destinos: targets.length });
        return { ...report, status: "empty" };
      }
      if (picked.length < c.perCycle) {
        this.log.warn("figurinhas automáticas: fontes insuficientes para o ciclo completo", { pedidas: c.perCycle, disponiveis: bySource });
      }
      const sounds = picked.filter((p) => p.sound).length;
      this.log.info("figurinhas automáticas: ciclo iniciado", { planned: picked.length, withSound: sounds, withoutSound: picked.length - sounds, disponiveis: bySource, destinos: targets.length });

      // Intervalo sorteado entre gapMin e gapMax, contado do envio anterior
      // (o tempo de baixar/converter a próxima já entra na conta).
      let consecutiveFails = 0;
      let lastAt = this.now();
      // Aviso no grupo antes da primeira figurinha. Falhar não interrompe o ciclo.
      let leadMs = 0;
      const announce = this.d.publisher.announce?.bind(this.d.publisher);
      if (c.announceText && announce) {
        const text = announceMessage(c.announceText, picked.length, c.gapMinSec, c.gapMaxSec);
        for (const chat of targets) {
          try {
            await announce(chat, text);
          } catch (e) {
            this.log.warn("figurinhas automáticas: aviso não enviado", errorFields(e));
          }
        }
        lastAt = this.now();
        leadMs = ANNOUNCE_LEAD_MS;
        if (this.halted) return { ...report, status: "stopped" };
      }
      for (let i = 0; i < picked.length; i++) {
        if (this.halted) return { ...report, status: "stopped" };

        // Carrega (o que vem de fora é baixado agora, só em memória). Falhou:
        // tenta uma substituta do mesmo tipo (com/sem som).
        let item: Candidate | undefined = picked[i]!;
        let payload: StickerPayload | undefined;
        for (let attempt = 0; item && attempt <= MAX_LOAD_RETRIES; attempt++) {
          try {
            payload = await item.load();
            break;
          } catch (e) {
            item.markFailed();
            this.log.warn("figurinhas automáticas: figurinha não carregou", { source: item.source, ...errorFields(e) });
            const sound = item.sound;
            if (item.heavy) heavyLeft++; // a vaga da que falhou volta
            const idx = spares.findIndex((x) => x.sound === sound && (!x.heavy || heavyLeft > 0));
            item = idx >= 0 ? spares.splice(idx, 1)[0] : undefined;
            if (item?.heavy) heavyLeft--;
          }
        }
        if (!item || !payload) {
          report.failed++;
          continue;
        }

        // Espera o restante do intervalo (a carga acima já consumiu parte dele).
        if (i > 0 || leadMs > 0) {
          const gapMs = i > 0 ? (c.gapMinSec + this.rng() * (c.gapMaxSec - c.gapMinSec)) * 1000 : leadMs;
          await this.wait(Math.round(gapMs - (this.now() - lastAt)));
          if (this.halted) return { ...report, status: "stopped" };
        }
        let ok = true;
        for (const chat of targets) {
          try {
            await this.d.publisher.publish(chat, payload);
          } catch (e) {
            ok = false;
            this.log.warn("figurinhas automáticas: falha ao enviar", { source: item.source, sound: item.sound, ...errorFields(e) });
          }
        }
        payload = undefined; // libera os bytes baixados
        lastAt = this.now();
        if (ok) {
          item.markPosted();
          report.sent++;
          consecutiveFails = 0;
        } else {
          item.markFailed();
          report.failed++;
          if (++consecutiveFails >= MAX_CONSECUTIVE_FAILS) {
            this.log.warn("figurinhas automáticas: falhas seguidas; ciclo encerrado (conexão?)", { sent: report.sent, failed: report.failed });
            return { ...report, status: "aborted" };
          }
        }
      }
      this.log.info("figurinhas automáticas: ciclo concluído", { sent: report.sent, failed: report.failed });
      return report;
    } finally {
      this.running = false;
    }
  }
}
