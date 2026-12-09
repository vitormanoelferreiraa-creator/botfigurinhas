import { join } from "node:path";
import { mkdir, rm } from "node:fs/promises";
import { readFile } from "node:fs/promises";
import { probe } from "./ffmpeg.ts";
import { AnimationProcessor, AnimationTooLargeError, DEFAULT_RATE_POLICY, LONG_MOTION_RATE_POLICY, withMinFps } from "./AnimationProcessor.ts";
import { leadingBlackSec } from "./firstFrame.ts";
import type { RatePolicy } from "./EncodeRatePlanner.ts";
import type { FrameDecoration, StickerFit } from "./stickerFrame.ts";
import type { QualityMeter } from "./QualityMeter.ts";
import { AudioExtractor } from "./AudioExtractor.ts";
import { AudioProcessor } from "./AudioProcessor.ts";
import { StickerValidator, STICKER_LIMITS } from "./StickerValidator.ts";
import { selectSegment, type SegmentRequest } from "./SegmentSelector.ts";
import { StickerError, type AudioMetadata, type SegmentSelection, type SoundStickerPackage } from "../domain/types.ts";
import { silentLogger, type Logger } from "../util/logger.ts";

export interface ComposerDeps {
  animation?: AnimationProcessor;
  extractor?: AudioExtractor;
  audio?: AudioProcessor;
  validator?: StickerValidator;
  logger?: Logger;
  maxSegmentSeconds?: number;
  /** Enquadramento (STICKER_FIT). Padrão: "encaixe". Ignorado se `animation` for passado. */
  fit?: StickerFit;
  /** Tamanho máximo do WebP (STICKER_MAX_KB). Padrão: 500 KB. Ignorado se `animation` for passado. */
  maxBytes?: number;
  /** Margem/contorno do guia (STICKER_MARGIN_PX / STICKER_STROKE_PX). Padrão: nenhum. Ignorado se `animation` for passado. */
  deco?: FrameDecoration;
  /** Fps mínimo (STICKER_MIN_FPS). Padrão: o da política (6 em movimento intenso). */
  minFps?: number;
  /** Quando presente, mede SSIM/PSNR de cada figurinha (caro: use em auditoria). */
  qualityMeter?: QualityMeter;
}

/** Duração mínima ao encurtar o trecho para caber no limite de tamanho. */
const MIN_SEGMENT_SECONDS = 1.5;
/** Pula no máximo isso de tela preta no início (mais que isso é conteúdo escuro de propósito). */
const MAX_LEADING_BLACK_SEC = 3;
/** Cada nova tentativa encurta pelo menos isso (evita repetir quase o mesmo trecho). */
const MAX_SHORTEN_FACTOR = 0.9;

/**
 * Orquestra o motor de mídia: seleciona o trecho, gera animação e áudio
 * sincronizados, valida os dois e devolve um SoundStickerPackage.
 * Não sabe nada sobre entrega — isso é responsabilidade dos providers.
 */
export class SoundStickerComposer {
  private readonly animation: AnimationProcessor;
  private readonly extractor: AudioExtractor;
  private readonly audio: AudioProcessor;
  private readonly validator: StickerValidator;
  private readonly log: Logger;
  private readonly maxSegmentSeconds: number;
  private readonly qualityMeter: QualityMeter | undefined;
  private readonly defaultPolicy: RatePolicy;
  private readonly longMotionPolicy: RatePolicy;

  constructor(deps: ComposerDeps = {}) {
    this.log = deps.logger ?? silentLogger;
    this.animation = deps.animation ?? new AnimationProcessor({
      logger: this.log,
      ...(deps.fit ? { fit: deps.fit } : {}),
      ...(deps.maxBytes ? { maxBytes: deps.maxBytes } : {}),
      ...(deps.deco ? { deco: deps.deco } : {}),
    });
    this.defaultPolicy = deps.minFps ? withMinFps(DEFAULT_RATE_POLICY, deps.minFps) : DEFAULT_RATE_POLICY;
    this.longMotionPolicy = deps.minFps ? withMinFps(LONG_MOTION_RATE_POLICY, deps.minFps) : LONG_MOTION_RATE_POLICY;
    this.extractor = deps.extractor ?? new AudioExtractor();
    this.audio = deps.audio ?? new AudioProcessor();
    this.validator = deps.validator ?? new StickerValidator();
    this.maxSegmentSeconds = deps.maxSegmentSeconds ?? STICKER_LIMITS.animatedMaxDurationMs / 1000;
    this.qualityMeter = deps.qualityMeter;
  }

