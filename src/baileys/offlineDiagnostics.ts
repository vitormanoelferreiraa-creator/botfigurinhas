/**
 * INSTRUMENTAÇÃO TEMPORÁRIA — diagnóstico da sincronização offline do Baileys.
 *
 * Só observa: registra listeners extras nos quadros do WebSocket (o
 * processamento do próprio Baileys não muda) e escreve contadores no log.
 * Desligue com BAILEYS_OFFLINE_DIAG=0 e remova este arquivo depois do diagnóstico.
 *
 * PRIVACIDADE: nunca registra JIDs, nomes, conteúdo, mídia nem credenciais.
 * Dos quadros só são lidos: a tag, a presença do atributo `offline`, o
 * atributo `type` de mensagens (ex.: "text"/"media"), as tags dos filhos de
 * `ib` e atributos NUMÉRICOS de `offline_preview`/`offline`.
 */
import type { Logger } from "../util/logger.ts";

/** Forma mínima de um quadro do protocolo (BinaryNode do Baileys). */
export interface FrameNode {
  tag: string;
  attrs: Record<string, string | undefined>;
  content?: unknown;
}

/** Forma mínima do WebSocket do Baileys (EventEmitter). */
export interface FrameSource {
  on(event: string, listener: (node: FrameNode) => void): unknown;
}

/** Linha de aviso do Baileys emitida quando o buffer de eventos é liberado à força (event-buffer.js). */
export const BUFFER_TIMEOUT_LINE = "Buffer timeout reached, auto-flushing";

export interface OfflineDiagOptions {
  /** Tempo sem `ib/offline` (fim da fila) até registrar timeout. Padrão: 30 s, igual ao buffer do Baileys. */
  timeoutMs?: number;
  now?: () => number;
}

type Phase = "connecting" | "syncing" | "done" | "timed-out";

const children = (node: FrameNode): FrameNode[] =>
  Array.isArray(node.content) ? (node.content as unknown[]).filter((c): c is FrameNode => !!c && typeof (c as FrameNode).tag === "string") : [];

/** Só atributos com valor inteiro (contagens); nada de JIDs ou textos. */
function numericAttrs(node: FrameNode | undefined): Record<string, number> {
  const out: Record<string, number> = {};
  for (const [k, v] of Object.entries(node?.attrs ?? {})) if (typeof v === "string" && /^\d{1,9}$/.test(v)) out[k] = Number(v);
  return out;
}

/** `type` de uma mensagem é um token curto do protocolo; qualquer outra coisa vira "other". */
const stanzaType = (v: string | undefined) => (v && /^[a-z_]{1,20}$/.test(v) ? v : v ? "other" : undefined);

export class OfflineSyncDiagnostics {
  private readonly log: Logger;
  private readonly timeoutMs: number;
  private readonly now: () => number;
  private generation = 0;
  private phase: Phase = "connecting";
  private connectedAt = 0;
  private syncStartedAt: number | undefined;
  private timer: NodeJS.Timeout | undefined;
  private bufferTimedOut = false;
  private counts = this.zero();

  constructor(logger: Logger, opts: OfflineDiagOptions = {}) {
    this.log = logger.child({ component: "offline-diag" });
    this.timeoutMs = opts.timeoutMs ?? 30_000;
    this.now = opts.now ?? Date.now;
  }

  private zero() {
    return {
      message: 0,
      messageOffline: 0,
      messageOnline: 0,
      ib: 0,
      ibChildren: {} as Record<string, number>,
      notification: 0,
      notificationOffline: 0,
      receipt: 0,
      receiptOffline: 0,
      call: 0,
      callOffline: 0,
      messagesAfterBufferTimeout: 0,
    };
  }

  /** Contadores e fase atuais (cópia). */
  snapshot() {
    return {
      phase: this.phase,
      bufferTimedOut: this.bufferTimedOut,
      sinceConnectMs: this.now() - this.connectedAt,
      ...structuredClone(this.counts),
    };
  }

