/**
 * Configuração do .msc (variáveis de ambiente). Só a PRESENÇA das chaves é
 * registrada no log, nunca o valor.
 *
 *   MUSIC_ENABLED=1                   liga o comando (padrão: desligado)
 *   MUSIC_COMMAND_SUFFIX=.msc
 *   MUSIC_OPENVERSE_ENABLED=1         catálogo Openverse (padrão: ligado; sem chave)
 *   MUSIC_OPENVERSE_SOURCES=jamendo,wikimedia_audio   acervos do Openverse aceitos
 *   MUSIC_OPENVERSE_DOWNLOAD_DOMAINS=jamendo.com,wikimedia.org   de onde os arquivos podem vir
 *   MUSIC_ARCHIVE_ENABLED=1           acervo do Internet Archive (padrão: ligado; sem chave)
 *   MUSIC_ARCHIVE_DOWNLOAD_DOMAINS=archive.org   de onde os arquivos do Internet Archive podem vir
 *   MUSIC_LIBRARY_DIR=...             biblioteca local (padrão: <DATA_DIR>/music)
 *   MUSIC_MAX_FILE_SIZE_MB=16         limite prático de áudio no WhatsApp
 *   MUSIC_MAX_DURATION_SECONDS=600
 *   MUSIC_DOWNLOAD_TIMEOUT_MS=30000
 *   MUSIC_MAX_CONCURRENT_DOWNLOADS=2
 *   MUSIC_MIN_MATCH_SCORE=0.80        nota mínima de confiança (0..1)
 *   MUSIC_PER_USER_PER_MIN=3
 *   MUSIC_MAX_DOWNLOADS_PER_HOUR=60   limite do bot inteiro (protege a cota das fontes)
 *   MUSIC_REQUEST_TIMEOUT_MS=120000   prazo total de um pedido; ao acabar, tudo é cancelado
 *   MUSIC_DIRECT_URLS_ENABLED=0       links diretos ".msc https://..." (padrão: desligado)
 *   MUSIC_DIRECT_URL_DOMAINS=a.com,b.org   únicos sites aceitos (e subdomínios)
 */
import { resolve } from "node:path";
import { DEFAULT_MUSIC_SUFFIX } from "./command.ts";
import { normalizeDomain } from "./SafeDownloader.ts";

export interface MusicConfig {
  enabled: boolean;
  suffix: string;
  libraryDir: string;
  workRoot: string;
  maxDurationSec: number;
  maxBytes: number;
  perUserPerMinute: number;
  maxConcurrentDownloads: number;
  minMatchScore: number;
  searchTimeoutMs: number;
  downloadTimeoutMs: number;
  cooldownMs: number;
  maxDownloadsPerHour: number;
  requestTimeoutMs: number;
  directUrlsEnabled: boolean;
  directUrlDomains: string[];
  openverseEnabled: boolean;
  openverseSources: string[];
  openverseDownloadDomains: string[];
  archiveEnabled: boolean;
  archiveDownloadDomains: string[];
}

const truthy = (v: string | undefined) => ["1", "true", "yes", "sim", "on"].includes((v ?? "").trim().toLowerCase());

function domainList(env: NodeJS.ProcessEnv, name: string, fallback: string[]): string[] {
  const v = env[name];
  if (v === undefined || v.trim() === "") return fallback;
  return v
    .split(/[,\s]+/)
    .filter(Boolean)
    .map((d) => {
      const n = normalizeDomain(d);
      if (!n) throw new Error(`Variável ${name} inválida: "${d}" não é um domínio`);
      return n;
    });
}

function positive(env: NodeJS.ProcessEnv, name: string, fallback: number, max = Infinity): number {
  const v = env[name];
  if (v === undefined || v === "") return fallback;
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0 || n > max) throw new Error(`Variável ${name} inválida: "${v}"`);
  return n;
}

