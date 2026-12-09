import { createRequire } from "node:module";
import { join } from "node:path";
import { readFile, writeFile, rm } from "node:fs/promises";
import { ffmpeg } from "./ffmpeg.ts";
import { stickerFrameFilter, type FrameDecoration, type StickerFit } from "./stickerFrame.ts";
import { STICKER_LIMITS } from "./StickerValidator.ts";
import type { QualityMetrics, SegmentSelection } from "../domain/types.ts";

type Sharp = (input: Buffer, opts: { pages: number }) => {
  ensureAlpha(): { raw(): { toBuffer(o: { resolveWithObject: true }): Promise<{ data: Buffer; info: { pages?: number } }> } };
};
let sharpLib: Sharp | undefined;
/** sharp (libwebp 1.6) decodifica WebP animado; o ffmpeg 6.1 embutido não decodifica. */
function sharp(): Sharp {
  if (!sharpLib) {
    const lib = createRequire(import.meta.url)("sharp") as Sharp & { cache(v: boolean): void };
    lib.cache(false);
    sharpLib = lib;
  }
  return sharpLib;
}

/** Fps máximo usado na referência temporal (vídeos de 60 fps seriam caros e não mudam a conclusão). */
const TEMPORAL_REF_MAX_FPS = 30;

/**
 * Mede a qualidade objetiva de uma figurinha contra o vídeo original:
 *  - SSIM/PSNR: cada quadro da figurinha contra o quadro original do MESMO
 *    instante, com o mesmo enquadramento e escala (stickerFrameFilter).
 *  - SSIM/PSNR temporal: contra o original no fps de origem; quadros
 *    descartados (fps menor) contam como erro — mede a fluidez.
 *
 * Só mede; não decide nada. É caro (decodifica todos os quadros), por isso o
 * composer só o usa quando habilitado.
 */
export class QualityMeter {
  async measure(input: string, seg: SegmentSelection, webpPath: string, opts: { fps: number; sourceFps: number; workDir: string; fit?: StickerFit; deco?: FrameDecoration }): Promise<QualityMetrics> {
    const t0 = Date.now();
    const S = STICKER_LIMITS.size;
    const dec = join(opts.workDir, "qm.dec.raw");
    const ref = join(opts.workDir, "qm.ref.raw");
    const refT = join(opts.workDir, "qm.reft.raw");
    const refFps = Math.min(TEMPORAL_REF_MAX_FPS, Math.max(opts.fps, Math.round(opts.sourceFps) || TEMPORAL_REF_MAX_FPS));
    try {
      const { data } = await sharp()(await readFile(webpPath), { pages: -1 }).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
      await writeFile(dec, data);
      const frame = stickerFrameFilter(opts.fit, opts.deco);
      const cut = ["-ss", String(seg.startSec), "-t", String(seg.durationSec), "-i", input, "-map", "0:v:0", "-an", "-sn", "-dn"];
      await ffmpeg([...cut, "-vf", `fps=${opts.fps},${frame}`, "-f", "rawvideo", ref], 180_000);
      await ffmpeg([...cut, "-vf", `fps=${refFps},${frame}`, "-f", "rawvideo", refT], 180_000);
      const raw = (path: string, fps: number) => ["-f", "rawvideo", "-pix_fmt", "rgba", "-s", `${S}x${S}`, "-framerate", String(fps), "-i", path];
      const compare = async (refPath: string, fps: number) => {
        const { stderr } = await ffmpeg([
          ...raw(dec, opts.fps),
          ...raw(refPath, fps),
          // Quadros da figurinha repetidos até o próximo (como o WhatsApp exibe) no fps da referência.
          "-lavfi", `[0:v]fps=${fps},format=yuv420p,split[a][c];[1:v]format=yuv420p,split[b][d];[a][b]ssim;[c][d]psnr`,
          "-f", "null", "-",
        ], 180_000);
        return {
          ssim: Number(/SSIM.*All:([\d.]+)/.exec(stderr)?.[1] ?? NaN),
          psnr: Number(/PSNR.*average:([\d.]+|inf)/.exec(stderr)?.[1]?.replace("inf", "100") ?? NaN),
        };
      };
      const same = await compare(ref, opts.fps);
      const temporal = await compare(refT, refFps);
      return { ssim: same.ssim, psnr: same.psnr, ssimTemporal: temporal.ssim, psnrTemporal: temporal.psnr, ms: Date.now() - t0 };
    } finally {
      await Promise.all([dec, ref, refT].map((p) => rm(p, { force: true })));
    }
  }
}
