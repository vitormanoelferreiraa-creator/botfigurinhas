import { ffmpeg } from "./ffmpeg.ts";
import type { SegmentSelection } from "../domain/types.ts";

export interface ExtractedAudio {
  /** WAV PCM mono 48 kHz — intermediário sem perdas. */
  path: string;
  peakDb: number | null;
  meanDb: number | null;
}

/** Abaixo disso o trecho é tratado como silêncio. */
export const SILENCE_PEAK_DB = -50;

/**
 * Extrai do vídeo o MESMO trecho usado pela animação, separado em WAV.
 * Se o áudio original acabar antes do vídeo, completa com silêncio para manter a sincronia.
 */
export class AudioExtractor {
  async extract(input: string, seg: SegmentSelection, outWav: string): Promise<ExtractedAudio> {
    await ffmpeg([
      "-ss", String(seg.startSec),
      "-t", String(seg.durationSec),
      "-i", input,
      "-map", "0:a:0",
      "-vn", "-sn", "-dn",
      "-af", `aresample=48000,apad=whole_dur=${seg.durationSec}`,
      "-t", String(seg.durationSec),
      "-ac", "1",
      "-ar", "48000",
      "-c:a", "pcm_s16le",
      outWav,
    ]);
    const { stderr } = await ffmpeg(["-i", outWav, "-af", "volumedetect", "-f", "null", "-"]);
    const peak = /max_volume:\s*(-?[\d.]+|-inf) dB/.exec(stderr)?.[1];
    const mean = /mean_volume:\s*(-?[\d.]+|-inf) dB/.exec(stderr)?.[1];
    const toDb = (v: string | undefined) => (v === undefined ? null : v === "-inf" ? -Infinity : Number(v));
    return { path: outWav, peakDb: toDb(peak), meanDb: toDb(mean) };
  }
}
