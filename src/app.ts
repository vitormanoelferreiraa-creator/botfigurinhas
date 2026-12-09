import type { AppConfig } from "./config.ts";
import { CloudApiClient, type WhatsAppMessagingApi } from "./whatsapp/CloudApiClient.ts";
import { QualityMeter } from "./media/QualityMeter.ts";
import { SoundStickerComposer } from "./media/SoundStickerComposer.ts";
import { StickerDeliveryService } from "./delivery/StickerDeliveryService.ts";
import { NativeSoundStickerProvider } from "./delivery/NativeSoundStickerProvider.ts";
import { SeparateStickerAndAudioProvider } from "./delivery/SeparateStickerAndAudioProvider.ts";
import { FileJobRepository } from "./storage/JobRepository.ts";
import { StickerBot } from "./bot/StickerBot.ts";
import type { Logger } from "./util/logger.ts";

/** Peças independentes de canal: armazenamento de jobs e motor de mídia. */
export function buildCore(cfg: AppConfig, logger: Logger) {
  const jobs = new FileJobRepository(cfg.dataDir);
  const composer = new SoundStickerComposer({
    logger,
    maxSegmentSeconds: cfg.maxSegmentSeconds,
    fit: cfg.stickerFit,
    maxBytes: cfg.stickerMaxBytes,
    deco: { marginPx: cfg.stickerMarginPx, strokePx: cfg.stickerStrokePx },
    minFps: cfg.stickerMinFps,
    ...(cfg.qualityMetrics ? { qualityMeter: new QualityMeter() } : {}),
  });
  return { jobs, composer };
}

/** Composition root do canal Cloud API. */
export function buildApp(cfg: AppConfig, logger: Logger, api: WhatsAppMessagingApi = new CloudApiClient(cfg.whatsapp)) {
  const { jobs, composer } = buildCore(cfg, logger);
  // Ordem = preferência. O nativo vem primeiro e se declara indisponível
  // até existir integração oficial comprovada; aí o alternativo assume.
  const delivery = new StickerDeliveryService(
    [new NativeSoundStickerProvider(), new SeparateStickerAndAudioProvider(api, { linkAudioToSticker: cfg.linkAudioToSticker })],
    logger,
  );
  const bot = new StickerBot({ api, channel: "whatsapp", composer, delivery, jobs, logger, maxConcurrentJobs: cfg.maxConcurrentJobs });
  return { api, jobs, composer, delivery, bot };
}
