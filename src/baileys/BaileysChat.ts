import { readFile } from "node:fs/promises";
import {
  downloadMediaMessage,
  generateMessageIDV2,
  generateWAMessageFromContent,
  normalizeMessageContent,
  prepareWAMessageMedia,
  proto,
  type AnyMessageContent,
  type MiscMessageGenerationOptions,
  type WAMediaUploadFunction,
  type WAMessage,
  type WAMessageKey,
} from "baileys";
import type { ChatPort } from "../bot/ChatPort.ts";
import { StickerError } from "../domain/types.ts";
import { silentLogger, type Logger } from "../util/logger.ts";
import { withTimeout } from "../util/timeout.ts";
import { createBaileysLogger } from "./logger.ts";
import { toNumber } from "./inbound.ts";
import { analyzeRawSticker, FIELD, findBytes, findRawStickers, hasSoundStickerEnvelope, looksLikeAudioMessage, parseRawFields } from "./rawProto.ts";
import { attachStickerAudio, detachStickerAudio, installStickerAudioPatch, markSoundStickerMessage } from "./stickerAudioPatch.ts";

/** Subconjunto do socket do Baileys usado aqui (o WASocket real é compatível). */
export interface BaileysSocketLike {
  sendMessage(jid: string, content: AnyMessageContent, options?: MiscMessageGenerationOptions): Promise<WAMessage | undefined>;
  readMessages(keys: WAMessageKey[]): Promise<void>;
  updateMediaMessage(message: WAMessage): Promise<WAMessage>;
  /** Usados só pela figurinha sonora (mensagem montada à mão e enviada com relayMessage). */
  waUploadToServer?: WAMediaUploadFunction;
  relayMessage?(jid: string, message: proto.IMessage, opts: { messageId?: string }): Promise<string>;
  readonly user?: { id: string; lid?: string } | null;
}

export const SOUND_STICKER_AUDIO_MIMETYPE = "audio/ogg; codecs=opus";

/** Baixa a mídia de uma mensagem como stream de bytes. */
export type MediaDownloader = (msg: WAMessage) => Promise<AsyncIterable<Uint8Array>>;

export class DestinationNotAllowedError extends Error {
  constructor(chatId: string) {
    super(`Envio bloqueado: conversa não autorizada (${chatId})`);
    this.name = "DestinationNotAllowedError";
  }
}

/** Operações com o WhatsApp que têm prazo (só a categoria vai para logs/callbacks). */
export type WhatsAppOp = "send" | "upload" | "relay" | "react" | "read" | "download";

/**
 * Prazos padrão (ms). Sem eles, uma conexão "meio morta" (aberta, mas sem
 * resposta) prende o envio para sempre e, com ele, a vaga da fila de jobs.
 */
export const WHATSAPP_TIMEOUTS_MS: Record<WhatsAppOp, number> = {
  send: 60_000,
  upload: 90_000,
  relay: 60_000,
  react: 20_000,
  read: 20_000,
  download: 120_000,
};

/** O WhatsApp não respondeu dentro do prazo. */
export class WhatsAppTimeoutError extends StickerError {
  readonly op: WhatsAppOp;
  constructor(op: WhatsAppOp, ms: number) {
    super("WHATSAPP_TIMEOUT", `WhatsApp sem resposta em ${ms} ms (${op})`, "O WhatsApp não respondeu a tempo. Tente de novo em instantes. 🔁");
    this.op = op;
  }
}

export interface BaileysChatOptions {
  /** Únicas conversas para onde é permitido enviar qualquer coisa (Set ou ChatAllowlist). */
  allowedChats: { has(chatId: string): boolean };
  logger?: Logger;
  /** Quantas mensagens manter em memória para responder/reagir/baixar. */
  cacheSize?: number;
  download?: MediaDownloader;
  /** Prazos por operação (sobrescreve WHATSAPP_TIMEOUTS_MS). */
  timeoutsMs?: Partial<Record<WhatsAppOp, number>>;
  /** Avisado a cada prazo estourado (sinal de conexão travada para o watchdog). */
  onTimeout?(op: WhatsAppOp): void;
}