  /** Chamar a cada socket novo (inclusive reconexão): zera contadores e escuta os quadros. */
  attach(ws: FrameSource): void {
    const gen = ++this.generation;
    this.clearTimer();
    this.phase = "connecting";
    this.connectedAt = this.now();
    this.syncStartedAt = undefined;
    this.bufferTimedOut = false;
    this.counts = this.zero();
    // Quadros de um socket antigo (já substituído) são ignorados.
    const live = (fn: (n: FrameNode) => void) => (n: FrameNode) => {
      if (gen === this.generation) {
        try {
          fn(n);
        } catch {
          /* diagnóstico nunca derruba o socket */
        }
      }
    };
    ws.on("CB:message", live((n) => this.onMessage(n)));
    ws.on("CB:notification", live((n) => this.onNotification(n)));
    ws.on("CB:ib", live((n) => this.onIb(n)));
    // receipt/call também ocupam o lote offline (o preview os conta): só totais.
    ws.on("CB:receipt", live((n) => this.countOffline(n, "receipt", "receiptOffline")));
    ws.on("CB:call", live((n) => this.countOffline(n, "call", "callOffline")));
    // Timeout medido desde a conexão: cobre também o caso de o offline_preview nunca chegar.
    this.armTimer(gen);
    this.log.info("diagnóstico offline: socket novo, contadores zerados", { generation: gen, timeoutMs: this.timeoutMs });
  }

  /** Recebe as linhas de aviso do Baileys (texto já sanitizado pela ponte de log). */
  onBaileysWarn(text: string): void {
    if (!text.includes(BUFFER_TIMEOUT_LINE) || this.bufferTimedOut) return;
    this.bufferTimedOut = true;
    this.log.warn("diagnóstico offline: Baileys liberou o buffer por timeout", this.snapshot());
  }

  stop(): void {
    this.generation++;
    this.clearTimer();
  }

  private onMessage(n: FrameNode): void {
    const offline = n.attrs.offline !== undefined;
    this.counts.message++;
    if (offline) this.counts.messageOffline++;
    else this.counts.messageOnline++;
    const fields = { n: this.counts.message, offline, stanzaType: stanzaType(n.attrs.type), phase: this.phase, sinceConnectMs: this.now() - this.connectedAt };
    if (this.bufferTimedOut) {
      this.counts.messagesAfterBufferTimeout++;
      this.log.info("diagnóstico offline: quadro de mensagem APÓS o timeout do buffer", fields);
    } else if (!offline) {
      // Mensagens em tempo real são raras: uma linha cada. As offline só entram nos totais.
      this.log.info("diagnóstico offline: quadro de mensagem (tempo real)", fields);
    }
  }

  private onNotification(n: FrameNode): void {
    this.counts.notification++;
    if (n.attrs.offline !== undefined) this.counts.notificationOffline++;
  }

  private countOffline(n: FrameNode, total: "receipt" | "call", offline: "receiptOffline" | "callOffline"): void {
    this.counts[total]++;
    if (n.attrs.offline !== undefined) this.counts[offline]++;
  }

  private onIb(n: FrameNode): void {
    this.counts.ib++;
    for (const c of children(n)) {
      const tag = /^[a-z_]{1,30}$/.test(c.tag) ? c.tag : "other";
      this.counts.ibChildren[tag] = (this.counts.ibChildren[tag] ?? 0) + 1;
      if (tag === "offline_preview") {
        this.syncStartedAt = this.now();
        if (this.phase === "connecting") this.phase = "syncing";
        this.log.info("diagnóstico offline: sincronização iniciada (offline_preview)", {
          preview: numericAttrs(c),
          sinceConnectMs: this.syncStartedAt - this.connectedAt,
        });
      } else if (tag === "offline") {
        const previous = this.phase;
        this.phase = "done";
        this.clearTimer();
        this.log.info("diagnóstico offline: sincronização concluída (ib/offline)", {
          offline: numericAttrs(c),
          previousPhase: previous,
          durationMs: this.syncStartedAt !== undefined ? this.now() - this.syncStartedAt : undefined,
          ...this.snapshot(),
        });
      }
    }
  }

  private armTimer(gen: number): void {
    this.timer = setTimeout(() => {
      if (gen !== this.generation || this.phase === "done") return;
      const previewSeen = this.syncStartedAt !== undefined;
      this.phase = "timed-out";
      this.log.warn("diagnóstico offline: TIMEOUT antes da conclusão (ib/offline não chegou)", {
        previewSeen,
        ...this.snapshot(),
      });
    }, this.timeoutMs);
    this.timer.unref?.();
  }

  private clearTimer(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
  }
}
