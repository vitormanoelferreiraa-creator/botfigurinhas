import { join } from "node:path";
import { mkdir, writeFile, rm } from "node:fs/promises";
import { StickerError, type ProcessingJob } from "../domain/types.ts";
import type { SoundStickerComposer } from "../media/SoundStickerComposer.ts";
import { MediaCancelledError } from "../media/ffmpeg.ts";
import { parseSegmentCaption } from "../media/SegmentSelector.ts";
import type { StickerDeliveryService } from "../delivery/StickerDeliveryService.ts";
import { transition, type JobRepository } from "../storage/JobRepository.ts";
import type { ChatPort } from "./ChatPort.ts";
import { replyChat, type InboundEvent, type MessageEvent } from "./events.ts";
import { parseCommand } from "./command.ts";
import { formatJobReport } from "./jobReport.ts";
import { Semaphore } from "../util/Semaphore.ts";
import { errorFields, silentLogger, type Logger } from "../util/logger.ts";

/** Limite de download (a própria Cloud API limita vídeos a 16 MB). */
const MAX_INBOUND_BYTES = 20 * 1024 * 1024;

export const MESSAGES = {
  help: [
    "Oi! Eu transformo vídeos em *figurinhas animadas com o som original*. 🎬🔊",
    "",
    "É só me mandar um vídeo (ou GIF). Uso até 40 segundos.",
    "Para escolher o trecho, escreva na legenda:",
    "• `3` — começa no segundo 3",
    "• `1:05` — começa em 1min05s",
    "• `2-6` — do segundo 2 ao 6",
  ].join("\n"),
  onlyVideo: "Por enquanto eu só trabalho com vídeos e GIFs. Manda um vídeo aí! 🎬",
  noSound: "Esse trecho não tinha som, então mandei só a figurinha animada. 🔇",
  fallbackExplainer:
    "ℹ️ O WhatsApp ainda não permite que bots enviem figurinhas com som embutido. Por isso o som vai logo abaixo, como áudio ligado à figurinha.",
  busy: "Recebi! Tem alguns vídeos na fila, já já sai a sua. ⏳",
  /** Ajuda do modo grupo (com comando). `{cmd}` é trocado pelo comando configurado. */
  commandHelp: [
    "Mande um vídeo (ou GIF) com a legenda `{cmd}` e eu transformo em *figurinha animada com o som original*. 🎬🔊",
    "",
    "Para escolher o trecho (até 40 s):",
    "• `{cmd} 3` — começa no segundo 3",
    "• `{cmd} 1:05` — começa em 1min05s",
    "• `{cmd} 2-6` — do segundo 2 ao 6",
  ].join("\n"),
} as const;

export interface StickerBotDeps {
  /** Operações de conversa do canal (Cloud API, Baileys...). */
  api: ChatPort;
  /** Canal registrado nos jobs. Padrão: "whatsapp" (Cloud API). */
  channel?: ProcessingJob["source"]["channel"];
  composer: SoundStickerComposer;
  delivery: StickerDeliveryService;
  jobs: JobRepository;
  logger?: Logger;
  maxConcurrentJobs?: number;
  /**
   * Modo comando (ex.: ".sfig" em grupos). Quando definido:
   *  - só vídeos cuja legenda começa com o comando são processados;
   *  - o comando sozinho em texto responde com a ajuda;
   *  - todo o resto é ignorado em silêncio (sem leitura, download ou resposta).
   * Sem ele, vale o comportamento 1:1 da Cloud API.
   */
  commandPrefix?: string;
  /**
   * Conversas autorizadas. Quando definido, eventos de qualquer outra conversa
   * são descartados antes de qualquer download ou resposta.
   */
  allowedChats?: { has(chatId: string): boolean };
  /**
   * Conversas de TESTE (ex.: chat do número consigo mesmo): depois da
   * figurinha, recebem um relatório técnico. Nunca usado para grupos.
   */
  testChats?: { has(chatId: string): boolean };
}

/** O vídeo normal foi trocado pela versão HD antes do envio (não é erro). */
class SupersededByHd extends Error {}

/** Guarda só os ids mais recentes (Set itera em ordem de inserção). */
function addBounded(set: Set<string>, id: string, max = 1000): void {
  set.add(id);
  if (set.size > max) set.delete(set.values().next().value!);
}