/** Nomes de acervo do Openverse ("jamendo", "wikimedia_audio"). */
function sourceList(env: NodeJS.ProcessEnv, name: string, fallback: string[]): string[] {
  const v = env[name];
  if (v === undefined || v.trim() === "") return fallback;
  return v
    .split(/[,\s]+/)
    .filter(Boolean)
    .map((s) => {
      const n = s.trim().toLowerCase();
      if (!/^[a-z0-9_]{2,40}$/.test(n)) throw new Error(`Variável ${name} inválida: "${s}"`);
      return n;
    });
}

export function loadMusicConfig(dataDir: string, env: NodeJS.ProcessEnv = process.env): MusicConfig {
  const suffix = (env.MUSIC_COMMAND_SUFFIX ?? "").trim() || DEFAULT_MUSIC_SUFFIX;
  return {
    enabled: truthy(env.MUSIC_ENABLED),
    suffix,
    libraryDir: resolve(env.MUSIC_LIBRARY_DIR || resolve(dataDir, "music")),
    workRoot: resolve(dataDir, "music-tmp"),
    maxDurationSec: positive(env, "MUSIC_MAX_DURATION_SECONDS", 600),
    maxBytes: positive(env, "MUSIC_MAX_FILE_SIZE_MB", 16) * 1024 * 1024,
    perUserPerMinute: positive(env, "MUSIC_PER_USER_PER_MIN", 3),
    maxConcurrentDownloads: Math.floor(positive(env, "MUSIC_MAX_CONCURRENT_DOWNLOADS", 2)),
    minMatchScore: positive(env, "MUSIC_MIN_MATCH_SCORE", 0.8, 1),
    searchTimeoutMs: 8_000,
    downloadTimeoutMs: positive(env, "MUSIC_DOWNLOAD_TIMEOUT_MS", 30_000),
    cooldownMs: 10 * 60_000,
    maxDownloadsPerHour: Math.floor(positive(env, "MUSIC_MAX_DOWNLOADS_PER_HOUR", 60)),
    requestTimeoutMs: positive(env, "MUSIC_REQUEST_TIMEOUT_MS", 120_000),
    directUrlsEnabled: truthy(env.MUSIC_DIRECT_URLS_ENABLED),
    directUrlDomains: domainList(env, "MUSIC_DIRECT_URL_DOMAINS", []),
    openverseEnabled: env.MUSIC_OPENVERSE_ENABLED === undefined || env.MUSIC_OPENVERSE_ENABLED.trim() === "" ? true : truthy(env.MUSIC_OPENVERSE_ENABLED),
    openverseSources: sourceList(env, "MUSIC_OPENVERSE_SOURCES", ["jamendo", "wikimedia_audio"]),
    openverseDownloadDomains: domainList(env, "MUSIC_OPENVERSE_DOWNLOAD_DOMAINS", ["jamendo.com", "wikimedia.org"]),
    archiveEnabled: env.MUSIC_ARCHIVE_ENABLED === undefined || env.MUSIC_ARCHIVE_ENABLED.trim() === "" ? true : truthy(env.MUSIC_ARCHIVE_ENABLED),
    archiveDownloadDomains: domainList(env, "MUSIC_ARCHIVE_DOWNLOAD_DOMAINS", ["archive.org"]),
  };
}

/** Resumo para o log: presença das chaves, nunca os valores. */
export function describeMusicConfig(c: MusicConfig): Record<string, unknown> {
  return {
    enabled: c.enabled,
    suffix: c.suffix,
    openverse: c.openverseEnabled,
    openverseSources: c.openverseSources,
    archive: c.archiveEnabled,
    maxDurationSec: c.maxDurationSec,
    maxMb: Math.round(c.maxBytes / 1024 / 1024),
    maxConcurrentDownloads: c.maxConcurrentDownloads,
    minMatchScore: c.minMatchScore,
    perUserPerMinute: c.perUserPerMinute,
    maxDownloadsPerHour: c.maxDownloadsPerHour,
    requestTimeoutMs: c.requestTimeoutMs,
    directUrls: c.directUrlsEnabled,
    directUrlDomains: c.directUrlDomains.length,
  };
}
