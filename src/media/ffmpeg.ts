import { spawn } from "node:child_process";
import ffmpegStatic from "ffmpeg-static";
import ffprobeStatic from "ffprobe-static";
import { StickerError } from "../domain/types.ts";

export const FFMPEG_PATH: string = process.env.FFMPEG_PATH || (ffmpegStatic as unknown as string);
export const FFPROBE_PATH: string = process.env.FFPROBE_PATH || ffprobeStatic.path;

export interface RunResult {
  stdout: string;
  stderr: string;
}

/** Processamento interrompido de propósito (ex.: chegou a versão HD do mesmo vídeo). Não é falha. */
export class MediaCancelledError extends StickerError {
  constructor() {
    super("CANCELLED", "processamento cancelado");
  }
}

/** Executa um binário sem shell (sem risco de injeção) com timeout; `signal` mata o processo na hora. */
export function runBinary(bin: string, args: string[], timeoutMs = 120_000, signal?: AbortSignal): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new MediaCancelledError());
    const child = spawn(bin, args, { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    const onAbort = () => {
      child.kill("SIGKILL");
      clearTimeout(timer);
      reject(new MediaCancelledError());
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => {
      stderr += d;
      if (stderr.length > 200_000) stderr = stderr.slice(-100_000);
    });
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new StickerError("MEDIA_TIMEOUT", `${bin} excedeu ${timeoutMs}ms`, "O vídeo demorou demais para processar. Tente um vídeo menor. ⏱️"));
    }, timeoutMs);
    child.on("error", (e) => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      reject(e);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      if (code === 0) resolve({ stdout, stderr });
      else reject(new Error(`${bin} saiu com código ${code}: ${stderr.trim().split(/\r?\n/).slice(-4).join(" | ")}`));
    });
  });
}

export function ffmpeg(args: string[], timeoutMs?: number, signal?: AbortSignal): Promise<RunResult> {
  return runBinary(FFMPEG_PATH, ["-hide_banner", "-nostdin", "-y", ...args], timeoutMs, signal);
}

export interface ProbeResult {
  durationSec: number;
  video: { codec: string; width: number; height: number; fps: number; rotation: number } | null;
  audio: { codec: string; channels: number; sampleRate: number } | null;
}

function parseRate(r: string | undefined): number {
  if (!r) return 0;
  const [n, d] = r.split("/").map(Number);
  if (!n || !d) return Number(r) || 0;
  return n / d;
}

/** Lê duração e trilhas do arquivo. Lança StickerError se não for um vídeo legível. */
export async function probe(path: string): Promise<ProbeResult> {
  let out: RunResult;
  try {
    out = await runBinary(FFPROBE_PATH, ["-v", "error", "-print_format", "json", "-show_format", "-show_streams", path], 30_000);
  } catch (e) {
    throw new StickerError("PROBE_FAILED", `ffprobe falhou: ${(e as Error).message}`, "Não consegui ler esse arquivo. Envie um vídeo MP4 ou GIF. 🎬");
  }
  const data = JSON.parse(out.stdout) as {
    format?: { duration?: string };
    streams?: Array<Record<string, any>>;
  };
  const streams = data.streams ?? [];
  const v = streams.find((s) => s.codec_type === "video" && s.disposition?.attached_pic !== 1);
  const a = streams.find((s) => s.codec_type === "audio");
  const streamDur = Math.max(...streams.map((s) => Number(s.duration) || 0), 0);
  const durationSec = Number(data.format?.duration) || streamDur;
  const rotation = Number(v?.tags?.rotate ?? v?.side_data_list?.find((x: any) => x.rotation !== undefined)?.rotation ?? 0) || 0;
  return {
    durationSec,
    video: v
      ? { codec: v.codec_name, width: Number(v.width), height: Number(v.height), fps: parseRate(v.avg_frame_rate) || parseRate(v.r_frame_rate), rotation }
      : null,
    audio: a ? { codec: a.codec_name, channels: Number(a.channels) || 0, sampleRate: Number(a.sample_rate) || 0 } : null,
  };
}
