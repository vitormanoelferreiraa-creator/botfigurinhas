import { readFile, stat, rm, rename } from "node:fs/promises";
import { createHash } from "node:crypto";
import { ffmpeg, MediaCancelledError } from "./ffmpeg.ts";
import { parseWebp, STICKER_LIMITS } from "./StickerValidator.ts";
import { DEFAULT_STICKER_FIT, stickerFrameFilter, type FrameDecoration, type StickerFit } from "./stickerFrame.ts";
import { EncodeRatePlanner, type Attempt, type Measured, type RatePolicy } from "./EncodeRatePlanner.ts";
import { StickerError, type AnimationMetadata, type EncodeAttemptRecord, type SegmentSelection } from "../domain/types.ts";
import { silentLogger, type Logger } from "../util/logger.ts";

/**
 * Política de codificação, definida por medição (trechos de 10 s, 512x512,
 * limite de 500 KB; SSIM contra o original a 30 fps, que mede nitidez e
 * fluidez juntas):
 *  - pouco movimento: melhor em 15 fps / qualidade 40;
 *  - movimento médio: melhor em 10 fps / qualidade 23;
 *  - muito movimento: melhor em  8 fps / qualidade 21.
 * Nos três casos o ótimo é "o fps mais alto que ainda mantém qualidade ≥ 20";
 * abaixo de 20 o ganho de fluidez não compensa os artefatos.
 */
export const DEFAULT_RATE_POLICY: RatePolicy = {
  fpsCandidates: [15, 12, 10, 8],
  startFps: 12,
  qualityStart: 50,
  qualityMax: 90,
  qualityFloor: 20,
  targetFill: 0.96,
  qualityTolerance: 4,
  maxEncodes: 6,
};

/**
 * Política para movimento intenso: usada quando a política normal não cabe na
 * duração pedida. Aceita fps e qualidade menores para MANTER a duração; só se
 * nem assim couber é que o trecho é encurtado (último recurso).
 */
export const LONG_MOTION_RATE_POLICY: RatePolicy = {
  ...DEFAULT_RATE_POLICY,
  fpsCandidates: [8, 6],
  startFps: 8,
  qualityStart: 10,
  qualityFloor: 0,
};

/**
 * Aplica um fps mínimo (STICKER_MIN_FPS) a uma política: remove os candidatos
 * abaixo dele. Sem candidato restante, usa o próprio mínimo.
 */
export function withMinFps(p: RatePolicy, minFps: number): RatePolicy {
  const fps = p.fpsCandidates.filter((f) => f >= minFps);
  if (fps.length === p.fpsCandidates.length) return p;
  const candidates = fps.length ? fps : [minFps];
  return { ...p, fpsCandidates: candidates, startFps: candidates.includes(p.startFps) ? p.startFps : candidates[candidates.length - 1]! };
}

/** libwebp: nível 4 é ~20x mais rápido que o 6 para ~3% de diferença de tamanho. */
const COMPRESSION_LEVEL = 4;
/** Presets do libwebp ("photo", "picture") não mudaram a relação qualidade/tamanho nas medições. */
const PRESET = "default";

/** A animação não cabe no limite nem no menor fps com o piso de qualidade. */
export class AnimationTooLargeError extends StickerError {
  readonly bytesPerSecondAtFloor: number;
  readonly attempts: EncodeAttemptRecord[];
  constructor(bytesPerSecondAtFloor: number, attempts: EncodeAttemptRecord[], maxBytes: number) {
    super(
      "ANIMATION_TOO_LARGE",
      `WebP não coube em ${maxBytes} bytes sem cair abaixo do piso de qualidade (~${Math.round(bytesPerSecondAtFloor)} B/s)`,
      "Esse trecho tem movimento demais para caber numa figurinha. Tente um trecho mais curto. ✂️",
    );
    this.bytesPerSecondAtFloor = bytesPerSecondAtFloor;
    this.attempts = attempts;
  }
}

/**
 * Converte o trecho de vídeo para WebP animado 512x512 preenchendo o quadro
 * inteiro (corte central, como as figurinhas do WhatsApp), no formato aceito
 * pelo WhatsApp (≤ STICKER_MAX_KB, padrão 500 KB; loop infinito).
 *
 * Responsabilidade: executar as codificações. QUAL fps/qualidade tentar é
 * decisão do EncodeRatePlanner; o enquadramento vem de stickerFrameFilter.
 * Cada tentativa vai para um arquivo próprio: a melhor é renomeada para o
 * destino, sem recodificar.
 */
