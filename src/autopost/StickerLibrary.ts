import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { errorFields, silentLogger, type Logger } from "../util/logger.ts";
import { planCycle } from "./planCycle.ts";
import type { LibraryItem, StickerRef, StickerSink } from "./types.ts";

const DAY_MS = 24 * 3600_000;
/** Falhas seguidas de envio antes de descartar a referência. */
const MAX_FAILS = 2;

export interface StickerLibraryOptions {
  /** Arquivo JSON das referências; ausente = só em memória (testes). */
  path?: string;
  maxItems: number;
  maxAgeDays: number;
  logger?: Logger;
  now?: () => number;
  /** Atraso da gravação em disco (agrupa várias capturas numa escrita). */
  saveDelayMs?: number;
}

export interface PickOptions {
  count: number;
  soundShare: number;
  repeatDays: number;
  rng?: () => number;
}

interface StoredItem extends Omit<LibraryItem, "raw"> {
  raw: string;
}

/**
 * Acervo de REFERÊNCIAS de figurinhas (não guarda imagens nem áudios: ~1 KB
 * por item). Em memória com limite de itens; gravado num JSON com escrita
 * atômica, para sobreviver a reinícios e deploys.
 */
export class StickerLibrary implements StickerSink {
  private readonly items = new Map<string, LibraryItem>();
  private readonly path: string | undefined;
  private readonly maxItems: number;
  private readonly maxAgeMs: number;
  private readonly log: Logger;
  private readonly now: () => number;
  private readonly saveDelayMs: number;
  private loading: Promise<void> | undefined;
  private saveTimer: NodeJS.Timeout | undefined;
  private saving: Promise<void> = Promise.resolve();

  constructor(o: StickerLibraryOptions) {
    this.path = o.path;
    this.maxItems = o.maxItems;
    this.maxAgeMs = o.maxAgeDays * DAY_MS;
    this.log = o.logger ?? silentLogger;
    this.now = o.now ?? Date.now;
    this.saveDelayMs = o.saveDelayMs ?? 5_000;
  }

  /** Carrega o arquivo uma vez (as outras operações esperam por isto). */
  load(): Promise<void> {
    this.loading ??= this.readFromDisk();
    return this.loading;
  }

  private async readFromDisk(): Promise<void> {
    if (!this.path) return;
    let text: string;
    try {
      text = await readFile(this.path, "utf8");
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") this.log.warn("acervo automático ilegível; começando vazio", errorFields(e));
      return;
    }
    try {
      const data = JSON.parse(text) as { items?: StoredItem[] };
      for (const s of data.items ?? []) {
        if (!s?.id || typeof s.raw !== "string") continue;
        // Capturas feitas antes da carga (raras) ganham das antigas do disco.
        if (!this.items.has(s.id)) this.items.set(s.id, { ...s, raw: Buffer.from(s.raw, "base64"), fails: s.fails ?? 0 });
      }
    } catch (e) {
      this.log.warn("acervo automático corrompido; começando vazio", errorFields(e));
    }
    this.prune();
  }

  get size(): number {
    return this.items.size;
  }

  counts(): { total: number; sound: number; mute: number } {
    let sound = 0;
    for (const it of this.items.values()) if (it.sound) sound++;
    return { total: this.items.size, sound, mute: this.items.size - sound };
  }

  /** Guarda (ou renova) a referência. Recapturar atualiza o link e a data. */
  add(ref: StickerRef, chat: string): void {
    const old = this.items.get(ref.id);
    this.items.delete(ref.id); // reinsere no fim: ordem = mais recente por último
    this.items.set(ref.id, {
      ...ref,
      chat,
      addedAt: this.now(),
      fails: 0,
      ...(old?.postedAt !== undefined ? { postedAt: old.postedAt } : {}),
    });
    while (this.items.size > this.maxItems) this.items.delete(this.items.keys().next().value!);
    this.scheduleSave();
  }

  has(id: string): boolean {
    return this.items.has(id);
  }

  /** Remove referências velhas demais (mídia provavelmente apagada do servidor). */
  prune(): number {
    const now = this.now();
    let removed = 0;
    for (const [id, it] of this.items) {
      if (now - it.addedAt > this.maxAgeMs) {
        this.items.delete(id);
        removed++;
      }
    }
    if (removed) this.scheduleSave();
    return removed;
  }

  /**
   * Sorteia até `count` figurinhas que podem sair agora (não enviadas nos
   * últimos `repeatDays`), com a proporção pedida de figurinhas com som.
   * Faltando um tipo, completa com o outro.
   */
  pick(o: PickOptions): LibraryItem[] {
    return planCycle(this.eligible(o.repeatDays), o.count, o.soundShare, o.rng ?? Math.random);
  }

  /** Itens que podem sair agora: dentro da idade máxima e fora da janela de repetição. */
  eligible(repeatDays: number): LibraryItem[] {
    const now = this.now();
    const repeatMs = repeatDays * DAY_MS;
    return [...this.items.values()].filter((it) => now - it.addedAt <= this.maxAgeMs && (it.postedAt === undefined || now - it.postedAt >= repeatMs));
  }

  markPosted(id: string): void {
    const it = this.items.get(id);
    if (!it) return;
    it.postedAt = this.now();
    it.fails = 0;
    this.scheduleSave();
  }

  /** Conta uma falha de envio; depois de MAX_FAILS seguidas, descarta. */
  markFailed(id: string): void {
    const it = this.items.get(id);
    if (!it) return;
    if (++it.fails >= MAX_FAILS) this.items.delete(id);
    this.scheduleSave();
  }

  private scheduleSave(): void {
    if (!this.path || this.saveTimer) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = undefined;
      void this.flush();
    }, this.saveDelayMs);
    this.saveTimer.unref?.();
  }

  /** Grava agora (escrita atômica: arquivo temporário + rename). */
  flush(): Promise<void> {
    if (this.saveTimer) {
      clearTimeout(this.saveTimer);
      this.saveTimer = undefined;
    }
    const path = this.path;
    if (!path) return Promise.resolve();
    this.saving = this.saving.then(async () => {
      try {
        await this.load();
        const items: StoredItem[] = [...this.items.values()].map((it) => ({ ...it, raw: it.raw.toString("base64") }));
        await mkdir(dirname(path), { recursive: true });
        const tmp = `${path}.tmp`;
        await writeFile(tmp, JSON.stringify({ version: 1, items }));
        await rename(tmp, path);
      } catch (e) {
        this.log.warn("falha ao gravar o acervo automático", errorFields(e));
      }
    });
    return this.saving;
  }
}