/** Contexto (ex.: expiração de mensagens temporárias) da primeira parte que tiver um. */
function contextInfoOf(msg: WAMessage): { expiration?: number | null } | undefined {
  const content = normalizeMessageContent(msg.message) as Record<string, any> | undefined;
  for (const part of Object.values(content ?? {})) {
    if (part && typeof part === "object" && part.contextInfo) return part.contextInfo;
  }
  return undefined;
}

/**
 * ChatPort do canal Baileys + primitivas de envio de figurinha e nota de voz.
 * Todo envio passa por `send()`, que:
 *  - bloqueia qualquer conversa fora de `allowedChats` (nunca envia a outros grupos);
 *  - cita a mensagem original (`quoted`) quando há `replyTo`;
 *  - respeita mensagens temporárias do grupo.
 */
export class BaileysChat implements ChatPort {
  private readonly sock: BaileysSocketLike;
  private readonly allowed: { has(chatId: string): boolean };
  private readonly log: Logger;
  private readonly cacheSize: number;
  private readonly download: MediaDownloader;
  private readonly cache = new Map<string, WAMessage>();
  private readonly expiration = new Map<string, number>();
  /** Ids das mensagens enviadas por este bot (figurinhas, textos, reações). */
  private readonly sentIds = new Set<string>();
  private readonly timeouts: Record<WhatsAppOp, number>;
  private readonly onTimeout: ((op: WhatsAppOp) => void) | undefined;

  constructor(sock: BaileysSocketLike, opts: BaileysChatOptions) {
    this.sock = sock;
    this.timeouts = { ...WHATSAPP_TIMEOUTS_MS, ...opts.timeoutsMs };
    this.onTimeout = opts.onTimeout;
    this.allowed = opts.allowedChats;
    this.log = opts.logger ?? silentLogger;
    this.cacheSize = opts.cacheSize ?? 500;
    const baileysLogger = createBaileysLogger(this.log);
    this.download =
      opts.download ??
      (async (msg) => downloadMediaMessage(msg, "stream", {}, { logger: baileysLogger, reuploadRequest: (m) => this.sock.updateMediaMessage(m) }));
  }

  /** Guarda a mensagem para poder citá-la, reagir, marcar como lida ou baixar a mídia. */
  remember(msg: WAMessage): void {
    const id = msg.key?.id;
    const chat = msg.key?.remoteJid;
    if (!id) return;
    this.cache.delete(id);
    this.cache.set(id, msg);
    if (this.cache.size > this.cacheSize) this.cache.delete(this.cache.keys().next().value!);
    const exp = contextInfoOf(msg)?.expiration;
    if (chat && !msg.key.fromMe && typeof exp === "number") {
      if (exp > 0) this.expiration.set(chat, exp);
      else this.expiration.delete(chat);
    }
  }

  /** O id é de uma mensagem que o próprio bot enviou? (proteção contra eco/loop) */
  sentByBot(messageId: string): boolean {
    return this.sentIds.has(messageId);
  }

  private recordSent(id: string | null | undefined): void {
    if (!id) return;
    this.sentIds.add(id);
    // Limite de memória: guarda os mais recentes (Set itera em ordem de inserção).
    if (this.sentIds.size > this.cacheSize * 4) this.sentIds.delete(this.sentIds.values().next().value!);
  }

  /** Executa uma operação do WhatsApp com prazo; estourado, avisa o watchdog e falha com WhatsAppTimeoutError. */
  private timed<T>(op: WhatsAppOp, p: Promise<T>, onExpire?: () => void, ms = this.timeouts[op]): Promise<T> {
    return withTimeout(p, ms, () => new WhatsAppTimeoutError(op, ms), () => {
      onExpire?.();
      this.log.warn("WhatsApp sem resposta no prazo", { op, ms });
      try {
        this.onTimeout?.(op);
      } catch {
        /* o aviso nunca pode quebrar o fluxo */
      }
    });
  }

