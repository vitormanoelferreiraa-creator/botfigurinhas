/**
 * Biblioteca local OPCIONAL: músicas que o dono do bot tem direito de usar,
 * em `data/music/` (ou MUSIC_LIBRARY_DIR), com o nome "Artista - Título.mp3".
 * Pasta ausente ou vazia = fonte desligada; o bot não depende dela.
 */
import { copyFile, readdir, stat } from "node:fs/promises";
import { extname, join } from "node:path";
import { MusicError } from "../errors.ts";
import type { AudioCandidate, AudioFile, AuthorizedAudioSource, SearchAttempt } from "../types.ts";
import { normalizeTokens, coverage } from "../TrackMatcher.ts";

/** Formatos que o WhatsApp toca sem conversão. */
export const LIBRARY_MIMETYPES: Record<string, string> = {
  ".mp3": "audio/mpeg",
  ".m4a": "audio/mp4",
  ".ogg": "audio/ogg; codecs=opus",
  ".opus": "audio/ogg; codecs=opus",
};

export interface LocalLibraryOptions {
  dir: string;
  /** Duração em segundos (ex.: ffprobe). Opcional: sem ela a duração não é conferida. */
  probeDuration?: (path: string) => Promise<number | undefined>;
  /** Releitura da pasta no máximo a cada X ms (padrão 60 s). */
  rescanMs?: number;
  now?: () => number;
}

interface Entry {
  file: string;
  title: string;
  artist: string;
}

export function parseLibraryFileName(file: string): Entry | undefined {
  const ext = extname(file).toLowerCase();
  if (!LIBRARY_MIMETYPES[ext]) return undefined;
  const base = file.slice(0, -ext.length);
  const i = base.indexOf(" - ");
  if (i <= 0) return undefined;
  const artist = base.slice(0, i).trim();
  const title = base.slice(i + 3).trim();
  return artist && title ? { file, artist, title } : undefined;
}

export class LocalLibrarySource implements AuthorizedAudioSource {
  readonly id = "local";
  private readonly o: LocalLibraryOptions;
  private entries: Entry[] = [];
  private scannedAt = -Infinity;

  constructor(opts: LocalLibraryOptions) {
    this.o = opts;
  }

  /** Sempre "disponível": sem pasta, `find` só não acha nada. */
  available(): boolean {
    return true;
  }

  private async scan(): Promise<Entry[]> {
    const now = (this.o.now ?? Date.now)();
    if (now - this.scannedAt < (this.o.rescanMs ?? 60_000)) return this.entries;
    this.scannedAt = now;
    try {
      const files = await readdir(this.o.dir);
      this.entries = files.map(parseLibraryFileName).filter((e): e is Entry => !!e);
    } catch {
      this.entries = []; // pasta ausente: fonte vazia
    }
    return this.entries;
  }

  readonly multiAttempt = false;

  async find(attempt: SearchAttempt): Promise<AudioCandidate[]> {
    const q = normalizeTokens(attempt.text);
    const out: AudioCandidate[] = [];
    for (const e of await this.scan()) {
      // Pré-filtro barato; a decisão final é do TrackMatcher.
      if (coverage(normalizeTokens(e.title), q) < 0.5) continue;
      const durationSec = await this.o.probeDuration?.(join(this.o.dir, e.file)).catch(() => undefined);
      // Arquivo colocado pelo dono do bot: ele declara ter o direito de compartilhar.
      out.push({ sourceId: this.id, key: e.file, title: e.title, artist: e.artist, downloadAllowed: true, license: { kind: "owner" }, ...(durationSec ? { durationSec } : {}) });
    }
    return out;
  }

  async fetch(candidate: AudioCandidate, destDir: string, maxBytes: number, signal?: AbortSignal): Promise<AudioFile> {
    signal?.throwIfAborted();
    const src = join(this.o.dir, candidate.key);
    const { size } = await stat(src);
    if (size > maxBytes) throw new MusicError("TOO_LARGE", "arquivo da biblioteca acima do limite");
    const ext = extname(candidate.key).toLowerCase();
    const path = join(destDir, `local${ext}`);
    await copyFile(src, path);
    return { path, mimetype: LIBRARY_MIMETYPES[ext] ?? "audio/mpeg", bytes: size };
  }
}
