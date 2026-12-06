/**
 * Composition root do módulo de música. Único ponto que conhece as
 * implementações concretas; o resto do bot só recebe um MessageHandler.
 */
import { ffmpeg, probe } from "../media/ffmpeg.ts";
import type { Logger } from "../util/logger.ts";
import type { MusicConfig } from "./config.ts";
import { describeMusicConfig } from "./config.ts";
import type { FetchLike } from "./http.ts";
import { MusicBot } from "./MusicBot.ts";
import { MusicProcessor, type ConvertToMp3 } from "./MusicProcessor.ts";
import { MusicService } from "./MusicService.ts";
import { MusicValidator, type ProbeFn } from "./MusicValidator.ts";
import { SafeDownloader } from "./SafeDownloader.ts";
import { DirectUrlSource } from "./sources/DirectUrlSource.ts";
import { RateLimiter } from "./RateLimiter.ts";
import { SourceGuard } from "./SourceGuard.ts";
import { OpenverseSource } from "./sources/OpenverseSource.ts";
import { InternetArchiveSource } from "./sources/InternetArchiveSource.ts";
import { LocalLibrarySource } from "./sources/LocalLibrarySource.ts";
import type { MusicChatPort } from "./types.ts";
import { YouTubeSource } from "./sources/YoutubeSource.ts";

export interface MusicModuleDeps {
  config: MusicConfig;
  chat: MusicChatPort;
  allowedChats: { has(chatId: string): boolean };
  logger: Logger;
  fetch?: FetchLike;
  probeDuration?: (path: string) => Promise<number | undefined>;
  /** ffprobe do arquivo baixado (padrão: o probe de src/media/ffmpeg.ts). */
  probe?: ProbeFn;
  /** Conversão para MP3 (padrão: ffmpeg de src/media/ffmpeg.ts). */
  convert?: ConvertToMp3;
  /** Downloader dos links (padrão: SafeDownloader real). */
  downloader?: SafeDownloader;
}

const ffprobeAudio: ProbeFn = async (path) => {
  const r = await probe(path);
  return { durationSec: r.durationSec, audio: r.audio, hasVideo: !!r.video };
};

const ffmpegToMp3: ConvertToMp3 = async (input, output) => {
  await ffmpeg(["-i", input, "-map", "0:a:0", "-vn", "-c:a", "libmp3lame", "-b:a", "192k", "-ar", "44100", output], 180_000);
};

export function buildMusicModule(d: MusicModuleDeps): MusicBot | undefined {
  const c = d.config;
  const log = d.logger.child({ component: "music" });
  log.info("comando de música", describeMusicConfig(c));
  if (!c.enabled) return undefined;

  const guard = () => new SourceGuard({ timeoutMs: c.searchTimeoutMs, cooldownMs: c.cooldownMs });
  const fetchOpt = d.fetch ? { fetch: d.fetch } : {};
  const safe = d.downloader ?? new SafeDownloader({ logger: log });
  const sources = [
    new LocalLibrarySource({ dir: c.libraryDir, ...(d.probeDuration ? { probeDuration: d.probeDuration } : {}) }),
    new YouTubeSource({ maxDurationSec: c.maxDurationSec }),
    ...(c.openverseEnabled
      ? [
        new OpenverseSource({
          sources: c.openverseSources,
          downloadDomains: c.openverseDownloadDomains,
          guard: guard(),
          downloadGuard: new SourceGuard({ timeoutMs: c.downloadTimeoutMs, cooldownMs: 0 }),
          downloader: safe,
          ...fetchOpt,
        }),
      ]
      : []),
    ...(c.archiveEnabled
      ? [
        new InternetArchiveSource({
          downloadDomains: c.archiveDownloadDomains,
          guard: new SourceGuard({ timeoutMs: 15_000, cooldownMs: c.cooldownMs }),
          downloadGuard: new SourceGuard({ timeoutMs: c.downloadTimeoutMs, cooldownMs: 0 }),
          downloader: safe,
          ...fetchOpt,
        }),
      ]
      : []),
  ];
  const direct = new DirectUrlSource({
    enabled: c.directUrlsEnabled,
    domains: c.directUrlDomains,
    downloader: safe,
    // Sem pausa: um site com 429 não deve bloquear os links de outros sites.
    guard: new SourceGuard({ timeoutMs: c.downloadTimeoutMs, cooldownMs: 0 }),
  });
  const preparer = new MusicProcessor({
    validator: new MusicValidator({ probe: d.probe ?? ffprobeAudio, maxBytes: c.maxBytes, maxDurationSec: c.maxDurationSec }),
    convert: d.convert ?? ffmpegToMp3,
    logger: log,
  });
  const service = new MusicService({ sources, preparer, direct, maxBytes: c.maxBytes, maxDurationSec: c.maxDurationSec, minMatchScore: c.minMatchScore, logger: log });
  return new MusicBot({
    chat: d.chat,
    service,
    allowedChats: d.allowedChats,
    workRoot: c.workRoot,
    suffix: c.suffix,
    maxConcurrent: c.maxConcurrentDownloads,
    rateLimiter: new RateLimiter(c.perUserPerMinute),
    globalLimiter: new RateLimiter(c.maxDownloadsPerHour, 60 * 60_000),
    requestTimeoutMs: c.requestTimeoutMs,
    logger: d.logger,
  });
}

export { loadMusicConfig } from "./config.ts";
export type { MusicConfig } from "./config.ts";