  private assertAllowed(chatId: string): void {
    if (!this.allowed.has(chatId)) throw new DestinationNotAllowedError(chatId);
  }

  /** Citação da mensagem original e expiração das mensagens temporárias do grupo. */
  private sendOptions(chatId: string, replyTo?: string): MiscMessageGenerationOptions {
    const quoted = replyTo ? this.cache.get(replyTo) : undefined;
    const exp = this.expiration.get(chatId);
    return {
      ...(quoted ? { quoted } : {}),
      ...(exp ? { ephemeralExpiration: exp } : {}),
    };
  }

  private async send(chatId: string, content: AnyMessageContent, replyTo?: string): Promise<string> {
    this.assertAllowed(chatId);
    // Id gerado e registrado ANTES do envio: o Baileys emite o eco (`append`,
    // fromMe) do que o bot envia, e ele pode chegar antes de sendMessage retornar.
    const messageId = generateMessageIDV2(this.sock.user?.id);
    this.recordSent(messageId);
    const options: MiscMessageGenerationOptions = { ...this.sendOptions(chatId, replyTo), messageId };
    const sent = await this.timed("send", this.sock.sendMessage(chatId, content, options));
    const id = sent?.key?.id;
    if (!sent || !id) throw new Error("Baileys não devolveu o id da mensagem enviada");
    this.recordSent(id);
    this.remember(sent);
    return id;
  }

  sendText(chatId: string, body: string, opts: { replyTo?: string } = {}): Promise<string> {
    return this.send(chatId, { text: body }, opts.replyTo);
  }

  async sendSticker(chatId: string, webpPath: string, opts: { replyTo?: string; animated?: boolean } = {}): Promise<string> {
    this.assertAllowed(chatId);
    return this.send(chatId, { sticker: await readFile(webpPath), isAnimated: opts.animated ?? true }, opts.replyTo);
  }

  /** Figurinha a partir de bytes em memória (nada é gravado em disco). */
  sendStickerData(chatId: string, data: Buffer, opts: { animated?: boolean } = {}): Promise<string> {
    return this.send(chatId, { sticker: data, isAnimated: opts.animated ?? false });
  }

  /** Nota de voz (ptt) com OGG/Opus — exatamente o arquivo gerado pelo motor. */
  async sendVoiceNote(chatId: string, oggPath: string, opts: { replyTo?: string; seconds?: number } = {}): Promise<string> {
    this.assertAllowed(chatId);
    const content: AnyMessageContent = {
      audio: await readFile(oggPath),
      mimetype: "audio/ogg; codecs=opus",
      ptt: true,
      ...(opts.seconds ? { seconds: opts.seconds } : {}),
    };
    return this.send(chatId, content, opts.replyTo);
  }

  /** Áudio comum (não é nota de voz): usado pelo comando de música. */
  async sendAudio(chatId: string, path: string, opts: { mimetype: string; replyTo?: string; seconds?: number }): Promise<string> {
    this.assertAllowed(chatId);
    const content: AnyMessageContent = {
      audio: await readFile(path),
      mimetype: opts.mimetype,
      ptt: false,
      ...(opts.seconds ? { seconds: opts.seconds } : {}),
    };
    return this.send(chatId, content, opts.replyTo);
  }

