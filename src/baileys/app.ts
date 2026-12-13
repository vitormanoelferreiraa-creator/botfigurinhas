import type { WAMessage } from "baileys";
import type { AppConfig, BaileysConfig } from "../config.ts";
import { buildCore } from "../app.ts";
import { StickerBot } from "../bot/StickerBot.ts";
import { StickerDeliveryService } from "../delivery/StickerDeliveryService.ts";
import { NativeSoundStickerProvider } from "../delivery/NativeSoundStickerProvider.ts";
import { errorFields, type Logger } from "../util/logger.ts";
import { BaileysChat, type BaileysChatOptions, type BaileysSocketLike, type MediaDownloader } from "./BaileysChat.ts";
import { BaileysStickerAndAudioProvider } from "./BaileysStickerAndAudioProvider.ts";
import { BaileysSoundStickerProvider } from "./BaileysSoundStickerProvider.ts";
import { messageAgeSec, toInboundEvent, type InboundFilter } from "./inbound.ts";
import { ChatAllowlist } from "./selfChat.ts";
import { MessageRouter } from "../bot/MessageRouter.ts";
import { buildMusicModule, type MusicConfig } from "../music/index.ts";
import { probe } from "../media/ffmpeg.ts";
import { buildAutoPostModule, type AutoPostConfig } from "../autopost/index.ts";
import { createStickerCollector, installStickerCaptureHook } from "./stickerCapture.ts";

export interface UpsertDeps {
  filter: InboundFilter;
  chat: Pick<BaileysChat, "remember">;
  bot: { handle(event: Parameters<StickerBot["handle"]>[0]): Promise<unknown> };
  logger: Logger;
  /** Estado da fila offline da conexão (só para os logs de diagnóstico). */
  syncState?: { readonly pendingNotificationsReceived: boolean };
  /** Marca cada mensagem aceita do início ao fim do tratamento (diagnóstico de travamento). */
  inflight?: { start(): () => void };
}

/**
 * Listener de `messages.upsert`: filtra (grupo autorizado primeiro), guarda a
 * mensagem aceita e entrega ao bot. Mensagens rejeitadas não são guardadas nem
 * logadas (privacidade dos outros grupos/conversas).
 */
export function createUpsertHandler(deps: UpsertDeps) {
  return async (upsert: { messages: WAMessage[]; type: string }): Promise<void> => {
    const jobs: Promise<unknown>[] = [];
    for (const msg of upsert.messages) {
      const r = toInboundEvent(msg, upsert.type, deps.filter);
      // Diagnóstico sem conteúdo: tipo do upsert, idade (s) e estado da fila offline.
      const age = messageAgeSec(msg, (deps.filter.now ?? Date.now)());
      const timing = {
        upsertType: upsert.type,
        ageSec: age === undefined ? undefined : Math.round(age),
        pendingNotificationsReceived: deps.syncState?.pendingNotificationsReceived,
      };
      if (!r.ok) {
        // Diagnóstico: só para conversas autorizadas (nunca loga outras conversas nem conteúdo).
        const jid = msg.key?.remoteJid;
        if (r.reason !== "chat-not-allowed" && jid && (deps.filter.allowedGroups.has(jid) || deps.filter.selfChat?.isSelfChat(jid))) {
          deps.logger.info("mensagem do grupo ignorada", {
            reason: r.reason,
            ...timing,
            fromMe: !!msg.key.fromMe,
            hasMessage: !!msg.message,
            types: msg.message ? Object.keys(msg.message) : [],
            stub: msg.messageStubType ?? undefined,
          });
        }
        continue;
      }
      const selfTest = !!deps.filter.selfChat?.isSelfChat(r.event.chatId ?? "");
      // Só nomes de campos e resolução (nunca conteúdo): diagnóstico do envio em HD.
      const shape = r.event.kind === "video" ? { hdOf: !!r.event.hdOf, res: r.event.width ? `${r.event.width}x${r.event.height}` : undefined, seconds: r.event.durationSec } : {};
      deps.logger.info(selfTest ? "mensagem de teste (chat próprio) recebida" : "mensagem do grupo recebida", {
        kind: r.event.kind, fromMe: !!msg.key.fromMe, ...timing, types: msg.message ? Object.keys(msg.message) : [], ...shape,
      });
      deps.chat.remember(msg);
      const done = deps.inflight?.start();
      jobs.push(
        deps.bot
          .handle(r.event)
          .catch((e) => deps.logger.error("falha ao tratar mensagem", { kind: r.event.kind, ...errorFields(e) }))
          .finally(() => done?.()),
      );
    }
    await Promise.all(jobs);
  };
}

