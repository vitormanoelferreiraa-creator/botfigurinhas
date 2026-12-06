/**
 * Atende o comando de música ("NOME.msc") nas conversas autorizadas.
 * Mesmo ciclo de vida da figurinha: filtro antes de qualquer efeito,
 * deduplicação, leitura, ⏳, fila com limite de concorrência, resposta
 * citando o pedido, ✅/❌ e limpeza dos temporários.
 */
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { replyChat, type InboundEvent } from "../bot/events.ts";
import type { MessageHandler } from "../bot/MessageRouter.ts";
import { Semaphore } from "../util/Semaphore.ts";
import { errorFields, silentLogger, type Logger } from "../util/logger.ts";
import { directUrlOf, MAX_QUERY_LENGTH, MAX_URL_LENGTH, parseMusicCommand } from "./command.ts";
import { cancelledError, MusicError, stateOf, toMusicError } from "./errors.ts";
import { MUSIC_MESSAGES } from "./messages.ts";
import type { MusicService } from "./MusicService.ts";
import { RateLimiter } from "./RateLimiter.ts";
import type { MusicChatPort, ObtainedAudio } from "./types.ts";

type TextEvent = Extract<InboundEvent, { kind: "text" }>;

export interface MusicBotDeps {
  chat: MusicChatPort;
  service: Pick<MusicService, "obtain" | "obtainFromUrl">;
  /** Mesma lista de conversas autorizadas da figurinha. */
  allowedChats: { has(chatId: string): boolean };
  /** Pasta dos temporários (uma subpasta por pedido, apagada no fim). */
  workRoot: string;
  suffix: string;
  maxConcurrent?: number;
  rateLimiter?: RateLimiter;
  /** Limite do bot inteiro (chave única), ex.: 60 por hora. */
  globalLimiter?: RateLimiter;
  /** Prazo total de um pedido (busca + download + conversão), em ms. Padrão 120 s. */
  requestTimeoutMs?: number;
  logger?: Logger;
}

export class MusicBot implements MessageHandler {
  private readonly d: MusicBotDeps;
  private readonly log: Logger;
  private readonly limiter: Semaphore;
  private readonly rate: RateLimiter;
  private readonly seen = new Set<string>();
  private workRootReady: Promise<void> | undefined;

  constructor(deps: MusicBotDeps) {
    this.d = deps;
    this.log = (deps.logger ?? silentLogger).child({ component: "music" });
    this.limiter = new Semaphore(deps.maxConcurrent ?? 2);
    this.rate = deps.rateLimiter ?? new RateLimiter(3);
  }

  /** Texto terminado com o sufixo, numa conversa autorizada. Nada mais é tocado. */
  accepts(event: InboundEvent): boolean {
    if (event.kind !== "text") return false;
    if (!this.d.allowedChats.has(replyChat(event))) return false;
    return parseMusicCommand(event.body, this.d.suffix).matched;
  }

  private firstTime(id: string): boolean {
    if (this.seen.has(id)) return false;
    this.seen.add(id);
    if (this.seen.size > 2000) this.seen.delete(this.seen.values().next().value!);
    return true;
  }

  async handle(event: InboundEvent): Promise<void> {
    if (!this.accepts(event)) return;
    const e = event as TextEvent;
    if (!this.firstTime(e.messageId)) {
      this.log.info("pedido de música ignorado: repetido", { reason: "duplicate" });
      return;
    }
    const chat = replyChat(e);
    const reply = (body: string) => this.d.chat.sendText(chat, body, { replyTo: e.messageId });
    void this.d.chat.markRead(e.messageId).catch(() => {});

    const cmd = parseMusicCommand(e.body, this.d.suffix);
    const query = cmd.matched ? cmd.query : "";
    try {
      if (!query) {
        await reply(MUSIC_MESSAGES.help(this.d.suffix));
        return;
      }
      if (query.length > (directUrlOf(query) ? MAX_URL_LENGTH : MAX_QUERY_LENGTH)) {
        throw new MusicError("QUERY_TOO_LONG", "pedido longo demais");
      }
      if (!this.rate.take(e.from)) throw new MusicError("RATE_LIMITED", "limite por pessoa");
      if (this.d.globalLimiter && !this.d.globalLimiter.take("*")) {
        throw new MusicError("GLOBAL_LIMIT", "limite global por hora");
      }
    } catch (err) {
      await this.fail(chat, e.messageId, err, false);
      return;
    }

    if (this.limiter.pending > 0) await reply(MUSIC_MESSAGES.busy).catch(() => {});
    await this.limiter.run(() => this.process(chat, e.messageId, query));
  }