  /**
   * Figurinha sonora em UMA mensagem, no formato do próprio app (ver
   * stickerAudioPatch.ts): envelope #134 → figurinha → AudioMessage OGG/Opus
   * (sem ptt e sem waveform, como o app). A mensagem codificada é conferida
   * ANTES do envio; se o envelope ou o áudio faltarem, nada é enviado e o erro
   * sobe (sem envio separado de áudio).
   */
  async sendSoundSticker(
    chatId: string,
    webpPath: string,
    oggPath: string,
    opts: { replyTo?: string; animated?: boolean; seconds: number },
  ): Promise<string> {
    this.assertAllowed(chatId);
    const sock = this.sock;
    const userId = sock.user?.id;
    if (!sock.waUploadToServer || !sock.relayMessage || !userId) {
      throw new Error("Socket do Baileys sem upload/relay/usuário: figurinha sonora indisponível");
    }
    installStickerAudioPatch();
    const media = { upload: sock.waUploadToServer, logger: createBaileysLogger(this.log) };

    const audioMsg = (await this.timed("upload", prepareWAMessageMedia({ audio: await readFile(oggPath), mimetype: SOUND_STICKER_AUDIO_MIMETYPE, seconds: opts.seconds }, media)))
      .audioMessage;
    const stickerMsg = (await this.timed("upload", prepareWAMessageMedia({ sticker: await readFile(webpPath), isAnimated: opts.animated ?? true }, media))).stickerMessage;
    if (!audioMsg?.mediaKey || !audioMsg.directPath || !stickerMsg?.fileSha256) {
      throw new Error("Upload da figurinha sonora incompleto");
    }
    // Mesmos campos do áudio das figurinhas sonoras do app: sem ptt e sem waveform.
    const audioFields: proto.Message.IAudioMessage = { ...audioMsg, mimetype: SOUND_STICKER_AUDIO_MIMETYPE, seconds: opts.seconds };
    delete audioFields.ptt;
    delete audioFields.waveform;
    const audioBytes = proto.Message.AudioMessage.encode(proto.Message.AudioMessage.create(audioFields)).finish();
    return this.relaySticker(chatId, stickerMsg, audioBytes, opts.replyTo);
  }

  /**
   * Reenvia uma figurinha que JÁ ESTÁ nos servidores do WhatsApp (figurinhas
   * automáticas): `raw` é o StickerMessage bruto guardado no acervo, com o
   * áudio no campo 26 quando é sonora. Não baixa nem sobe mídia.
   */
  async repostSticker(chatId: string, raw: Uint8Array): Promise<string> {
    this.assertAllowed(chatId);
    // O schema do Baileys descarta o campo 26; o áudio é lido dos bytes brutos.
    const audioBytes = findBytes(parseRawFields(raw), FIELD.STICKER_AUDIO);
    const stickerMsg = proto.Message.StickerMessage.decode(raw);
    if (!stickerMsg.fileSha256?.length || !stickerMsg.mediaKey?.length || !stickerMsg.directPath) {
      throw new Error("Referência de figurinha incompleta");
    }
    return this.relaySticker(chatId, stickerMsg, audioBytes);
  }

