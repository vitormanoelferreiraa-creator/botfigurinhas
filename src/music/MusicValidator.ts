/**
 * Confere se o arquivo baixado é mesmo um áudio utilizável ANTES de enviar.
 * Sucesso exige as três coisas:
 *
 *  1. tamanho: não vazio e dentro do limite;
 *  2. assinatura (magic bytes) de um formato de áudio conhecido. Uma página
 *     HTML de erro salva como .mp3, por exemplo, para aqui;
 *  3. ffprobe: tem trilha de áudio, não tem vídeo, a duração é > 0 e está
 *     dentro do limite, e o codec bate com o contêiner.
 *
 * O ffprobe vem injetado (o projeto já tem o `probe` de src/media/ffmpeg.ts).
 */
import { open, stat } from "node:fs/promises";
import { MusicError } from "./errors.ts";

export type AudioFormat = "mp3" | "aac" | "m4a" | "ogg" | "flac" | "wav";

/** Formato pelos primeiros bytes do arquivo; undefined = não é áudio conhecido. */
export function sniffAudioFormat(b: Uint8Array): AudioFormat | undefined {
  const ascii = (from: number, len: number) => String.fromCharCode(...b.subarray(from, from + len));
  if (b.length >= 3 && ascii(0, 3) === "ID3") return "mp3";
  if (b.length >= 4 && ascii(0, 4) === "OggS") return "ogg";
  if (b.length >= 4 && ascii(0, 4) === "fLaC") return "flac";
  if (b.length >= 12 && ascii(0, 4) === "RIFF" && ascii(8, 4) === "WAVE") return "wav";
  if (b.length >= 8 && ascii(4, 4) === "ftyp") return "m4a";
  if (b.length >= 2 && b[0] === 0xff) {
    const b1 = b[1]!;
    // Sincronismo de quadro: 11 bits em 1. Camada 00 = ADTS (AAC); 01..11 = MPEG áudio (MP3).
    if ((b1 & 0xf6) === 0xf0) return "aac";
    if ((b1 & 0xe0) === 0xe0 && (b1 & 0x06) !== 0) return "mp3";
  }
  return undefined;
}

/** Codecs (nome do ffprobe) aceitos em cada contêiner. */
const CODECS: Record<AudioFormat, (codec: string) => boolean> = {
  mp3: (c) => c === "mp3",
  aac: (c) => c === "aac",
  m4a: (c) => c === "aac" || c === "alac" || c === "mp3",
  ogg: (c) => c === "opus" || c === "vorbis" || c === "flac",
  flac: (c) => c === "flac",
  wav: (c) => c.startsWith("pcm_"),
};

export interface AudioProbe {
  durationSec: number;
  audio: { codec: string; channels: number; sampleRate: number } | null;
  /** Há trilha de vídeo de verdade (capa de álbum não conta). */
  hasVideo: boolean;
}
export type ProbeFn = (path: string) => Promise<AudioProbe>;

export interface ValidatedAudio {
  format: AudioFormat;
  codec: string;
  durationSec: number;
  bytes: number;
}

export interface MusicValidatorOptions {
  probe: ProbeFn;
  maxBytes: number;
  maxDurationSec: number;
}

/** Folga para arredondamentos entre a duração anunciada e a medida. */
const DURATION_SLACK_SEC = 1;

export class MusicValidator {
  private readonly o: MusicValidatorOptions;
  constructor(opts: MusicValidatorOptions) {
    this.o = opts;
  }

  async validate(path: string): Promise<ValidatedAudio> {
    const invalid = (why: string, cause?: unknown) => new MusicError("INVALID_AUDIO", why, cause === undefined ? undefined : { cause });
    let bytes: number;
    try {
      bytes = (await stat(path)).size;
    } catch (e) {
      throw invalid("arquivo ausente", e);
    }
    if (bytes === 0) throw invalid("arquivo vazio");
    if (bytes > this.o.maxBytes) throw new MusicError("TOO_LARGE", `arquivo com ${bytes} bytes`);

    const head = await readHead(path, 64);
    const format = sniffAudioFormat(head);
    if (!format) throw invalid("assinatura de áudio desconhecida");

    let p: AudioProbe;
    try {
      p = await this.o.probe(path);
    } catch (e) {
      throw invalid("ffprobe não leu o arquivo", e);
    }
    if (!p.audio) throw invalid("sem trilha de áudio");
    if (p.hasVideo) throw invalid("arquivo tem vídeo");
    if (!CODECS[format](p.audio.codec)) throw invalid(`codec ${p.audio.codec} não combina com ${format}`);
    if (!(p.durationSec > 0)) throw invalid("duração inválida");
    if (p.durationSec > this.o.maxDurationSec + DURATION_SLACK_SEC) throw new MusicError("TOO_LONG", `duração ${Math.round(p.durationSec)} s`);
    return { format, codec: p.audio.codec, durationSec: p.durationSec, bytes };
  }
}

async function readHead(path: string, n: number): Promise<Uint8Array> {
  const fh = await open(path, "r");
  try {
    const buf = Buffer.alloc(n);
    const { bytesRead } = await fh.read(buf, 0, n, 0);
    return buf.subarray(0, bytesRead);
  } finally {
    await fh.close();
  }
}
