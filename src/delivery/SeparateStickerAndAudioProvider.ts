import type { DeliveryResult, SentMessageRef, SoundStickerPackage } from "../domain/types.ts";
import type { WhatsAppMessagingApi } from "../whatsapp/CloudApiClient.ts";
import type { ProviderAvailability, SoundStickerDeliveryProvider } from "./SoundStickerDeliveryProvider.ts";
import { planDelivery } from "./deliveryPlan.ts";

/**
 * Modo alternativo, 100% suportado pela documentação oficial da Cloud API:
 *   1. figurinha animada WebP (type "sticker")
 *   2. áudio original OGG/Opus como nota de voz (type "audio", voice: true),
 *      opcionalmente como resposta à figurinha para ficarem visualmente ligados.
 *
 * NÃO é uma figurinha sonora nativa e não se declara como tal.
 */
export class SeparateStickerAndAudioProvider implements SoundStickerDeliveryProvider {
  readonly id = "cloud-api/sticker+voice-note";
  private readonly api: WhatsAppMessagingApi;
  private readonly linkAudioToSticker: boolean;

  constructor(api: WhatsAppMessagingApi, opts: { linkAudioToSticker?: boolean } = {}) {
    this.api = api;
    this.linkAudioToSticker = opts.linkAudioToSticker ?? true;
  }

  availability(): ProviderAvailability {
    return { available: true, supportsNativeSoundSticker: false };
  }

  async deliver(pkg: SoundStickerPackage, recipient: string, opts: { replyTo?: string } = {}): Promise<DeliveryResult> {
    const plan = planDelivery(pkg);
    // Uploads em paralelo; envios em sequência para garantir a ordem no chat.
    const [stickerMedia, audioMedia] = await Promise.all([
      this.api.uploadMedia(pkg.animation.path, pkg.animation.mimeType),
      plan.sendAudio ? this.api.uploadMedia(pkg.audio!.path, pkg.audio!.mimeType) : Promise.resolve(null),
    ]);

    const messages: SentMessageRef[] = [];
    const stickerMsg = await this.api.sendSticker(recipient, stickerMedia, { replyTo: opts.replyTo });
    messages.push({ kind: "sticker", messageId: stickerMsg, mediaId: stickerMedia });

    if (audioMedia) {
      const audioMsg = await this.api.sendAudio(recipient, audioMedia, {
        voice: true,
        replyTo: this.linkAudioToSticker ? stickerMsg : undefined,
      });
      messages.push({ kind: "audio", messageId: audioMsg, mediaId: audioMedia });
    }

    return { providerId: this.id, mode: plan.mode, messages };
  }
}
