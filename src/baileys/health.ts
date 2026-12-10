/**
 * Saúde da conexão com o WhatsApp (FASE 1: só observa e loga; não age).
 *
 * "Conectado" (connection === "open") não garante que o bot funciona: o
 * socket pode estar aberto e mudo, ou recebendo mensagens que não consegue
 * descriptografar (sessão corrompida). Este monitor separa os dois casos.
 *
 * Privacidade: só contadores, tempos e categorias fixas. Nenhum JID, id de
 * mensagem, nome, conteúdo ou texto de erro bruto é guardado ou logado.
 */
import type { Logger } from "../util/logger.ts";
import type { ProcessingSnapshot } from "./inflight.ts";

export type HealthVerdict = "connecting" | "closed" | "healthy" | "silent" | "stalled" | "decrypt-failing";

/** Categoria fixa da falha de descriptografia (a partir do texto do Baileys, nunca repassado). */
export type DecryptFailureKind = "missing-keys" | "absent" | "no-session" | "bad-mac" | "other";

/** Valor de proto.WebMessageInfo.StubType.CIPHERTEXT (mensagem que não pôde ser descriptografada). */
export const STUB_CIPHERTEXT = 2;

export function classifyDecryptFailure(text: string | undefined): DecryptFailureKind {
  const t = (text ?? "").toLowerCase();
  if (t.includes("key used already or never filled")) return "missing-keys";
  if (t.includes("message absent from node")) return "absent";
  if (t.includes("no session") || t.includes("no matching sessions") || t.includes("no senderkeyrecord")) return "no-session";
  if (t.includes("bad mac")) return "bad-mac";
  return "other";
}

interface Window {
  frames: number;
  /** Quadros com tag "message" (mensagem chegando pelo socket, antes do Baileys tratar). */
  messageFrames: number;
  upserts: number;
  messages: number;
  decryptedOk: number;
  decryptFailures: Record<DecryptFailureKind, number>;
  decryptErrorLines: number;
}

const zeroWindow = (): Window => ({
  frames: 0,
  messageFrames: 0,
  upserts: 0,
  messages: 0,
  decryptedOk: 0,
  decryptFailures: { "missing-keys": 0, absent: 0, "no-session": 0, "bad-mac": 0, other: 0 },
  decryptErrorLines: 0,
});

/**
 * Falhas que indicam sessão/chaves com problema. "absent" fica de fora: é a
 * mensagem que o servidor entrega sem conteúdo cifrado (ex.: anúncios), não
 * um defeito da sessão do bot.
 */
const sumFailures = (w: Window) => Object.entries(w.decryptFailures).reduce((a, [k, n]) => (k === "absent" ? a : a + n), 0);

export interface HealthOptions {
  now?: () => number;
  /** Socket aberto sem nenhum quadro por mais que isso = "silent". O keep-alive do Baileys gera tráfego a cada 30 s. Padrão 120 s. */
  silentAfterMs?: number;
  /** Falhas de descriptografia na janela, sem nenhuma mensagem legível, para "decrypt-failing". Padrão 3. */
  decryptFailThreshold?: number;
  /**
   * "stalled": chegaram quadros de mensagem pelo socket, mas o Baileys não
   * entregou nenhum messages.upsert há mais que isso. O socket parece vivo
   * (keep-alive), mas as mensagens não chegam ao bot. Padrão 120 s.
   */
  stalledAfterMs?: number;
  /** Mínimo de quadros de mensagem sem upsert para "stalled" (evita alarme por um quadro avulso). Padrão 3. */
  stalledMinFrames?: number;
}

/** Evento mínimo de socket (o `sock.ws` do Baileys é um EventEmitter). */
export interface FrameSource {
  on(event: "frame", fn: (...args: unknown[]) => void): unknown;
}

interface UpsertLike {
  type?: string;
  messages: Array<{ message?: unknown; messageStubType?: number | null; messageStubParameters?: (string | null)[] | null }>;
}

