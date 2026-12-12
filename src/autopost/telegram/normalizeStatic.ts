import { createRequire } from "node:module";
import { parseWebp, STICKER_LIMITS } from "../../media/StickerValidator.ts";

interface SharpChain {
  resize(w: number, h: number, o: { fit: "contain"; background: { r: number; g: number; b: number; alpha: number } }): SharpChain;
  webp(o: { quality: number; effort: number }): SharpChain;
  toBuffer(): Promise<Buffer>;
}
type Sharp = ((input: Buffer) => SharpChain) & { cache(v: boolean): void; concurrency(n: number): number };

let sharpLib: Sharp | undefined;
function sharp(): Sharp {
  if (!sharpLib) {
    const lib = createRequire(import.meta.url)("sharp") as Sharp;
    lib.cache(false); // máquina de 2 GB: sem cache de imagens do libvips
    lib.concurrency(1);
    sharpLib = lib;
  }
  return sharpLib;
}

const QUALITIES = [80, 65, 50, 35];

export class StickerFormatError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "StickerFormatError";
  }
}

/**
 * Ajusta uma figurinha estática do Telegram (WebP com um lado de 512 px) ao
 * que o WhatsApp exige: 512x512 e no máximo 100 KB. Tudo em memória. Se já
 * estiver no formato, volta sem mudança; senão centraliza com fundo
 * transparente (sem cortar) e recomprime até caber.
 */
export async function normalizeStaticSticker(data: Buffer): Promise<Buffer> {
  let info;
  try {
    info = parseWebp(data);
  } catch {
    throw new StickerFormatError("arquivo não é WebP");
  }
  if (info.animated) throw new StickerFormatError("WebP animado não é aceito nesta fonte");
  const size = STICKER_LIMITS.size;
  if (info.width === size && info.height === size && data.length <= STICKER_LIMITS.staticMaxBytes) return data;

  for (const quality of QUALITIES) {
    const out = await sharp()(data)
      .resize(size, size, { fit: "contain", background: { r: 0, g: 0, b: 0, alpha: 0 } })
      .webp({ quality, effort: 4 })
      .toBuffer();
    if (out.length <= STICKER_LIMITS.staticMaxBytes) {
      const o = parseWebp(out);
      if (o.width !== size || o.height !== size || o.animated) throw new StickerFormatError("ajuste gerou dimensão inesperada");
      return out;
    }
  }
  throw new StickerFormatError("não coube em 100 KB");
}