export class StickerBot {
  private readonly d: StickerBotDeps;
  private readonly log: Logger;
  private readonly limiter: Semaphore;
  private readonly seen = new Map<string, number>();
  /** Conversas que já receberam a explicação do modo alternativo. */
  private readonly explained = new Set<string>();
  /** Vídeos normais trocados pela versão HD (id da mensagem normal): não são enviados. */
  private readonly superseded = new Set<string>();
  /** Vídeos cujo envio já começou: uma versão HD que chegue depois é ignorada. */
  private readonly committed = new Set<string>();
  /** Últimos vídeos por (chat, autor, legenda, duração): pareia normal + HD sem a marcação do protocolo. */
  private readonly recentVideos = new Map<string, { messageId: string; pixels: number; at: number }>();
  /** Codificação em andamento por mensagem: a versão HD cancela a da normal na hora. */
  private readonly running = new Map<string, AbortController>();

  constructor(deps: StickerBotDeps) {
    this.d = deps;
    this.log = deps.logger ?? silentLogger;
    this.limiter = new Semaphore(deps.maxConcurrentJobs ?? 2);
  }

  /** Canais reenviam eventos; ignora mensagens já vistas na última hora. */
  private firstTime(messageId: string): boolean {
    const now = Date.now();
    if (this.seen.has(messageId)) return false;
    this.seen.set(messageId, now);
    // Map itera em ordem de inserção: remove os mais antigos/expirados primeiro.
    for (const [k, t] of this.seen) {
      if (now - t <= 3600_000 && this.seen.size <= 5000) break;
      this.seen.delete(k);
    }
    return true;
  }

  /**
   * Filtro aplicado ANTES de qualquer efeito colateral (leitura, download, envio).
   * Devolve o motivo do descarte, ou undefined quando o evento é aceito.
   */
  private rejectReason(event: MessageEvent): "chat-not-allowed" | "no-command" | undefined {
    const { allowedChats, commandPrefix } = this.d;
    if (allowedChats && !allowedChats.has(replyChat(event))) return "chat-not-allowed";
    if (!commandPrefix) return undefined;
    if (event.kind === "video") return parseCommand(event.caption, commandPrefix).matched ? undefined : "no-command";
    if (event.kind === "text") return parseCommand(event.body, commandPrefix).matched ? undefined : "no-command";
    return "no-command";
  }

  /** Texto usado para escolher o trecho: no modo comando, só o que vem depois dele. */
  private segmentText(caption: string | undefined): string | undefined {
    const { commandPrefix } = this.d;
    return commandPrefix ? parseCommand(caption, commandPrefix).args : caption;
  }

  async handle(event: InboundEvent): Promise<ProcessingJob | void> {
    if (event.kind === "status") return this.onStatus(event);
    const reason = this.rejectReason(event);
    if (reason) {
      // Conversa não autorizada: nada é logado (privacidade). Sem o comando: só o tipo.
      if (reason === "no-command") this.log.info("mensagem ignorada: sem o comando no início da legenda/texto", { kind: event.kind, command: this.d.commandPrefix });
      return;
    }
    if (!this.firstTime(event.messageId)) {
      this.log.info("mensagem ignorada: repetida", { kind: event.kind, reason: "duplicate" });
      return;
    }
    if (event.kind === "video") {
      // Pedido que já virou job (ex.: antes de um reinício, ou notify + append).
      const previous = await this.d.jobs.findByInboundMessageId(event.messageId).catch(() => undefined);
      if (previous) {
        this.log.info("mensagem ignorada: pedido já processado", { kind: event.kind, reason: "duplicate-job", jobId: previous.id, status: previous.status });
        return;
      }
      // Vídeo enviado em HD: o WhatsApp manda a versão normal e a HD. Vale a HD.
      const pair = event.hdOf ? {} : this.pairByShape(event);
      if (pair.lowerThan) {
        this.superseded.add(event.messageId);
        this.log.info("vídeo normal ignorado: a versão HD dele já chegou", { reason: "hd-superseded", by: "shape" });
        return;
      }
      const hdOf = event.hdOf ?? pair.hdOf;
      if (hdOf) {
        if (!(await this.acceptHd(event, hdOf, event.hdOf ? "protocol" : "shape"))) return;
        event = { ...event, hdOf };
      } else if (this.superseded.has(event.messageId)) {
        this.log.info("vídeo normal ignorado: a versão HD dele já chegou", { reason: "hd-superseded" });
        return;
      }
    }
    void this.d.api.markRead(event.messageId).catch(() => {});

    const chat = replyChat(event);
    if (event.kind === "text") {
      const { commandPrefix } = this.d;
      const help = commandPrefix ? MESSAGES.commandHelp.replaceAll("{cmd}", commandPrefix) : MESSAGES.help;
      await this.d.api.sendText(chat, help, commandPrefix ? { replyTo: event.messageId } : undefined);
      return;
    }
    if (event.kind === "other") {
      await this.d.api.sendText(chat, MESSAGES.onlyVideo);
      return;
    }
    if (this.limiter.pending > 0) await this.d.api.sendText(chat, MESSAGES.busy, { replyTo: event.hdOf ?? event.messageId }).catch(() => {});
    return this.limiter.run(() => this.processVideo(event));
  }