export class ConnectionHealth {
  private readonly now: () => number;
  private readonly silentAfterMs: number;
  private readonly decryptFailThreshold: number;
  private readonly stalledAfterMs: number;
  private readonly stalledMinFrames: number;
  private readonly startedAt: number;
  private generation = 0;
  private state: "connecting" | "open" | "closed" = "connecting";
  private openedAt: number | undefined;
  private lastFrameAt: number | undefined;
  private lastUpsertAt: number | undefined;
  /** Quadros de mensagem desde o último upsert (deste socket) e quando chegou o primeiro deles. */
  private unmatchedMsgFrames = 0;
  private firstUnmatchedMsgFrameAt: number | undefined;
  private lastMessageFrameAt: number | undefined;
  private lastDecryptedAt: number | undefined;
  private lastCloseCode: number | undefined;
  private opens = 0;
  private closes = 0;
  private offlineDelivered: boolean | undefined;
  private window: Window = zeroWindow();
  private totals: Window = zeroWindow();
  private windowStartedAt: number;

  constructor(opts: HealthOptions = {}) {
    this.now = opts.now ?? Date.now;
    this.silentAfterMs = opts.silentAfterMs ?? 120_000;
    this.decryptFailThreshold = opts.decryptFailThreshold ?? 3;
    this.stalledAfterMs = opts.stalledAfterMs ?? 120_000;
    this.stalledMinFrames = opts.stalledMinFrames ?? 3;
    this.startedAt = this.now();
    this.windowStartedAt = this.startedAt;
  }

  /** Socket novo: passa a contar os quadros só dele. */
  attach(ws: FrameSource): void {
    const gen = ++this.generation;
    this.state = "connecting";
    this.openedAt = undefined;
    this.offlineDelivered = undefined;
    this.unmatchedMsgFrames = 0;
    this.firstUnmatchedMsgFrameAt = undefined;
    ws.on("frame", (frame?: unknown) => {
      if (gen !== this.generation) return;
      const t = this.now();
      this.lastFrameAt = t;
      this.window.frames++;
      this.totals.frames++;
      // Só a tag do nó (nunca atributos ou conteúdo).
      if ((frame as { tag?: unknown } | undefined)?.tag === "message") {
        this.lastMessageFrameAt = t;
        this.window.messageFrames++;
        this.totals.messageFrames++;
        if (this.unmatchedMsgFrames++ === 0) this.firstUnmatchedMsgFrameAt = t;
      }
    });
  }

  onConnectionUpdate(u: { connection?: string; lastDisconnect?: { error?: unknown }; receivedPendingNotifications?: boolean }): void {
    if (u.receivedPendingNotifications !== undefined) this.offlineDelivered = u.receivedPendingNotifications;
    if (u.connection === "open") {
      this.state = "open";
      this.openedAt = this.now();
      this.opens++;
    } else if (u.connection === "close") {
      this.state = "closed";
      this.closes++;
      const code = (u.lastDisconnect?.error as { output?: { statusCode?: unknown } } | undefined)?.output?.statusCode;
      this.lastCloseCode = typeof code === "number" ? code : undefined;
    } else if (u.connection === "connecting") {
      this.state = "connecting";
    }
  }

  onUpsert(upsert: UpsertLike): void {
    const t = this.now();
    this.lastUpsertAt = t;
    this.unmatchedMsgFrames = 0;
    this.firstUnmatchedMsgFrameAt = undefined;
    for (const w of [this.window, this.totals]) w.upserts++;
    for (const m of upsert.messages ?? []) {
      for (const w of [this.window, this.totals]) w.messages++;
      if (m.messageStubType === STUB_CIPHERTEXT) {
        const kind = classifyDecryptFailure(m.messageStubParameters?.[0] ?? undefined);
        for (const w of [this.window, this.totals]) w.decryptFailures[kind]++;
      } else if (m.message) {
        this.lastDecryptedAt = t;
        for (const w of [this.window, this.totals]) w.decryptedOk++;
      }
    }
  }

  /** Linhas de erro do Baileys (só o texto fixo; ver baileys/logger.ts). */
  onBaileysError(text: string): void {
    if (!/failed to decrypt/i.test(text)) return;
    for (const w of [this.window, this.totals]) w.decryptErrorLines++;
  }

  verdict(): HealthVerdict {
    if (this.state !== "open") return this.state === "closed" ? "closed" : "connecting";
    const t = this.now();
    const since = this.lastFrameAt ?? this.openedAt ?? t;
    if (t - since > this.silentAfterMs) return "silent";
    if (this.unmatchedMsgFrames >= this.stalledMinFrames && this.firstUnmatchedMsgFrameAt !== undefined) {
      // Conta a partir da abertura se o quadro veio antes (fila offline).
      const from = Math.max(this.firstUnmatchedMsgFrameAt, this.openedAt ?? this.firstUnmatchedMsgFrameAt);
      if (t - from > this.stalledAfterMs) return "stalled";
    }
    if (sumFailures(this.window) >= this.decryptFailThreshold && this.window.decryptedOk === 0) return "decrypt-failing";
    return "healthy";
  }

