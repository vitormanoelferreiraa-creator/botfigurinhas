import type { SoundStickerPackage } from "../domain/types.ts";

const n = (v: number, d = 1) => String(Math.round(v * 10 ** d) / 10 ** d).replace(".", ",");

/**
 * Relatório técnico de uma figurinha, para o modo de teste: duração,
 * fluidez, qualidade, tamanho e sincronia. Só formata; quem decide onde
 * enviar é o StickerBot (apenas em conversas de teste, nunca nos grupos).
 * Começa com 🧪 — nunca com o comando — para não disparar o próprio bot.
 */
export function formatJobReport(pkg: SoundStickerPackage, totalMs: number): string {
  const a = pkg.animation;
  const s = pkg.segment;
  const src = a.encoder?.source;
  const lines = [
    "🧪 *Relatório de teste*",
    `• Trecho: ${n(s.startSec)}–${n(s.startSec + s.durationSec)} s de ${n(s.sourceDurationSec)} s` +
      (s.limitedBy ? ` (pedido: ${n(s.limitedBy.requestedDurationSec)} s; reduzido pelo limite de tamanho)` : ""),
    `• Animação: ${n(a.durationMs / 1000, 2)} s · ${a.frameCount} quadros · ${a.fps} fps` + (src ? ` (origem ${n(src.fps)} fps)` : ""),
    `• Imagem: ${a.width}x${a.height}` + (src ? ` (origem ${src.width}x${src.height})` : "") + ` · qualidade WebP ${a.quality}`,
    `• Tamanho: ${n(a.sizeBytes / 1024, 0)} KB de ${n((a.encoder?.maxBytes ?? 500 * 1024) / 1024, 0)} KB`,
    `• Enquadramento: ${a.encoder?.filters.includes("crop=") ? "corte (preenche o quadro)" : "encaixe (vídeo inteiro, fundo transparente)"}` +
      (a.encoder?.filters.includes("color=white") ? " · com contorno branco" : ""),
  ];
  if (pkg.audio) {
    const diff = Math.abs(pkg.audio.durationMs - a.durationMs);
    lines.push(`• Áudio: ${n(pkg.audio.durationMs / 1000, 2)} s · diferença para a animação ${diff} ms` + (pkg.audio.silent ? " · trecho silencioso" : ""));
  } else {
    lines.push("• Áudio: vídeo sem trilha de som");
  }
  if (a.metrics) {
    lines.push(`• SSIM ${n(a.metrics.ssim, 4)} · PSNR ${n(a.metrics.psnr, 2)} dB (mesmos instantes)`);
    lines.push(`• SSIM ${n(a.metrics.ssimTemporal, 4)} · PSNR ${n(a.metrics.psnrTemporal, 2)} dB (contra o original no fps de origem)`);
  } else {
    lines.push("• SSIM/PSNR: desligado (STICKER_QUALITY_METRICS=1 para medir)");
  }
  if (a.encoder) {
    const tries = a.encoder.attempts.map((t) => `${t.fps}fps/q${t.quality}=${n(t.sizeBytes / 1024, 0)}KB`).join(", ");
    lines.push(`• Codificação: ${a.encoder.attempts.length} tentativa(s) [${tries}] · ${n(a.encoder.totalMs / 1000)} s`);
  }
  lines.push(`• Tempo total: ${n(totalMs / 1000)} s`);
  return lines.join("\n");
}
