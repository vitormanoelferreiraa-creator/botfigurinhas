import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ffmpeg } from "../src/media/ffmpeg.ts";
import type { WhatsAppMessagingApi } from "../src/whatsapp/CloudApiClient.ts";

export async function tempDir(prefix = "sticker-ai-"): Promise<string> {
  return mkdtemp(join(tmpdir(), prefix));
}

export interface VideoSpec {
  width?: number;
  height?: number;
  seconds?: number;
  fps?: number;
  /** "tone" = senoide audível, "silence" = trilha muda, "none" = sem trilha, "short" = áudio só nos 2 s iniciais */
  audio?: "tone" | "silence" | "none" | "short";
  /**
   * "noise" = autômato celular (incompressível, patológico);
   * "motion" = zoom contínuo com textura fina e ruído de sensor (movimento intenso realista);
   * "still" = fundo parado detalhado com um objeto se movendo (pouco movimento).
   */
  pattern?: "testsrc" | "noise" | "motion" | "still" | "heavy";
}

/** Gera um MP4 sintético com ffmpeg (lavfi). */
export async function makeVideo(dir: string, name: string, spec: VideoSpec = {}): Promise<string> {
  const { width = 640, height = 360, seconds = 6, fps = 30, audio = "tone", pattern = "testsrc" } = spec;
  const out = join(dir, `${name}.mp4`);
  const video = {
    noise: `cellauto=s=${width}x${height}:rate=${fps}:rule=110`,
    motion: `mandelbrot=s=${width}x${height}:rate=${fps}:start_scale=1.5:end_scale=0.6,gblur=sigma=1.2,noise=alls=3:allf=t`,
    heavy: `mandelbrot=s=${width}x${height}:rate=${fps}:start_scale=2:end_scale=0.3,noise=alls=20:allf=t`,
    still: `mandelbrot=s=${width}x${height}:end_pts=0,trim=end_frame=1,loop=loop=-1:size=1,fps=${fps},setpts=N/${fps}/TB[bg];testsrc2=s=${Math.round(width / 3)}x${Math.round(width / 3)}:r=${fps}[fg];[bg][fg]overlay=x='W/3+W/4*sin(t*2)':y='H/3+H/5*cos(t*1.3)',noise=alls=3:allf=t`,
    testsrc: `testsrc2=size=${width}x${height}:rate=${fps}`,
  }[pattern];
  const args = ["-f", "lavfi", "-i", video];
  if (audio === "tone") args.push("-f", "lavfi", "-i", "sine=frequency=440:sample_rate=44100");
  if (audio === "silence") args.push("-f", "lavfi", "-i", "anullsrc=r=44100:cl=stereo");
  if (audio === "short") args.push("-f", "lavfi", "-i", "sine=frequency=660:duration=2");
  args.push("-t", String(seconds), "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p");
  // Com "short", a saída mantém 6 s de vídeo e só 2 s de áudio (sem -shortest).
  if (audio !== "none") args.push("-c:a", "aac", "-ac", "2");
  args.push(out);
  await ffmpeg(args, 60_000);
  return out;
}

export interface Call {
  method: string;
  args: unknown[];
}

/** Implementação falsa da Cloud API que registra todas as chamadas. */
export class FakeApi implements WhatsAppMessagingApi {
  readonly calls: Call[] = [];
  private n = 0;
  mediaFiles = new Map<string, string>();
  uploads: Array<{ path: string; mimeType: string; bytes: Buffer }> = [];

  private id(prefix: string): string {
    return `${prefix}.${++this.n}`;
  }
  async uploadMedia(path: string, mimeType: string): Promise<string> {
    this.calls.push({ method: "uploadMedia", args: [path, mimeType] });
    this.uploads.push({ path, mimeType, bytes: await readFile(path) });
    return this.id("media");
  }
  async sendSticker(to: string, mediaId: string, opts?: { replyTo?: string }): Promise<string> {
    this.calls.push({ method: "sendSticker", args: [to, mediaId, opts] });
    return this.id("wamid.sticker");
  }
  async sendAudio(to: string, mediaId: string, opts?: { voice?: boolean; replyTo?: string }): Promise<string> {
    this.calls.push({ method: "sendAudio", args: [to, mediaId, opts] });
    return this.id("wamid.audio");
  }
  async sendText(to: string, body: string, opts?: { replyTo?: string }): Promise<string> {
    this.calls.push({ method: "sendText", args: [to, body, opts] });
    return this.id("wamid.text");
  }
  async sendReaction(to: string, messageId: string, emoji: string): Promise<void> {
    this.calls.push({ method: "sendReaction", args: [to, messageId, emoji] });
  }
  async markRead(messageId: string): Promise<void> {
    this.calls.push({ method: "markRead", args: [messageId] });
  }
  async downloadMedia(mediaId: string): Promise<{ data: Buffer; mimeType: string }> {
    this.calls.push({ method: "downloadMedia", args: [mediaId] });
    const p = this.mediaFiles.get(mediaId);
    if (!p) throw new Error(`mídia ${mediaId} não existe`);
    return { data: await readFile(p), mimeType: "video/mp4" };
  }
  methods(): string[] {
    return this.calls.map((c) => c.method);
  }
}
