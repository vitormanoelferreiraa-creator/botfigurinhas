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
/**
 * Acabamento opcional do guia do WhatsApp (desligado por padrão):
 *  - marginPx: margem transparente em volta (guia: 16 px);
 *  - strokePx: contorno branco em volta do vídeo (guia: 8 px, recomendação).
 */
export interface FrameDecoration {
  marginPx?: number;
  strokePx?: number;
}

export function stickerFrameFilter(fit: StickerFit = DEFAULT_STICKER_FIT, deco: FrameDecoration = {}): string {
  const s = STICKER_LIMITS.size;
  const m = Math.max(0, Math.round(deco.marginPx ?? 0));
  const st = Math.max(0, Math.round(deco.strokePx ?? 0));
  if (m > 0 || st > 0) {
    // O vídeo ocupa o miolo; o contorno branco envolve o vídeo; a margem fica transparente.
    const inner = s - 2 * m - 2 * st;
    const fitPart = fit === "corte"
      ? [`scale=${inner}:${inner}:force_original_aspect_ratio=increase:flags=lanczos`, `crop=${inner}:${inner}`]
      : [`scale=${inner}:${inner}:force_original_aspect_ratio=decrease:flags=lanczos`];
    return [
      ...fitPart,
      "format=rgba",
      ...(st > 0 ? [`pad=iw+${2 * st}:ih+${2 * st}:${st}:${st}:color=white`] : []),
      `pad=${s}:${s}:(ow-iw)/2:(oh-ih)/2:color=black@0`,
    ].join(",");
  }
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
