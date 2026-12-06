/**
 * Prepara o áudio validado para o WhatsApp.
 *
 * - Formatos que o WhatsApp toca direto (MP3, M4A/AAC, OGG/Opus) vão como
 *   vieram, sem nenhuma alteração.
 * - Os outros (FLAC, WAV, OGG/Vorbis, AAC cru, M4A/ALAC) são convertidos
 *   para MP3. Só uma conversão roda por vez: o ffmpeg é pesado e divide a
 *   máquina com as figurinhas.
 * - Se houver licença explícita que proíba modificação (ex.: ND), o arquivo
 *   não é alterado. Se a licença for ausente/"unknown", permite seguir.
 * - O resultado da conversão passa de novo pelo validador.
 */
import { basename, extname, join } from "node:path";
import { Semaphore } from "../util/Semaphore.ts";
import { silentLogger, type Logger } from "../util/logger.ts";
import { cancelledError, MusicError } from "./errors.ts";
import { allowsModification, type License } from "./licensePolicy.ts";
import type { MusicValidator, ValidatedAudio } from "./MusicValidator.ts";
import type { AudioFile, AudioPreparer, PreparedAudio } from "./types.ts";

export type LicenseInput = License | "unknown" | undefined;

/** Mimetype para enviar sem converter; undefined = precisa converter. */
export function deliveryMimetype(v: Pick<ValidatedAudio, "format" | "codec">): string | undefined {
  if (v.format === "mp3") return "audio/mpeg";
  if (v.format === "m4a" && v.codec === "aac") return "audio/mp4";
  if (v.format === "ogg" && v.codec === "opus") return "audio/ogg; codecs=opus";
  return undefined;
}

/** Converte `input` para MP3 em `output` (lança se falhar). */
export type ConvertToMp3 = (input: string, output: string) => Promise<void>;

export interface MusicProcessorDeps {
  validator: Pick<MusicValidator, "validate">;
  convert: ConvertToMp3;
  /** Conversões simultâneas (padrão 1). */
  maxConcurrentConversions?: number;
  logger?: Logger;
}

function canModifyAudio(license: LicenseInput): boolean {
  if (!license || license === "unknown") return true;
  return allowsModification(license);
}

export class MusicProcessor implements AudioPreparer {
  private readonly d: MusicProcessorDeps;
  private readonly gate: Semaphore;
  private readonly log: Logger;

  constructor(deps: MusicProcessorDeps) {
    this.d = deps;
    this.gate = new Semaphore(deps.maxConcurrentConversions ?? 1);
    this.log = deps.logger ?? silentLogger;
  }

  async prepare(
    file: AudioFile,
    license: LicenseInput,
    workDir: string,
    signal?: AbortSignal,
  ): Promise<PreparedAudio> {
    signal?.throwIfAborted();
    const v = await this.d.validator.validate(file.path);
    this.log.info("música: áudio validado", {
      format: v.format,
      codec: v.codec,
      durationSec: Math.round(v.durationSec),
      bytes: v.bytes,
    });

    const mimetype = deliveryMimetype(v);
    if (mimetype) {
      return {
        path: file.path,
        mimetype,
        bytes: v.bytes,
        durationSec: v.durationSec,
        converted: false,
      };
    }

    if (!canModifyAudio(license)) {
      throw new MusicError(
        "NOT_AUTHORIZED",
        `formato ${v.format}/${v.codec} exige conversão e a licença não permite alterar`,
      );
    }

    const out = join(workDir, `${basename(file.path, extname(file.path))}-convertido.mp3`);
    const started = Date.now();
    try {
      // Cancelado enquanto esperava a vez: nem começa a converter.
      await this.gate.run(async () => {
        signal?.throwIfAborted();
        await this.d.convert(file.path, out);
      });
    } catch (e) {
      if (signal?.aborted) throw cancelledError(signal);
      throw new MusicError("INVALID_AUDIO", "falha na conversão", { cause: e });
    }

    signal?.throwIfAborted();
    const c = await this.d.validator.validate(out);
    if (c.format !== "mp3") {
      throw new MusicError("INVALID_AUDIO", "conversão não gerou MP3");
    }

    this.log.info("música: áudio convertido", {
      from: `${v.format}/${v.codec}`,
      ms: Date.now() - started,
      bytes: c.bytes,
    });

    return {
      path: out,
      mimetype: "audio/mpeg",
      bytes: c.bytes,
      durationSec: c.durationSec,
      converted: true,
    };
  }
}