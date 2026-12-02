import { STICKER_LIMITS } from "./StickerValidator.ts";

/**
 * Como o vídeo ocupa o quadro 512x512 da figurinha (o quadro é sempre 512x512):
 *  - "encaixe" (padrão): o vídeo INTEIRO cabe no quadro, centralizado, com o
 *    resto transparente — como o criador de figurinhas do WhatsApp e as
 *    primeiras figurinhas do bot. A área transparente quase não ocupa bytes:
 *    medido 28–45% menor que o corte (pouco/médio movimento), sobra para fps
 *    e qualidade.
 *  - "corte" (backup, STICKER_FIT=corte): amplia até cobrir o quadro e corta
 *    o excesso no centro (preenche 100%, perde as bordas do vídeo).
 */
export type StickerFit = "encaixe" | "corte";
export const DEFAULT_STICKER_FIT: StickerFit = "encaixe";

export function parseStickerFit(v: string | undefined): StickerFit {
  const s = (v ?? "").trim().toLowerCase();
  if (!s) return DEFAULT_STICKER_FIT;
  if (s === "encaixe" || s === "corte") return s;
  throw new Error(`STICKER_FIT inválido: "${v}" (use "encaixe" ou "corte")`);
}

/**
 * Filtro de enquadramento. Fonte única usada pelo AnimationProcessor
 * (codificação) e pelo QualityMeter (referência), para que a comparação use
 * exatamente o mesmo enquadramento e escala.
 */
export function stickerFrameFilter(fit: StickerFit = DEFAULT_STICKER_FIT): string {
  const s = STICKER_LIMITS.size;
  // RGBA de propósito: o libwebp converte para YUV com a matriz que o
  // decodificador espera (BT.601). Entregar yuv420p direto (vídeo BT.709)
  // custou ~11 dB de PSNR nas medições, sem ganho de tamanho.
  // lanczos: o melhor dos filtros do swscale para reduzir/ampliar com nitidez.
  if (fit === "corte") {
    return [`scale=${s}:${s}:force_original_aspect_ratio=increase:flags=lanczos`, `crop=${s}:${s}`, "format=rgba"].join(",");
  }
  return [
    `scale=${s}:${s}:force_original_aspect_ratio=decrease:flags=lanczos`,
    "format=rgba",
    `pad=${s}:${s}:(ow-iw)/2:(oh-ih)/2:color=black@0`,
  ].join(",");
}