  /**
   * Envia um StickerMessage pronto com relayMessage. Com `audioBytes`, sai como
   * figurinha sonora no formato do app (envelope #134 + AudioMessage no campo 26);
   * sem, como figurinha comum. Os bytes são conferidos antes do envio.
   */
  private async relaySticker(chatId: string, stickerMsg: proto.Message.IStickerMessage, audioBytes: Uint8Array | undefined, replyTo?: string): Promise<string> {
    this.assertAllowed(chatId);
    const sock = this.sock;
    const userId = sock.user?.id;
    if (!sock.relayMessage || !userId) throw new Error("Socket do Baileys sem relay/usuário: envio de figurinha indisponível");
    const sha = stickerMsg.fileSha256;
    if (!sha?.length) throw new Error("Figurinha sem fileSha256");
    if (audioBytes) {
      installStickerAudioPatch();
      attachStickerAudio(sha, audioBytes);
    }

    try {
      const msg = generateWAMessageFromContent(chatId, { stickerMessage: stickerMsg }, { ...this.sendOptions(chatId, replyTo), userJid: userId });
      const id = msg.key.id;
      if (!id || !msg.message) throw new Error("Baileys não gerou a mensagem da figurinha");
      // A Message que contém o stickerMessage (a de fora ou a de dentro da temporária).
      const holder = msg.message.stickerMessage ? msg.message : msg.message.ephemeralMessage?.message;
      if (!holder?.stickerMessage) throw new Error("Figurinha não encontrada na mensagem gerada");
      if (audioBytes) markSoundStickerMessage(holder);

      // Conferência dos bytes que serão enviados: exatamente uma figurinha; na
      // sonora, envelope #134 e o AudioMessage no campo 26; na comum, sem áudio.
      const encoded = proto.Message.encode(msg.message).finish();
      const stickers = findRawStickers(encoded);
      const analysis = stickers.length === 1 ? analyzeRawSticker(stickers[0]!) : undefined;
      if (audioBytes) {
        if (!hasSoundStickerEnvelope(encoded) || !analysis || !looksLikeAudioMessage(analysis) || !analysis.audioBytes?.equals(Buffer.from(audioBytes))) {
          throw new Error("Figurinha sonora fora do formato do app (envelope #134 + áudio); envio cancelado");
        }
      } else if (!analysis || analysis.hasField26) {
        throw new Error("Figurinha comum fora do formato esperado; envio cancelado");
      }

      // Registra ANTES do relay: o eco pode chegar antes de o relay retornar.
      this.recordSent(id);
      await this.timed("relay", sock.relayMessage(chatId, msg.message, { messageId: id }));
      this.remember(msg);
      return id;
    } catch (e) {
      if (audioBytes) detachStickerAudio(sha);
      throw e;
    }
  }

  async sendReaction(chatId: string, messageId: string, emoji: string): Promise<void> {
    this.assertAllowed(chatId);
    const target = this.cache.get(messageId);
    if (!target) return;
    const reactionId = generateMessageIDV2(this.sock.user?.id);
    this.recordSent(reactionId);
    const sent = await this.timed("react", this.sock.sendMessage(chatId, { react: { text: emoji, key: target.key } }, { messageId: reactionId }));
    this.recordSent(sent?.key?.id);
  }

  async markRead(messageId: string): Promise<void> {
    const msg = this.cache.get(messageId);
    if (msg) await this.timed("read", this.sock.readMessages([msg.key]));
  }

  /** `mediaRef` é o id da mensagem recebida (ver baileys/inbound.ts). */
  async downloadMedia(mediaRef: string, maxBytes: number): Promise<{ data: Buffer; mimeType: string }> {
    const msg = this.cache.get(mediaRef);
    if (!msg) {
      throw new StickerError("MEDIA_UNAVAILABLE", `Mensagem ${mediaRef} fora do cache`, "Não consegui baixar esse vídeo. Envie de novo com o comando. 🔁");
    }
    const content = normalizeMessageContent(msg.message);
    const media = content?.videoMessage ?? content?.documentMessage;
    const tooBig = () =>
      new StickerError("MEDIA_TOO_LARGE", `Mídia excede ${maxBytes} bytes`, "Esse vídeo é grande demais. Envie um vídeo menor (até 20 MB). 📦");
    const declared = toNumber(media?.fileLength) ?? 0;
    if (declared > maxBytes) throw tooBig();

    // Um prazo só para o download inteiro (pedir o stream + ler tudo).
    const started = Date.now();
    const stream = await this.timed("download", this.download(msg));
    const destroy = () => (stream as { destroy?: () => void }).destroy?.();
    const read = async () => {
      const chunks: Buffer[] = [];
      let total = 0;
      for await (const chunk of stream) {
        total += chunk.length;
        if (total > maxBytes) {
          destroy();
          throw tooBig();
        }
        chunks.push(Buffer.from(chunk));
      }
      return chunks;
    };
    const left = Math.max(1, this.timeouts.download - (Date.now() - started));
    const chunks = await this.timed("download", read(), destroy, left);
    return { data: Buffer.concat(chunks), mimeType: media?.mimetype ?? "video/mp4" };
  }
}
