/**
 * Link direto para um arquivo de áudio (".msc https://site/musica.mp3").
 *
 * Desligado por padrão. Só aceita sites que o administrador listou em
 * MUSIC_DIRECT_URL_DOMAINS: essa lista é a autorização (licença "site").
 * O download passa pelo SafeDownloader (anti-SSRF, limite, assinatura).
 */
import { join } from "node:path";
import { MusicError } from "../errors.ts";
import type { SafeDownloader } from "../SafeDownloader.ts";
import type { SourceGuard } from "../SourceGuard.ts";
import type { AudioCandidate, AudioFile } from "../types.ts";

export interface DirectUrlOptions {
  enabled: boolean;
  /** Domínios já normalizados (config.ts). */
  domains: readonly string[];
  downloader: Pick<SafeDownloader, "check" | "download">;
  guard: SourceGuard;
}

export interface DirectDownload {
  candidate: AudioCandidate & { license: { kind: "site"; domain: string } };
  file: AudioFile;
}

/** Título a partir do nome do arquivo: "Artista_-_Faixa.mp3" → artista/título. */
export function titleFromUrl(url: URL): { title: string; artist?: string } {
  const last = url.pathname.split("/").filter(Boolean).pop() ?? "";
  let name: string;
  try {
    name = decodeURIComponent(last);
  } catch {
    name = last;
  }
  name = name.replace(/\.[a-z0-9]{1,5}$/i, "").replace(/[_+]+/g, " ").replace(/[\u0000-\u001f\u007f]+/g, "").replace(/\s+/g, " ").trim().slice(0, 80);
  const m = /^(.+?)\s+-\s+(.+)$/.exec(name);
  if (m) return { artist: m[1]!, title: m[2]! };
  return { title: name || "Áudio" };
}

export class DirectUrlSource {
  readonly id = "direct";
  private readonly o: DirectUrlOptions;
  constructor(opts: DirectUrlOptions) {
    this.o = opts;
  }

  available(): boolean {
    return this.o.enabled && this.o.domains.length > 0;
  }

  async fetch(raw: string, destDir: string, maxBytes: number, outer?: AbortSignal): Promise<DirectDownload> {
    if (!this.available()) throw new MusicError("URL_NOT_ALLOWED", "links diretos desligados");
    // Confere antes de entrar na fila do download (resposta rápida para link recusado).
    const { url, domain } = this.o.downloader.check(raw, this.o.domains);
    const path = join(destDir, "direct.audio");
    const r = await this.o.guard.run((signal) => this.o.downloader.download(url.href, path, maxBytes, this.o.domains, signal), outer);
    const t = titleFromUrl(url);
    return {
      candidate: {
        sourceId: this.id,
        key: url.href,
        title: t.title,
        artist: t.artist ?? domain,
        downloadAllowed: true,
        license: { kind: "site", domain },
        shareUrl: url.href,
      },
      file: { path, mimetype: r.contentType, bytes: r.bytes },
    };
  }
}