  private async process(chat: string, messageId: string, query: string): Promise<void> {
    const started = Date.now();
    const url = directUrlOf(query);
    const kind = url ? "link" : "pesquisa";
    this.log.info("pedido de música", { kind, queryLength: query.length });
    await this.d.chat.sendReaction(chat, messageId, "⏳").catch(() => {});
    const signal = AbortSignal.timeout(this.d.requestTimeoutMs ?? 120_000);
    let workDir: string | undefined;
    try {
      await this.prepareWorkRoot();
      workDir = await mkdtemp(join(this.d.workRoot, "req-"));
      const audio = url
        ? await this.d.service.obtainFromUrl(url, workDir, signal)
        : await this.d.service.obtain(query, workDir, signal);
      if (signal.aborted) throw cancelledError(signal);
      await this.deliver(chat, messageId, audio);

      const lic = audio.candidate.license;
      const licenseLabel =
        !lic || lic === "unknown"
          ? "unknown"
          : lic.kind === "cc"
            ? lic.code
            : lic.kind;

      this.log.info("pedido de música concluído", {
        result: "sent",
        state: "COMPLETED",
        kind,
        source: audio.candidate.sourceId,
        license: licenseLabel,
        bytes: audio.file.bytes,
        durationSec: Math.round(audio.file.durationSec),
        converted: audio.file.converted,
        ms: Date.now() - started,
      });
    } catch (err) {
      const e = signal.aborted && !(err instanceof MusicError) ? cancelledError(signal) : err;
      await this.fail(chat, messageId, e, true, { kind, ms: Date.now() - started });
    } finally {
      if (workDir) await rm(workDir, { recursive: true, force: true }).catch(() => {});
    }
  }

  private prepareWorkRoot(): Promise<void> {
    this.workRootReady ??= rm(this.d.workRoot, { recursive: true, force: true })
      .catch(() => {})
      .then(() => mkdir(this.d.workRoot, { recursive: true }))
      .then(() => undefined)
      .catch((e: unknown) => {
        this.workRootReady = undefined;
        throw e;
      });
    return this.workRootReady;
  }

  private async deliver(chat: string, messageId: string, a: ObtainedAudio): Promise<void> {
    const { chat: api } = this.d;
    try {
      await api.sendAudio(chat, a.file.path, {
        mimetype: a.file.mimetype,
        replyTo: messageId,
        seconds: Math.round(a.file.durationSec),
      });
    } catch (e) {
      throw new MusicError("SEND_FAILED", "falha ao enviar o áudio", { cause: e });
    }
    this.log.info("música: áudio enviado", { source: a.candidate.sourceId, bytes: a.file.bytes });
    await api
      .sendText(chat, MUSIC_MESSAGES.credits(a), { replyTo: messageId })
      .catch((e) => this.log.warn("música: falha ao enviar os créditos", errorFields(e)));
    await api.sendReaction(chat, messageId, "✅").catch(() => {});
  }

  private async fail(
    chat: string,
    messageId: string,
    err: unknown,
    react: boolean,
    extra: Record<string, unknown> = {},
  ): Promise<void> {
    const me = toMusicError(err);
    const log = me.code === "INTERNAL" || me.code === "SEND_FAILED" ? this.log.error : this.log.warn;
    log("pedido de música falhou", {
      result: "failed",
      state: stateOf(me.code),
      code: me.code,
      ...extra,
      ...errorFields(me.cause ?? me),
    });
    const text = MUSIC_MESSAGES.errors[me.code];
    if (text) await this.d.chat.sendText(chat, text, { replyTo: messageId }).catch(() => {});
    if (react) await this.d.chat.sendReaction(chat, messageId, "❌").catch(() => {});
  }
}