  /**
   * Versão HD de `parentId`: substitui a normal se o envio dela ainda não
   * começou. Se já começou (ou terminou), a HD é ignorada para não duplicar.
   */
  /**
   * Pareia normal + HD quando o protocolo não marca a cópia HD: mesma conversa,
   * autor, legenda e duração, resolução DIFERENTE, até 60 s de distância.
   * A maior resolução vence. Mesma resolução = vídeos independentes.
   */
  private pairByShape(e: Extract<InboundEvent, { kind: "video" }>): { hdOf?: string; lowerThan?: string } {
    if (!e.durationSec || !e.width || !e.height) return {};
    const key = `${replyChat(e)}|${e.from}|${e.caption ?? ""}|${e.durationSec}`;
    const now = Date.now();
    const pixels = e.width * e.height;
    const prev = this.recentVideos.get(key);
    if (prev && prev.messageId !== e.messageId && now - prev.at <= 60_000 && prev.pixels !== pixels) {
      return pixels > prev.pixels ? { hdOf: prev.messageId } : { lowerThan: prev.messageId };
    }
    this.recentVideos.set(key, { messageId: e.messageId, pixels, at: now });
    if (this.recentVideos.size > 200) this.recentVideos.delete(this.recentVideos.keys().next().value!);
    return {};
  }

  private async acceptHd(event: Extract<InboundEvent, { kind: "video" }>, parentId: string, by: "protocol" | "shape"): Promise<boolean> {
    if (event.fileSize !== undefined && event.fileSize > MAX_INBOUND_BYTES) {
      this.log.info("versão HD ignorada: acima do limite de download; vale a normal", { reason: "hd-too-large", fileSize: event.fileSize });
      return false;
    }
    const parent = this.committed.has(parentId) ? undefined : await this.d.jobs.findByInboundMessageId(parentId).catch(() => undefined);
    if (this.committed.has(parentId) || parent?.status === "delivering" || parent?.status === "delivered") {
      this.log.info("versão HD ignorada: a figurinha do vídeo normal já foi enviada", { reason: "hd-after-delivery" });
      return false;
    }
    addBounded(this.superseded, parentId);
    // Libera a CPU para a HD: encerra o ffmpeg da versão normal, se estiver rodando.
    this.running.get(parentId)?.abort();
    this.log.info("versão HD recebida: substitui o vídeo normal", { reason: "hd-replaces-normal", by, normalJobId: parent?.id });
    return true;
  }

