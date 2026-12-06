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

export type HealthVerdict = "connecting" | "closed" | "healthy" | "silent" | "decrypt-failing";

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
  upserts: number;
  messages: number;
  decryptedOk: number;
  decryptFailures: Record<DecryptFailureKind, number>;
  decryptErrorLines: number;
}

const zeroWindow = (): Window => ({
  frames: 0,
  upserts: 0,
  messages: 0,
  decryptedOk: 0,
  decryptFailures: { "missing-keys": 0, absent: 0, "no-session": 0, "bad-mac": 0, other: 0 },
  decryptErrorLines: 0,
});

const sumFailures = (w: Window) => Object.values(w.decryptFailures).reduce((a, b) => a + b, 0);

export interface HealthOptions {
  now?: () => number;
  /** Socket aberto sem nenhum quadro por mais que isso = "silent". O keep-alive do Baileys gera tráfego a cada 30 s. Padrão 120 s. */
  silentAfterMs?: number;
  /** Falhas de descriptografia na janela, sem nenhuma mensagem legível, para "decrypt-failing". Padrão 3. */
  decryptFailThreshold?: number;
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
  private readonly startedAt: number;
  private generation = 0;
  private state: "connecting" | "open" | "closed" = "connecting";
  private openedAt: number | undefined;
  private lastFrameAt: number | undefined;
  private lastUpsertAt: number | undefined;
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
    this.startedAt = this.now();
    this.windowStartedAt = this.startedAt;
  }

  /** Socket novo: passa a contar os quadros só dele. */
  attach(ws: FrameSource): void {
    const gen = ++this.generation;
    this.state = "connecting";
    this.openedAt = undefined;
    this.offlineDelivered = undefined;
    ws.on("frame", () => {
      if (gen !== this.generation) return;
      this.lastFrameAt = this.now();
      this.window.frames++;
      this.totals.frames++;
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
export function startHealthMonitor(log: Logger, health: ConnectionHealth, intervalMs = 300_000): () => void {
  if (!(intervalMs > 0)) return () => {};
  const timer = setInterval(() => {
    const s = health.report();
    if (s.verdict === "healthy") log.info("saúde da conexão", s);
    else log.warn("saúde da conexão: atenção", s);
  }, intervalMs);
  timer.unref();
  return () => clearInterval(timer);
}
