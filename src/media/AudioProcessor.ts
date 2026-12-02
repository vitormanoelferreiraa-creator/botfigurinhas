import { readFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { ffmpeg } from "./ffmpeg.ts";
import { parseOggOpus } from "./StickerValidator.ts";
import { SILENCE_PEAK_DB, type ExtractedAudio } from "./AudioExtractor.ts";
import type { AudioMetadata } from "../domain/types.ts";

export interface AudioProcessorOptions {
  bitrateKbps?: number;
  /** Alvo de loudness (LUFS) — próximo do usado em notas de voz/streaming. */
  targetLufs?: number;
}

/**
 * Transforma o áudio original em OGG/Opus mono 48 kHz — único formato aceito
 * pela Cloud API como nota de voz — com loudness normalizado e micro-fades
 * para não estalar no início/fim do loop.
 */
export class AudioProcessor {
  private readonly bitrateKbps: number;
  private readonly targetLufs: number;

  constructor(opts: AudioProcessorOptions = {}) {
    this.bitrateKbps = opts.bitrateKbps ?? 48;
    this.targetLufs = opts.targetLufs ?? -16;
  }

  async process(src: ExtractedAudio, durationSec: number, outOgg: string): Promise<AudioMetadata> {
    const silent = src.peakDb === null || src.peakDb <= SILENCE_PEAK_DB;
    const fadeOut = Math.min(0.08, durationSec / 4);
    const filters = [
      // Não amplifica ruído de fundo de trechos silenciosos.
      ...(silent ? [] : [`loudnorm=I=${this.targetLufs}:TP=-1.5:LRA=11`]),
      "afade=t=in:d=0.03",
      `afade=t=out:st=${Math.max(0, durationSec - fadeOut).toFixed(3)}:d=${fadeOut.toFixed(3)}`,
      "aresample=48000",
    ];
    await ffmpeg([
      "-i", src.path,
      "-af", filters.join(","),
      "-t", String(durationSec),
      "-ac", "1",
      "-ar", "48000",
      "-c:a", "libopus",
      "-b:a", `${this.bitrateKbps}k`,
      "-vbr", "on",
      "-application", "audio",
      "-map_metadata", "-1",
      "-f", "ogg",
      outOgg,
    ]);
    const buf = await readFile(outOgg);
    const info = parseOggOpus(buf);
    return {
      path: outOgg,
      mimeType: "audio/ogg",
      codec: "opus",
      channels: info.channels,
      sampleRate: 48000,
      bitrateKbps: this.bitrateKbps,
      sizeBytes: buf.length,
      durationMs: info.durationMs,
      peakDb: src.peakDb === -Infinity ? null : src.peakDb,
      silent,
      sha256: createHash("sha256").update(buf).digest("hex"),
    };
  }
}
