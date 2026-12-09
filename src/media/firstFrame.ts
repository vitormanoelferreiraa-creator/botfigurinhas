import { ffmpeg } from "./ffmpeg.ts";

/**
 * Guia do WhatsApp: "o primeiro quadro deve ser a imagem completa — o
 * WhatsApp termina a animação no primeiro quadro". Vídeo que começa com tela
 * preta (fade-in, abertura) deixaria a figurinha parada num quadro preto.
 *
 * Devolve quantos segundos de preto há no INÍCIO do vídeo (0 se não começa
 * preto). Analisa só os primeiros `windowSec`, em baixa resolução. Melhor
 * esforço: qualquer falha devolve 0 (nunca impede a figurinha).
 */
export async function leadingBlackSec(input: string, windowSec = 4, signal?: AbortSignal): Promise<number> {
  try {
    const { stderr } = await ffmpeg(
      ["-t", String(windowSec), "-i", input, "-map", "0:v:0", "-an", "-sn", "-dn", "-vf", "scale=160:-2,blackdetect=d=0:pix_th=0.10:pic_th=0.98", "-f", "null", "-"],
      30_000,
      signal,
    );
    return parseLeadingBlack(stderr);
  } catch {
    return 0;
  }
}

/** Lê a saída do blackdetect: só conta o trecho preto que começa no instante 0. */
export function parseLeadingBlack(stderr: string): number {
  const m = /black_start:\s*([\d.]+)\s+black_end:\s*([\d.]+)/.exec(stderr);
  if (!m) return 0;
  const start = Number(m[1]);
  const end = Number(m[2]);
  return Number.isFinite(start) && Number.isFinite(end) && start < 0.05 && end > start ? end : 0;
}
