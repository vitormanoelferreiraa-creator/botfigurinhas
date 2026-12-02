import type { DeliveryResult, SoundStickerPackage } from "../domain/types.ts";
import type { ProviderAvailability, SoundStickerDeliveryProvider } from "../delivery/SoundStickerDeliveryProvider.ts";
import { planDelivery } from "../delivery/deliveryPlan.ts";
import type { BaileysChat } from "./BaileysChat.ts";

/**
 * Figurinha sonora em UMA mensagem: StickerMessage com o AudioMessage embutido
 * (ver stickerAudioPatch.ts). Sem áudio (ou trecho silencioso) vai a figurinha
 * convencional. Se o envio falhar, o erro sobe: NÃO há envio separado de áudio.
 *
 * 28/11/2026: o som tocou só no celular do bot (quem envia). 29/11/2026: formato
 * corrigido para o do app (envelope #134). `supportsNativeSoundSticker` só
 * volta a ser true quando o som tocar no celular de QUEM PEDIU.
 * Desligável com BAILEYS_SOUND_STICKER=0.
 */
export class BaileysSoundStickerProvider implements SoundStickerDeliveryProvider {
  readonly id = "baileys/sound-sticker";
  private readonly chat: Pick<BaileysChat, "sendSticker" | "sendSoundSticker">;

  constructor(chat: Pick<BaileysChat, "sendSticker" | "sendSoundSticker">) {
    this.chat = chat;
  }

  availability(): ProviderAvailability {
    return { available: true, supportsNativeSoundSticker: false, reason: "Aguardando teste no celular de quem pediu (formato #134, 29/11/2026)." };
  }

  async deliver(pkg: SoundStickerPackage, chatId: string, opts: { replyTo?: string } = {}): Promise<DeliveryResult> {
    const plan = planDelivery(pkg);
    if (!plan.sendAudio || !pkg.audio) {
      const id = await this.chat.sendSticker(chatId, pkg.animation.path, { replyTo: opts.replyTo, animated: pkg.animation.animated });
      return { providerId: this.id, mode: "sticker_only", messages: [{ kind: "sticker", messageId: id }] };
    }
    const id = await this.chat.sendSoundSticker(chatId, pkg.animation.path, pkg.audio.path, {
      replyTo: opts.replyTo,
      animated: pkg.animation.animated,
      seconds: Math.max(1, Math.round(pkg.audio.durationMs / 1000)),
    });
    return { providerId: this.id, mode: "native_sound_sticker", messages: [{ kind: "native_sound_sticker", messageId: id }] };
  }
}
