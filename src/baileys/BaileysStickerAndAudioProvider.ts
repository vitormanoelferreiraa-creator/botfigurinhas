import type { DeliveryResult, SentMessageRef, SoundStickerPackage } from "../domain/types.ts";
import type { ProviderAvailability, SoundStickerDeliveryProvider } from "../delivery/SoundStickerDeliveryProvider.ts";
import { planDelivery } from "../delivery/deliveryPlan.ts";
import type { BaileysChat } from "./BaileysChat.ts";

/**
 * Modo alternativo via Baileys: figurinha WebP animada e, em seguida, o áudio
 * original como nota de voz (ptt) citando a figurinha.
 *
 * NÃO é figurinha sonora nativa: o StickerMessage do protocolo usado pelo
 * Baileys (7.0.0-rc14) não tem campo de áudio. Este provider nunca declara
 * suporte nativo.
 */
export class BaileysStickerAndAudioProvider implements SoundStickerDeliveryProvider {
  readonly id = "baileys/sticker+voice-note";
  private readonly chat: Pick<BaileysChat, "sendSticker" | "sendVoiceNote">;
  private readonly linkAudioToSticker: boolean;

  constructor(chat: Pick<BaileysChat, "sendSticker" | "sendVoiceNote">, opts: { linkAudioToSticker?: boolean } = {}) {
    this.chat = chat;
    this.linkAudioToSticker = opts.linkAudioToSticker ?? true;
  }

  availability(): ProviderAvailability {
    return { available: true, supportsNativeSoundSticker: false };
  }

  async deliver(pkg: SoundStickerPackage, chatId: string, opts: { replyTo?: string } = {}): Promise<DeliveryResult> {
    const plan = planDelivery(pkg);
    const messages: SentMessageRef[] = [];

    const stickerId = await this.chat.sendSticker(chatId, pkg.animation.path, { replyTo: opts.replyTo, animated: pkg.animation.animated });
    messages.push({ kind: "sticker", messageId: stickerId });

    if (plan.sendAudio && pkg.audio) {
      const audioId = await this.chat.sendVoiceNote(chatId, pkg.audio.path, {
        replyTo: this.linkAudioToSticker ? stickerId : undefined,
        seconds: Math.max(1, Math.round(pkg.audio.durationMs / 1000)),
      });
      messages.push({ kind: "audio", messageId: audioId });
    }
    return { providerId: this.id, mode: plan.mode, messages };
  }
}
