/**
 * Composition root das figurinhas automáticas. O módulo só conhece as portas
 * (StickerPublisher e CandidateSource): o canal (Baileys) entrega as
 * figurinhas vistas no grupo e faz o envio.
 *
 * Fontes:
 *  - grupo: referências das figurinhas que os membros mandaram (com e sem som);
 *  - telegram: pacotes públicos pela Bot API (só sem som): estáticas e de
 *    vídeo (convertidas em WebP animado), baixadas só na hora do envio.
 */
import type { Logger } from "../util/logger.ts";
import { AutoPostScheduler } from "./AutoPostScheduler.ts";
import { describeAutoPostConfig, type AutoPostConfig } from "./config.ts";
import { PostedLog } from "./PostedLog.ts";
import { GroupLibrarySource } from "./sources/GroupLibrarySource.ts";
import { StickerLibrary } from "./StickerLibrary.ts";
import { TelegramClient, type FetchLike } from "./telegram/TelegramClient.ts";
import { TelegramStickerSource } from "./telegram/TelegramStickerSource.ts";
import type { CandidateSource, StickerPublisher } from "./types.ts";

export interface AutoPostModuleDeps {
  config: AutoPostConfig;
  publisher: StickerPublisher;
  /** Destinos padrão quando AUTOPOST_TARGETS está vazio (os grupos autorizados). */
  defaultTargets: () => string[];
  logger: Logger;
  /** fetch do Telegram (injetável nos testes). */
  fetch?: FetchLike;
  /** Ajuste da figurinha do Telegram (injetável nos testes). */
  normalize?: (data: Buffer) => Promise<Buffer>;
  /** Conversão das figurinhas de vídeo do Telegram (injetável nos testes). */
  convertVideo?: (data: Buffer) => Promise<{ data: Buffer; animated: boolean }>;
}

export interface AutoPostModule {
  library: StickerLibrary;
  sources: CandidateSource[];
  /** Ausente no modo "collect" (só guarda, não envia). */
  scheduler: AutoPostScheduler | undefined;
  /** Grava o que estiver pendente (encerramento). */
  flush(): Promise<void>;
}

export function buildAutoPostModule(d: AutoPostModuleDeps): AutoPostModule | undefined {
  const c = d.config;
  const log = d.logger.child({ component: "autopost" });
  log.info("figurinhas automáticas", describeAutoPostConfig(c));
  if (c.mode === "off") return undefined;
  const library = new StickerLibrary({ path: c.libraryPath, maxItems: c.maxItems, maxAgeDays: c.maxAgeDays, logger: log });
  void library.load().then(() => log.info("figurinhas automáticas: acervo carregado", library.counts()));

  const sources: CandidateSource[] = [new GroupLibrarySource(library)];
  let posted: PostedLog | undefined;
  if (c.telegramPacks.length && !c.telegramToken) {
    log.warn("telegram: AUTOPOST_TELEGRAM_PACKS definido sem TELEGRAM_BOT_TOKEN; fonte desligada");
  } else if (c.telegramToken && c.telegramPacks.length) {
    try {
      const client = new TelegramClient({ token: c.telegramToken, ...(d.fetch ? { fetch: d.fetch } : {}) });
      posted = new PostedLog({ path: c.telegramPostedPath, keepDays: c.repeatDays + 1, logger: log });
      sources.push(
        new TelegramStickerSource({
          client,
          packs: c.telegramPacks,
          posted,
          logger: log,
          video: c.telegramVideoPerCycle > 0,
          animatedMaxBytes: c.animatedMaxBytes,
          ...(d.normalize ? { normalize: d.normalize } : {}),
          ...(d.convertVideo ? { convertVideo: d.convertVideo } : {}),
        }),
      );
    } catch (e) {
      log.warn("telegram: fonte desligada", { error: (e as Error).message });
    }
  }

  const scheduler =
    c.mode === "on"
      ? new AutoPostScheduler({
          config: { ...c, maxHeavyPerCycle: c.telegramVideoPerCycle },
          sources,
          publisher: d.publisher,
          targets: () => (c.targets.length ? c.targets : d.defaultTargets()),
          logger: log,
        })
      : undefined;
  return {
    library,
    sources,
    scheduler,
    flush: async () => {
      await Promise.all([library.flush(), posted?.flush()]);
    },
  };
}

export { loadAutoPostConfig } from "./config.ts";
export type { AutoPostConfig } from "./config.ts";
export type { StickerRef, StickerSink, StickerPublisher, StickerPayload } from "./types.ts";