export class AnimationProcessor {
  private readonly policy: RatePolicy;
  /** Limite de tamanho do WebP (STICKER_MAX_KB). */
  readonly maxBytes: number;
  private readonly log: Logger;

  /** Enquadramento usado (o QualityMeter precisa do mesmo). */
  readonly fit: StickerFit;
  /** Margem/contorno opcionais (STICKER_MARGIN_PX / STICKER_STROKE_PX). */
  readonly deco: FrameDecoration;

  constructor(opts: { policy?: RatePolicy; maxBytes?: number; logger?: Logger; fit?: StickerFit; deco?: FrameDecoration } = {}) {
    this.policy = opts.policy ?? DEFAULT_RATE_POLICY;
    this.fit = opts.fit ?? DEFAULT_STICKER_FIT;
    this.deco = opts.deco ?? {};
    this.maxBytes = opts.maxBytes ?? STICKER_LIMITS.animatedMaxBytes;
    this.log = opts.logger ?? silentLogger;
  }

  static filters(fps: number, fit: StickerFit = DEFAULT_STICKER_FIT, deco: FrameDecoration = {}): string {
    return `fps=${fps},${stickerFrameFilter(fit, deco)}`;
  }

  private args(input: string, seg: SegmentSelection, a: Attempt, out: string): string[] {
    return [
      // -ss/-t ANTES do -i: mesmo recorte usado no AudioExtractor => sincronia.
      "-ss", String(seg.startSec),
      "-t", String(seg.durationSec),
      "-i", input,
      "-map", "0:v:0",
      "-an", "-sn", "-dn",
      "-vf", AnimationProcessor.filters(a.fps, this.fit, this.deco),
      "-c:v", "libwebp_anim",
      "-lossless", "0",
      "-quality", String(a.quality),
      "-compression_level", String(COMPRESSION_LEVEL),
      "-loop", "0",
      "-f", "webp",
      out,
    ];
  }

  async process(
    input: string,
    seg: SegmentSelection,
    outPath: string,
    source: { width: number; height: number; fps: number } | null = null,
    policy: RatePolicy = this.policy,
    signal?: AbortSignal,
  ): Promise<AnimationMetadata> {
    const planner = new EncodeRatePlanner(policy);
    const t0 = Date.now();
    const history: Measured[] = [];
    const records: EncodeAttemptRecord[] = [];
    const files = new Map<string, string>();
    const key = (a: Attempt) => `${a.fps}-${a.quality}`;
    try {
      for (;;) {
        const step = planner.next(history, this.maxBytes, seg.durationSec);
        if (step.kind === "too-large") {
          throw new AnimationTooLargeError(step.bytesPerSecondAtFloor, records, this.maxBytes);
        }
        if (step.kind === "done") {
          const chosen = files.get(key(step.best))!;
          await rename(chosen, outPath);
          files.delete(key(step.best));
          return await this.metadata(outPath, step.best, records, Date.now() - t0, source);
        }
        const a = step.attempt;
        const file = `${outPath}.${key(a)}.tmp`;
        const te = Date.now();
        if (signal?.aborted) throw new MediaCancelledError();
        await ffmpeg(this.args(input, seg, a, file), 180_000, signal);
        const { size } = await stat(file);
        files.set(key(a), file);
        history.push({ ...a, sizeBytes: size });
        records.push({ ...a, sizeBytes: size, ms: Date.now() - te });
        this.log.debug("webp encode", { fps: a.fps, quality: a.quality, size, fits: size <= this.maxBytes });
      }
    } finally {
      await Promise.all([...files.values()].map((f) => rm(f, { force: true })));
    }
  }

  private async metadata(path: string, best: Measured, attempts: EncodeAttemptRecord[], totalMs: number, source: { width: number; height: number; fps: number } | null): Promise<AnimationMetadata> {
    const buf = await readFile(path);
    const info = parseWebp(buf);
    return {
      path,
      mimeType: "image/webp",
      sizeBytes: buf.length,
      width: info.width,
      height: info.height,
      animated: info.animated,
      frameCount: info.frameCount,
      durationMs: info.durationMs,
      fps: best.fps,
      quality: best.quality,
      sha256: createHash("sha256").update(buf).digest("hex"),
      encoder: {
        codec: "libwebp_anim",
        filters: AnimationProcessor.filters(best.fps, this.fit, this.deco),
        compressionLevel: COMPRESSION_LEVEL,
        preset: PRESET,
        attempts,
        totalMs,
        source,
        maxBytes: this.maxBytes,
      },
    };
  }
}