  snapshot(): Record<string, unknown> {
    const t = this.now();
    const ago = (at: number | undefined) => (at === undefined ? undefined : Math.round((t - at) / 1000));
    return {
      verdict: this.verdict(),
      state: this.state,
      openForSec: ago(this.openedAt),
      opens: this.opens,
      closes: this.closes,
      lastCloseCode: this.lastCloseCode,
      offlineDelivered: this.offlineDelivered,
      lastFrameSecAgo: ago(this.lastFrameAt),
      lastUpsertSecAgo: ago(this.lastUpsertAt),
      lastMessageFrameSecAgo: ago(this.lastMessageFrameAt),
      messageFramesWithoutUpsert: this.unmatchedMsgFrames,
      lastDecryptedSecAgo: ago(this.lastDecryptedAt),
      windowSec: Math.round((t - this.windowStartedAt) / 1000),
      window: structuredClone(this.window),
      totals: structuredClone(this.totals),
      uptimeSec: Math.round((t - this.startedAt) / 1000),
    };
  }

  /** Snapshot + começa uma janela nova. */
  report(): Record<string, unknown> {
    const s = this.snapshot();
    this.window = zeroWindow();
    this.windowStartedAt = this.now();
    return s;
  }
}

/**
 * Log periódico da saúde (HEALTH_LOG_INTERVAL_S, padrão 300; 0 desliga).
 * Veredito diferente de "healthy" vai como warn. Timer `unref`.
 */
export interface HealthMonitorOptions {
  /** Campos extras em cada linha (ex.: contadores do armazenamento da sessão). Só números/categorias. */
  extra?: () => Record<string, unknown>;
  /** Relatórios seguidos com "decrypt-failing" para declarar a sessão degradada. Padrão 2. */
  degradedAfterReports?: number;
  /** Mensagens em tratamento (InFlightTracker); entra no relatório como `processing`. */
  processing?: { snapshot(): ProcessingSnapshot };
  /** Mensagem em tratamento há mais que isso gera aviso no relatório. Padrão 5 min. */
  processingStuckAfterMs?: number;
}

/** Texto fixo do aviso de tratamento preso (também usado nos testes). */
export const PROCESSING_STUCK_MSG =
  "processamento: mensagem em tratamento há muito tempo (a conexão entrega, mas o bot não termina de tratar)";

/** Texto fixo do alerta de sessão degradada (também usado nos testes). */
export const SESSION_DEGRADED_MSG =
  "sessão degradada: conectado, mas as mensagens não estão sendo descriptografadas. Se continuar, defina BAILEYS_RESET_SESSION com um valor novo e reinicie (a pasta antiga é guardada, não apagada) para parear de novo";

export function startHealthMonitor(log: Logger, health: ConnectionHealth, intervalMs = 300_000, opts: HealthMonitorOptions = {}): () => void {
  if (!(intervalMs > 0)) return () => {};
  const degradedAfter = Math.max(1, opts.degradedAfterReports ?? 2);
  let failingStreak = 0;
  const timer = setInterval(() => {
    const processing = opts.processing?.snapshot();
    const s: Record<string, unknown> = { ...health.report(), ...(opts.extra?.() ?? {}), ...(processing ? { processing } : {}) };
    if (s.verdict === "healthy") log.info("saúde da conexão", s);
    else log.warn("saúde da conexão: atenção", s);
    failingStreak = s.verdict === "decrypt-failing" ? failingStreak + 1 : 0;
    // Uma vez por sequência: o aviso fica visível sem inundar o log.
    const stuckSec = Math.round((opts.processingStuckAfterMs ?? 300_000) / 1000);
    if (processing?.oldestSec !== undefined && processing.oldestSec > stuckSec) {
      log.warn(PROCESSING_STUCK_MSG, { inFlight: processing.inFlight, oldestSec: processing.oldestSec });
    }
    if (failingStreak === degradedAfter) log.error(SESSION_DEGRADED_MSG, { reports: failingStreak, windowSec: s.windowSec, decryptFailures: (s.window as Window | undefined)?.decryptFailures });
  }, intervalMs);
  timer.unref();
  return () => clearInterval(timer);
}