  private async processVideo(e: Extract<InboundEvent, { kind: "video" }>): Promise<ProcessingJob> {
    const { api, jobs, composer, delivery } = this.d;
    const chat = replyChat(e);
    const job = await jobs.create({
      channel: this.d.channel ?? "whatsapp",
      from: e.from,
      ...(e.chatId ? { chatId: e.chatId } : {}),
      inboundMessageId: e.messageId,
      mediaId: e.mediaId,
      mimeType: e.mimeType,
      caption: e.caption,
    });
    const log = this.log.child({ jobId: job.id });
    const dir = jobs.workDir(job.id);
    const sourcePath = join(dir, "source.bin");
    // A cópia HD não aparece sozinha no chat: reage/responde na mensagem normal.
    const target = e.hdOf ?? e.messageId;
    const react = (emoji: string) => api.sendReaction(chat, target, emoji).catch(() => {});
    const checkSuperseded = () => {
      if (this.superseded.has(e.messageId)) throw new SupersededByHd();
    };
    const abort = new AbortController();
    this.running.set(e.messageId, abort);
    const t0 = Date.now();

    try {
      checkSuperseded();
      await react("⏳");
      checkSuperseded();
      await jobs.save(transition(job, "downloading"));
      const media = await api.downloadMedia(e.mediaId, MAX_INBOUND_BYTES);
      await mkdir(dir, { recursive: true });
      await writeFile(sourcePath, media.data);
      job.source.path = sourcePath;
      job.source.sizeBytes = media.data.length;

      await jobs.save(transition(job, "processing"));
      const pkg = await composer.compose(job.id, sourcePath, dir, parseSegmentCaption(this.segmentText(e.caption)), abort.signal);
      job.segment = pkg.segment;
      job.animation = pkg.animation;
      job.audio = pkg.audio;

      // Última chance de trocar pela HD; daqui em diante o envio é definitivo.
      checkSuperseded();
      addBounded(this.committed, e.messageId);
      await jobs.save(transition(job, "delivering"));
      const result = await delivery.deliver(pkg, chat, { replyTo: target });
      job.delivery = result;
      await jobs.save(transition(job, "delivered", result.mode));
      const a = pkg.animation;
      log.info("figurinha entregue", {
        mode: result.mode, provider: result.providerId, messages: result.messages.map((m) => m.messageId),
        durationSec: pkg.segment.durationSec, sourceDurationSec: pkg.segment.sourceDurationSec,
        fps: a.fps, sourceFps: a.encoder?.source?.fps, sourceRes: a.encoder?.source ? `${a.encoder.source.width}x${a.encoder.source.height}` : undefined,
        res: `${a.width}x${a.height}`, sizeBytes: a.sizeBytes, quality: a.quality,
        encodes: a.encoder?.attempts.length, encodeMs: a.encoder?.totalMs, ssim: a.metrics?.ssim, psnr: a.metrics?.psnr,
      });

      if (result.mode === "sticker_only") {
        await api.sendText(chat, MESSAGES.noSound);
      } else if (result.mode === "sticker_plus_voice_note" && !this.explained.has(chat)) {
        this.explained.add(chat);
        await api.sendText(chat, MESSAGES.fallbackExplainer);
      }
      if (this.d.testChats?.has(chat)) {
        await api.sendText(chat, formatJobReport(pkg, Date.now() - t0), { replyTo: target }).catch(() => {});
      }
      await react("✅");
    } catch (err) {
      if (err instanceof SupersededByHd || (err instanceof MediaCancelledError && this.superseded.has(e.messageId))) {
        // Não é erro: a versão HD do mesmo vídeo vai gerar a figurinha.
        await jobs.save(transition(job, "superseded", "hd"));
        log.info("vídeo normal cancelado: a versão HD vai gerar a figurinha", { reason: "hd-superseded" });
        return job;
      }
      const se = err instanceof StickerError ? err : undefined;
      job.error = { code: se?.code ?? "INTERNAL", message: (err as Error).message };
      await jobs.save(transition(job, "failed", job.error.code));
      log.error("job falhou", { code: job.error.code, ...errorFields(err) });
      await react("❌");
      await api.sendText(chat, se?.userMessage ?? "Algo deu errado do meu lado ao criar sua figurinha. Tente de novo em instantes. 🙏").catch(() => {});
    } finally {
      this.running.delete(e.messageId);
      // O vídeo original não precisa ficar guardado; animação e áudio ficam até a limpeza.
      await rm(sourcePath, { force: true });
    }
    return job;
  }

  private async onStatus(e: Extract<InboundEvent, { kind: "status" }>): Promise<void> {
    const job = await this.d.jobs.findByOutboundMessageId(e.messageId);
    if (!job?.delivery) return;
    const msg = job.delivery.messages.find((m) => m.messageId === e.messageId);
    if (!msg) return;
    msg.status = e.status;
    msg.statusAt = new Date(Number(e.timestamp) * 1000 || Date.now()).toISOString();
    if (e.error) msg.statusError = e.error;
    await this.d.jobs.save(job);
    if (e.status === "failed") this.log.warn("mensagem falhou no WhatsApp", { jobId: job.id, kind: msg.kind, error: e.error });
  }
}
