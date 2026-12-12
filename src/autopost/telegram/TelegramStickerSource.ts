import { errorFields, silentLogger, type Logger } from "../../util/logger.ts";
import type { PostedLog } from "../PostedLog.ts";
import type { Candidate, CandidateSource } from "../types.ts";
import type { TelegramClient } from "./TelegramClient.ts";
import { convertVideoSticker, type ConvertedSticker } from "./convertVideo.ts";
import { normalizeStaticSticker } from "./normalizeStatic.ts";

/** Lista de um pacote fica em memória por este tempo (só ids, sem imagens). */
const PACK_TTL_MS = 6 * 3600_000;
/** Falhas de uma figurinha antes de ela ser ignorada até o bot reiniciar. */
const MAX_FAILS = 2;

interface PackEntry {
  at: number;
  /** file_unique_id (estável) e file_id (para baixar) das estáticas e das de vídeo. */
  stickers: Array<{ uid: string; fileId: string; video: boolean }>;
}

export interface TelegramStickerSourceOptions {
  client: Pick<TelegramClient, "getStickerSet" | "downloadFile">;
  packs: string[];
  posted: PostedLog;
  logger?: Logger;
  now?: () => number;
  /** Ajuste para 512x512 ≤ 100 KB (injetável nos testes). */
  normalize?: (data: Buffer) => Promise<Buffer>;
  /**
   * Inclui as figurinhas de vídeo (convertidas com o ffmpeg na hora do envio,
   * marcadas como "pesadas": o agendador limita quantas saem por ciclo).
   * Padrão false = só estáticas.
   */
  video?: boolean;
  /** Conversão WebM → WebP animado (injetável nos testes). */
  convertVideo?: (data: Buffer) => Promise<ConvertedSticker>;
  /** Limite do WebP animado convertido (STICKER_MAX_KB). */
  animatedMaxBytes?: number;
}

/**
 * Figurinhas SEM som de pacotes públicos do Telegram, pela Bot API oficial.
 * Estáticas (.webp, ajustadas em memória) e de vídeo (.webm, convertidas em
 * WebP animado pelo ffmpeg numa pasta temporária apagada na hora). As
 * animadas .tgs (Lottie) ficam de fora. Cada uma é baixada só na hora do
 * envio e descartada; só o id e a data do envio ficam registrados.
 */
export class TelegramStickerSource implements CandidateSource {
  readonly name = "telegram";
  private readonly o: TelegramStickerSourceOptions;
  private readonly log: Logger;
  private readonly now: () => number;
  private readonly normalize: (data: Buffer) => Promise<Buffer>;
  private readonly convertVideo: (data: Buffer) => Promise<ConvertedSticker>;
  private readonly video: boolean;
  private readonly packCache = new Map<string, PackEntry>();
  private readonly fails = new Map<string, number>();

  constructor(o: TelegramStickerSourceOptions) {
    this.o = o;
    this.log = o.logger ?? silentLogger;
    this.now = o.now ?? Date.now;
    this.normalize = o.normalize ?? normalizeStaticSticker;
    this.convertVideo = o.convertVideo ?? ((d) => convertVideoSticker(d, o.animatedMaxBytes ? { maxBytes: o.animatedMaxBytes } : {}));
    this.video = o.video ?? false;
  }

  private async pack(name: string): Promise<PackEntry | undefined> {
    const cached = this.packCache.get(name);
    if (cached && this.now() - cached.at < PACK_TTL_MS) return cached;
    try {
      const set = await this.o.client.getStickerSet(name);
      const all = set.stickers ?? [];
      // .tgs (Lottie) não tem conversão; vídeo só entra se estiver ligado.
      const stickers = all
        .filter((s) => !s.is_animated && s.file_id && s.file_unique_id)
        .map((s) => ({ uid: s.file_unique_id, fileId: s.file_id, video: !!s.is_video }));
      const entry = { at: this.now(), stickers };
      this.packCache.set(name, entry);
      const videos = stickers.filter((s) => s.video).length;
      this.log.info("telegram: pacote carregado", { pack: name, estaticas: stickers.length - videos, videos, ignoradas: all.length - stickers.length });
      return entry;
    } catch (e) {
      this.log.warn("telegram: pacote indisponível", { pack: name, ...errorFields(e) });
      return cached; // usa a lista antiga se houver
    }
  }

  async candidates(repeatDays: number): Promise<Candidate[]> {
    await this.o.posted.load();
    const seen = new Set<string>();
    const out: Candidate[] = [];
    for (const name of this.o.packs) {
      const entry = await this.pack(name);
      for (const s of entry?.stickers ?? []) {
        if (s.video && !this.video) continue;
        if (seen.has(s.uid)) continue; // a mesma figurinha em dois pacotes
        seen.add(s.uid);
        if ((this.fails.get(s.uid) ?? 0) >= MAX_FAILS || !this.o.posted.canPost(s.uid, repeatDays)) continue;
        out.push({
          key: `telegram:${s.uid}`,
          sound: false,
          source: this.name,
          heavy: s.video,
          load: async () => {
            const file = await this.o.client.downloadFile(s.fileId);
            if (!s.video) return { type: "webp", data: await this.normalize(file), animated: false };
            const conv = await this.convertVideo(file);
            return { type: "webp", data: conv.data, animated: conv.animated };
          },
          markPosted: () => {
            this.fails.delete(s.uid);
            this.o.posted.markPosted(s.uid);
          },
          markFailed: () => {
            this.fails.set(s.uid, (this.fails.get(s.uid) ?? 0) + 1);
          },
        });
      }
    }
    return out;
  }
}
