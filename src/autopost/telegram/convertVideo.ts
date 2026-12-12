import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ffmpeg } from "../../media/ffmpeg.ts";
import { parseWebp, STICKER_LIMITS } from "../../media/StickerValidator.ts";
import { StickerFormatError } from "./normalizeStatic.ts";

/**
 * Tentativas, da melhor para a menor, até caber no limite. Primeiro baixa a
 * qualidade mantendo o fps original (≤ 30); só no fim reduz o fps.
 */
const ATTEMPTS: ReadonlyArray<{ quality: number; fps?: number }> = [
  { quality: 75 },
  { quality: 55 },
  { quality: 40 },
  { quality: 40, fps: 15 },
  { quality: 30, fps: 12 },
];
/** Figurinha de vídeo do Telegram tem até 3 s; o WhatsApp aceita até 10 s. */
const MAX_SECONDS = STICKER_LIMITS.animatedMaxDurationMs / 1000;
const TIMEOUT_MS = 60_000;

export interface ConvertedSticker {
  data: Buffer;
  animated: boolean;
}

export interface ConvertVideoOptions {
  /** Limite do WebP animado (STICKER_MAX_KB; padrão STICKER_LIMITS.animatedMaxBytes, 500 KB). */
  maxBytes?: number;
}

/** Enquadra em 512x512 sem cortar, com fundo transparente. */
export const VIDEO_STICKER_FILTER = `scale=${STICKER_LIMITS.size}:${STICKER_LIMITS.size}:force_original_aspect_ratio=decrease:flags=lanczos,format=rgba,pad=${STICKER_LIMITS.size}:${STICKER_LIMITS.size}:(ow-iw)/2:(oh-ih)/2:color=0x00000000`;

function args(input: string, output: string, a: { quality: number; fps?: number }): string[] {
  return [
    // Decodificador libvpx ANTES do -i: o nativo do ffmpeg descarta a transparência do VP9.
    "-c:v", "libvpx-vp9",
    "-i", input,
    "-t", String(MAX_SECONDS),
    "-map", "0:v:0",
    "-an", "-sn", "-dn",
    "-threads", "2", // máquina de 2 GB: sem paralelismo agressivo
    "-fpsmax", "30",
    "-vf", a.fps ? `fps=${a.fps},${VIDEO_STICKER_FILTER}` : VIDEO_STICKER_FILTER,
    "-c:v", "libwebp_anim",
    "-lossless", "0",
    "-quality", String(a.quality),
    "-compression_level", "4",
    "-loop", "0",
    "-f", "webp",
    output,
  ];
}

/**
 * Converte uma figurinha de vídeo do Telegram (WebM VP9, até 3 s) em figurinha
 * animada do WhatsApp (WebP 512x512 ≤ 500 KB). Não edita nem corta nada: só
 * troca o formato. Os dois arquivos vivem numa pasta temporária própria e são
 * apagados na hora, com sucesso ou erro.
 */
export async function convertVideoSticker(data: Buffer, opts: ConvertVideoOptions = {}): Promise<ConvertedSticker> {
  const maxBytes = opts.maxBytes ?? STICKER_LIMITS.animatedMaxBytes;
  // WebM começa com o cabeçalho EBML 1A 45 DF A3.
  if (data.length < 4 || data.readUInt32BE(0) !== 0x1a45dfa3) throw new StickerFormatError("arquivo não é WebM");
  const dir = await mkdtemp(join(tmpdir(), "autopost-tg-"));
  try {
    const input = join(dir, "in.webm");
    const output = join(dir, "out.webp");
    await writeFile(input, data);
    for (const attempt of ATTEMPTS) {
      try {
        await ffmpeg(args(input, output, attempt), TIMEOUT_MS);
      } catch (e) {
        throw new StickerFormatError(`conversão falhou: ${(e as Error).message.slice(0, 200)}`);
      }
      const out = await readFile(output);
      let info;
      try {
        info = parseWebp(out);
      } catch {
        throw new StickerFormatError("conversão gerou um WebP inválido");
      }
      if (info.width !== STICKER_LIMITS.size || info.height !== STICKER_LIMITS.size) throw new StickerFormatError("conversão gerou dimensão inesperada");
      // Vídeo de um quadro só vira figurinha estática, que tem limite menor.
      const limit = info.animated ? maxBytes : STICKER_LIMITS.staticMaxBytes;
      if (out.length <= limit) return { data: out, animated: info.animated };
    }
    throw new StickerFormatError(`não coube em ${Math.round(maxBytes / 1024)} KB`);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
