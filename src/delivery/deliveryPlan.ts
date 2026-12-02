import type { DeliveryMode, SoundStickerPackage } from "../domain/types.ts";

export interface DeliveryPlan {
  /** Enviar o áudio original como nota de voz junto com a figurinha. */
  sendAudio: boolean;
  mode: Extract<DeliveryMode, "sticker_plus_voice_note" | "sticker_only">;
}

/**
 * Regra única, compartilhada por todos os providers do modo alternativo:
 * sem trilha de áudio ou com trecho silencioso, vai só a figurinha.
 */
export function planDelivery(pkg: SoundStickerPackage): DeliveryPlan {
  const sendAudio = pkg.audio !== null && !pkg.audio.silent;
  return { sendAudio, mode: sendAudio ? "sticker_plus_voice_note" : "sticker_only" };
}