/** Composition root do canal Baileys. Reaproveita jobs e motor de mídia do núcleo. */
export function buildBaileysApp(
  cfg: AppConfig,
  bcfg: BaileysConfig,
  logger: Logger,
  socket: BaileysSocketLike,
  opts: {
    syncState?: UpsertDeps["syncState"];
    download?: MediaDownloader;
    music?: MusicConfig;
    autopost?: AutoPostConfig;
    onWhatsAppTimeout?: BaileysChatOptions["onTimeout"];
    inflight?: UpsertDeps["inflight"];
  } = {},
) {
  const { jobs, composer } = buildCore(cfg, logger);
  // Mesma lista nas três barreiras: entrada, bot e envio.
  const allowlist = new ChatAllowlist(bcfg.groupJids, { selfTest: !!bcfg.selfTest, user: () => socket.user });
  const chat = new BaileysChat(socket, {
    allowedChats: allowlist,
    logger,
    ...(opts.download ? { download: opts.download } : {}),
    ...(opts.onWhatsAppTimeout ? { onTimeout: opts.onWhatsAppTimeout } : {}),
  });
  // Figurinha sonora em mensagem única (padrão; formato do app #134). Nesse
  // modo o provider de figurinha + nota de voz não é registrado, para nunca
  // cair no envio separado de áudio. BAILEYS_SOUND_STICKER=0 volta ao antigo.
  const delivery = new StickerDeliveryService(
    bcfg.soundSticker
      ? [new BaileysSoundStickerProvider(chat)]
      : [new NativeSoundStickerProvider(), new BaileysStickerAndAudioProvider(chat, { linkAudioToSticker: cfg.linkAudioToSticker })],
    logger,
  );
  const bot = new StickerBot({
    api: chat,
    channel: "baileys",
    composer,
    delivery,
    jobs,
    logger,
    maxConcurrentJobs: cfg.maxConcurrentJobs,
    commandPrefix: bcfg.commandPrefix,
    allowedChats: allowlist,
    // Relatório técnico só no chat de teste (isSelfChat é falso com o modo desligado).
    testChats: { has: (jid) => allowlist.isSelfChat(jid) },
  });
  // Comando de música (.msc): módulo separado; o router entrega a ele só o que ele aceita.
  const music = opts.music
    ? buildMusicModule({
        config: opts.music,
        chat,
        allowedChats: allowlist,
        logger,
        probeDuration: async (p) => (await probe(p)).durationSec || undefined,
      })
    : undefined;
  const router = new MessageRouter(music ? [music] : [], bot);
  const filter: InboundFilter = {
    allowedGroups: bcfg.groupJids,
    allowFromMe: bcfg.allowFromMe,
    ...(bcfg.selfTest ? { selfChat: allowlist } : {}),
    isOwnEcho: (id) => chat.sentByBot(id),
    ...(bcfg.appendMaxAgeSec !== undefined ? { appendMaxAgeSec: bcfg.appendMaxAgeSec } : {}),
  };
  const handleUpsert = createUpsertHandler({
    filter, chat, bot: router, logger,
    ...(opts.syncState ? { syncState: opts.syncState } : {}),
    ...(opts.inflight ? { inflight: opts.inflight } : {}),
  });
  // Figurinhas automáticas (AUTOPOST_MODE): módulo separado. Aqui só entram o
  // envio (reenvio da referência, sem baixar nem subir mídia) e a captura das
  // figurinhas vistas nas conversas autorizadas.
  const autopost = opts.autopost
    ? buildAutoPostModule({
        config: opts.autopost,
        publisher: {
          publish: (chatId, sticker) =>
            sticker.type === "ref" ? chat.repostSticker(chatId, sticker.ref.raw) : chat.sendStickerData(chatId, sticker.data, { animated: sticker.animated }),
          announce: (chatId, text) => chat.sendText(chatId, text),
        },
        defaultTargets: () => [...bcfg.groupJids],
        logger,
      })
    : undefined;
  let onUpsert = handleUpsert;
  if (autopost) {
    installStickerCaptureHook();
    const collect = createStickerCollector({
      sink: autopost.library,
      allowedChats: allowlist,
      isOwnEcho: (id) => chat.sentByBot(id),
      ...(bcfg.appendMaxAgeSec !== undefined ? { appendMaxAgeSec: bcfg.appendMaxAgeSec } : {}),
      logger: logger.child({ component: "autopost" }),
    });
    onUpsert = async (upsert) => {
      collect(upsert);
      await handleUpsert(upsert);
    };
  }
  return { jobs, composer, chat, delivery, bot, music, autopost, onUpsert, allowlist };
}
