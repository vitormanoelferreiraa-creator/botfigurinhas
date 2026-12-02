import type { DeliveryResult, SoundStickerPackage } from "../domain/types.ts";
import { silentLogger, type Logger } from "../util/logger.ts";
import type { SoundStickerDeliveryProvider } from "./SoundStickerDeliveryProvider.ts";

/**
 * Escolhe o provider de entrega. Ordem de preferência: os providers informados,
 * do primeiro ao último; o primeiro disponível vence. Assim um provider nativo
 * pode ser colocado na frente sem mudar mais nada — e enquanto ele se declarar
 * indisponível, o modo alternativo é usado automaticamente.
 */
export class StickerDeliveryService {
  private readonly providers: SoundStickerDeliveryProvider[];
  private readonly log: Logger;

  constructor(providers: SoundStickerDeliveryProvider[], logger: Logger = silentLogger) {
    if (providers.length === 0) throw new Error("Nenhum provider de entrega configurado");
    this.providers = providers;
    this.log = logger;
  }

  pick(): SoundStickerDeliveryProvider {
    for (const p of this.providers) {
      const a = p.availability();
      if (a.available) return p;
      this.log.debug("provider indisponível", { provider: p.id, reason: a.reason });
    }
    throw new Error("Nenhum provider de entrega disponível");
  }

  /** true apenas quando há um provider nativo comprovado e disponível. */
  get nativeSoundStickersSupported(): boolean {
    return this.providers.some((p) => {
      const a = p.availability();
      return a.available && a.supportsNativeSoundSticker;
    });
  }

  async deliver(pkg: SoundStickerPackage, recipient: string, opts: { replyTo?: string } = {}): Promise<DeliveryResult> {
    const provider = this.pick();
    this.log.info("entregando figurinha", { jobId: pkg.jobId, provider: provider.id });
    return provider.deliver(pkg, recipient, opts);
  }
}
