import type { DeliveryResult, SoundStickerPackage } from "../domain/types.ts";
import { ProviderUnavailableError, type ProviderAvailability, type SoundStickerDeliveryProvider } from "./SoundStickerDeliveryProvider.ts";

/**
 * Ponto de extensão para figurinhas sonoras NATIVAS (áudio embutido, ícone de som).
 *
 * Status verificado em 2026-11-25:
 *  - O recurso existe apenas no app de consumidor (beta Android 2.26.41.3+).
 *  - A documentação oficial da Cloud API (Sticker messages + changelog, última
 *    entrada 2026-05-12) NÃO tem endpoint, campo nem formato para sticker com áudio.
 *    O objeto `sticker` aceita só `id`/`link` de um WebP.
 *
 * Por isso este provider fica SEMPRE indisponível. Não usar APIs privadas nem
 * simular sucesso. Para ativar no futuro:
 *   1. Meta publicar o endpoint/formato oficial.
 *   2. Implementar `deliver` com esse contrato.
 *   3. Passar no teste real (scripts/smoke-send.ts) com o áudio tocando ao
 *      tocar no ícone de som no aparelho do destinatário.
 *   4. Só então retornar available/supportsNativeSoundSticker = true.
 */
export class NativeSoundStickerProvider implements SoundStickerDeliveryProvider {
  readonly id = "cloud-api/native-sound-sticker";

  availability(): ProviderAvailability {
    return {
      available: false,
      supportsNativeSoundSticker: false,
      reason: "A WhatsApp Cloud API não documenta envio de figurinhas sonoras (verificado em 2026-11-25).",
    };
  }

  async deliver(_pkg: SoundStickerPackage, _recipient: string): Promise<DeliveryResult> {
    throw new ProviderUnavailableError(this.id, this.availability().reason!);
  }
}
