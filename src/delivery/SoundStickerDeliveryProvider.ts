import type { DeliveryResult, SoundStickerPackage } from "../domain/types.ts";

export interface ProviderAvailability {
  available: boolean;
  /** true SOMENTE se a integração foi comprovada por envio/recebimento real. */
  supportsNativeSoundSticker: boolean;
  reason?: string;
}

/**
 * Contrato de entrega de figurinhas sonoras.
 * Totalmente desacoplado do motor de mídia: recebe um SoundStickerPackage pronto
 * (WebP + OGG/Opus já validados) e decide COMO entregá-lo.
 *
 * Para adicionar suporte nativo no futuro, basta uma nova implementação
 * registrada no StickerDeliveryService — nada no processamento muda.
 */
export interface SoundStickerDeliveryProvider {
  readonly id: string;
  availability(): ProviderAvailability;
  deliver(pkg: SoundStickerPackage, recipient: string, opts?: { replyTo?: string }): Promise<DeliveryResult>;
}

export class ProviderUnavailableError extends Error {
  constructor(providerId: string, reason: string) {
    super(`Provider ${providerId} indisponível: ${reason}`);
    this.name = "ProviderUnavailableError";
  }
}
