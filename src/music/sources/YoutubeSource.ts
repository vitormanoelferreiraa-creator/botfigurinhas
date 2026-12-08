
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import type {
  AudioCandidate,
  AudioFile,
  AudioSource,
  SearchAttempt,
} from "../types.ts";

import { existsSync } from "node:fs";
const localYtDlp = path.resolve(process.cwd(), process.platform === "win32" ? "yt-dlp.exe" : "yt-dlp");
if (process.platform !== "win32" && existsSync(localYtDlp)) {
  try { fs.chmodSync(localYtDlp, 0o755);} catch {}
}
const ytDlpBin = existsSync(localYtDlp) ? localYtDlp : "yt-dlp";



export interface YouTubeSourceOptions {
  /** Caminho ou nome do executável yt-dlp (padrão: "yt-dlp"). */
  ytDlpBin?: string;
  /** Duração máxima em segundos aceita na busca (opcional). */
  maxDurationSec?: number;
}

function execYtDlp(
  bin: string,
  args: string[],
  signal?: AbortSignal,
): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      return reject(new Error("Operação cancelada pelo AbortSignal."));
    }

    const cookiesPath = process.env.YTDLP_COOKIES ?? "/home/node/cookies/cookies.txt";
    const withCookies = existsSync(cookiesPath) && !args.includes("--cookies") ? ["--cookies", cookiesPath, ...args] : args;
    // Mesmas opções do /home/node/.config/yt-dlp/config do servidor, agora no código
    // (aquele arquivo fica fora do projeto e some se o app for recriado).
    const runtimeArgs = [
      ...(withCookies.includes("--js-runtimes") ? [] : ["--js-runtimes", "node"]),
      ...(withCookies.includes("--remote-components") ? [] : ["--remote-components", "ejs:github"]),
    ];
    const finalArgs = [...runtimeArgs, ...withCookies];
    const child = spawn(bin, finalArgs, { windowsHide: true });
    let stdout = "";
    let stderr = "";

    const onAbort = () => {
      child.kill("SIGTERM");
      reject(new Error("Operação cancelada pelo AbortSignal."));
    };

    signal?.addEventListener("abort", onAbort, { once: true });

    child.stdout.on("data", (chunk) => {
      stdout += chunk.toString();
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString();
    });

    child.on("error", (err) => {
      signal?.removeEventListener("abort", onAbort);
      reject(err);
    });

    child.on("close", (code) => {
      signal?.removeEventListener("abort", onAbort);
      if (code === 0) {
        resolve({ stdout, stderr });
      } else {
        reject(new Error(stderr.trim() || `yt-dlp finalizou com código ${code}`));
      }
    });
  });
}

export class YouTubeSource implements AudioSource {
  readonly id = "youtube";
  readonly multiAttempt = true;
  private readonly ytDlpBin: string;
  private readonly maxDurationSec?: number;

  constructor(opts: YouTubeSourceOptions = {}) {
    this.ytDlpBin = opts.ytDlpBin ?? ytDlpBin;
    this.maxDurationSec = opts.maxDurationSec;
  }

  available(): boolean {
    return Boolean(this.ytDlpBin);
  }

  async find(attempt: SearchAttempt, signal?: AbortSignal): Promise<AudioCandidate[]> {
    const query = attempt.artist
      ? `${attempt.artist} - ${attempt.title ?? attempt.text}`
      : attempt.text;

    const { stdout } = await execYtDlp(
      this.ytDlpBin,
      [
        "--dump-json",
        "--no-playlist",
        "--flat-playlist",
        "--no-warnings",
        `ytsearch5:${query}`,
      ],
      signal,
    );

    const results: AudioCandidate[] = [];
    for (const line of stdout.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;

      try {
        const data = JSON.parse(trimmed);
        const videoId = String(data.id ?? "");
        if (!videoId) continue;

        const durationSec =
          typeof data.duration === "number" && Number.isFinite(data.duration)
            ? data.duration
            : undefined;

        if (
          this.maxDurationSec !== undefined &&
          durationSec !== undefined &&
          durationSec > this.maxDurationSec
        ) {
          continue;
        }

        const watchUrl =
          typeof data.webpage_url === "string" && data.webpage_url
            ? data.webpage_url
            : `https://www.youtube.com/watch?v=${videoId}`;

        results.push({
          sourceId: this.id,
          key: videoId,
          title: String(data.title ?? "Sem título"),
          artist: String(data.uploader ?? data.channel ?? "Desconhecido"),
          durationSec,
          downloadAllowed: true,
          license: "unknown",
          shareUrl: watchUrl,
          sourceUrl: watchUrl,
        });
      } catch {
        // Ignora linhas que não sejam JSON válido
      }
    }

    return results;
  }

  async fetch(
    candidate: AudioCandidate,
    destDir: string,
    maxBytes: number,
    signal?: AbortSignal,
  ): Promise<AudioFile> {
    fs.mkdirSync(destDir, { recursive: true });
    const targetUrl = candidate.sourceUrl ?? candidate.shareUrl;
    if (!targetUrl) {
      throw new Error("Candidato do YouTube sem URL de origem.");
    }

    const outTemplate = path.join(destDir, `${candidate.key}.%(ext)s`);

    await execYtDlp(
      this.ytDlpBin,
      [
        "-f",
        "bestaudio[ext=m4a]/bestaudio/best",
        "--no-playlist",
        "--no-warnings",
        "--max-filesize",
        String(maxBytes),
        "-o",
        outTemplate,
        targetUrl,
      ],
      signal,
    );

    const files = fs
      .readdirSync(destDir)
      .filter((name) => name.startsWith(`${candidate.key}.`) && !name.endsWith(".part"));

    if (files.length === 0) {
      throw new Error("Arquivo de áudio não foi gerado após o download do yt-dlp.");
    }

    const filePath = path.join(destDir, files[0]);
    const stat = fs.statSync(filePath);
    if (stat.size <= 0 || stat.size > maxBytes) {
      throw new Error("Arquivo baixado vazio ou acima do limite permitido.");
    }

    const ext = path.extname(filePath).toLowerCase();
    const mimetype =
      ext === ".m4a" || ext === ".mp4"
        ? "audio/mp4"
        : ext === ".webm" || ext === ".opus"
          ? "audio/ogg"
          : "audio/mpeg";

    return {
      path: filePath,
      mimetype,
      bytes: stat.size,
    };
  }
}