  /** `signal`: cancela a codificação na hora (o ffmpeg em andamento é encerrado). */
  async compose(jobId: string, inputPath: string, workDir: string, request: SegmentRequest = {}, signal?: AbortSignal): Promise<SoundStickerPackage> {
    await mkdir(workDir, { recursive: true });
    const info = await probe(inputPath);
    if (!info.video) {
      throw new StickerError("NO_VIDEO_STREAM", "Arquivo sem trilha de vídeo", "Esse arquivo não tem vídeo. Envie um vídeo ou GIF. 🎬");
    }
    let segment = selectSegment(info.durationSec, this.maxSegmentSeconds, request);
    // Primeiro quadro = imagem completa (guia do WhatsApp): pula tela preta do início.
    // Só no trecho automático; o trecho pedido pelo usuário é respeitado.
    if (segment.origin === "auto" && segment.startSec === 0) {
      const black = await leadingBlackSec(inputPath, MAX_LEADING_BLACK_SEC + 1, signal);
      const left = segment.sourceDurationSec - black;
      if (black > 0.05 && black <= MAX_LEADING_BLACK_SEC && left >= MIN_SEGMENT_SECONDS) {
        const start = Math.round(black * 1000) / 1000;
        segment = { ...segment, startSec: start, durationSec: Math.round(Math.min(segment.durationSec, left) * 1000) / 1000 };
        this.log.info("início preto pulado (primeiro quadro = imagem completa)", { jobId, skippedSec: start });
      }
    }
    this.log.info("segmento selecionado", { jobId, segment, hasAudio: !!info.audio });

    const webpPath = join(workDir, "sticker.webp");
    const wavPath = join(workDir, "audio.src.wav");
    const oggPath = join(workDir, "audio.ogg");

    const source = { width: info.video.width, height: info.video.height, fps: info.video.fps };
    const requestedDurationSec = segment.durationSec;
    let policy: RatePolicy = this.defaultPolicy;
    for (;;) {
      try {
        const [animation, audio] = await Promise.all([
          this.animation.process(inputPath, segment, webpPath, source, policy, signal),
          info.audio ? this.processAudio(segment, inputPath, wavPath, oggPath) : Promise.resolve(null),
        ]);
        await this.validate(animation.path, audio, segment);
        if (this.qualityMeter && !signal?.aborted) animation.metrics = await this.measure(jobId, inputPath, segment, animation.path, animation.fps, source.fps, workDir);
        return { jobId, segment, animation, audio };
      } catch (e) {
        if (!(e instanceof AnimationTooLargeError)) throw e;
        const maxKb = Math.round(this.animation.maxBytes / 1024);
        // 1º recurso: muito movimento → mesma duração com fps/qualidade menores.
        if (policy === this.defaultPolicy) {
          policy = this.longMotionPolicy;
          this.log.info(`trecho não cabe em ${maxKb} KB na qualidade normal; mantendo a duração com fps/qualidade menores`, {
            jobId, durationSec: segment.durationSec, bytesPerSecondAtFloor: Math.round(e.bytesPerSecondAtFloor),
          });
          continue;
        }
        // Último recurso: encurtar, pelo custo medido no piso da política de movimento intenso.
        const shorter = this.fittingDuration(segment.durationSec, e.bytesPerSecondAtFloor, policy);
        if (shorter >= MIN_SEGMENT_SECONDS) {
          // O pacote sai marcado (limitedBy) para logs e relatório de teste.
          this.log.warn(`trecho não cabe em ${maxKb} KB nem com fps/qualidade mínimos; encurtando`, {
            jobId, from: segment.durationSec, to: shorter, requestedDurationSec,
            bytesPerSecondAtFloor: Math.round(e.bytesPerSecondAtFloor),
          });
          segment = { ...segment, durationSec: shorter, ...(shorter < requestedDurationSec ? { limitedBy: { reason: "size" as const, requestedDurationSec } } : {}) };
          continue;
        }
        throw e;
      } finally {
        await rm(wavPath, { force: true });
      }
    }
  }

  /** Maior duração que cabe no limite, pelo custo medido por segundo no piso de qualidade. */
  private fittingDuration(current: number, bytesPerSecond: number, policy: RatePolicy): number {
    const fit = (this.animation.maxBytes * policy.targetFill) / Math.max(1, bytesPerSecond);
    return Math.floor(Math.min(current * MAX_SHORTEN_FACTOR, fit) * 10) / 10;
  }

  /** Métrica é auditoria: falhar ao medir não pode derrubar a figurinha. */
  private async measure(jobId: string, input: string, seg: SegmentSelection, webp: string, fps: number, sourceFps: number, workDir: string) {
    try {
      const m = await this.qualityMeter!.measure(input, seg, webp, { fps, sourceFps, workDir, fit: this.animation.fit, deco: this.animation.deco });
      this.log.info("qualidade medida", { jobId, ...m });
      return m;
    } catch (e) {
      this.log.warn("falha ao medir qualidade", { jobId, error: (e as Error).message });
      return undefined;
    }
  }

  private async processAudio(seg: SegmentSelection, input: string, wav: string, ogg: string): Promise<AudioMetadata> {
    const extracted = await this.extractor.extract(input, seg, wav);
    return this.audio.process(extracted, seg.durationSec, ogg);
  }

  private async validate(webpPath: string, audio: AudioMetadata | null, seg: SegmentSelection): Promise<void> {
    const maxMs = Math.round(seg.durationSec * 1000);
    const anim = this.validator.validateAnimation(await readFile(webpPath), { maxDurationMs: maxMs, maxBytes: this.animation.maxBytes });
    const problems = [...anim.errors];
    if (audio) {
      const au = this.validator.validateAudio(await readFile(audio.path), { maxDurationMs: maxMs });
      problems.push(...au.errors);
      if (anim.info && au.info) problems.push(...this.validator.validateSync(anim.info.durationMs, au.info.durationMs).errors);
      for (const w of au.warnings) this.log.warn(w);
    }
    if (problems.length) {
      throw new StickerError("VALIDATION_FAILED", problems.join("; "));
    }
  }
}
