import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { errorFields, silentLogger, type Logger } from "../util/logger.ts";

const DAY_MS = 24 * 3600_000;

/**
 * Registro do que já foi enviado de uma fonte externa: só id → data do envio
 * (dezenas de bytes por item), para respeitar a regra de repetição entre
 * reinícios. Nenhuma figurinha é guardada.
 */
export class PostedLog {
  private readonly posted = new Map<string, number>();
  private readonly path: string | undefined;
  private readonly maxItems: number;
  private readonly keepDays: number;
  private readonly log: Logger;
  private readonly now: () => number;
  private loading: Promise<void> | undefined;
  private saving: Promise<void> = Promise.resolve();

  constructor(o: { path?: string; maxItems?: number; keepDays: number; logger?: Logger; now?: () => number }) {
    this.path = o.path;
    this.maxItems = o.maxItems ?? 20_000;
    this.keepDays = o.keepDays;
    this.log = o.logger ?? silentLogger;
    this.now = o.now ?? Date.now;
  }

  load(): Promise<void> {
    this.loading ??= (async () => {
      if (!this.path) return;
      try {
        const data = JSON.parse(await readFile(this.path, "utf8")) as { posted?: Record<string, number> };
        for (const [id, at] of Object.entries(data.posted ?? {})) if (typeof at === "number" && !this.posted.has(id)) this.posted.set(id, at);
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "ENOENT") this.log.warn("registro de envios ilegível; começando vazio", errorFields(e));
      }
    })();
    return this.loading;
  }

  /** Pode sair de novo? (nunca enviada ou enviada há pelo menos `repeatDays`) */
  canPost(id: string, repeatDays: number): boolean {
    const at = this.posted.get(id);
    return at === undefined || this.now() - at >= repeatDays * DAY_MS;
  }

  markPosted(id: string): void {
    this.posted.delete(id);
    this.posted.set(id, this.now());
    while (this.posted.size > this.maxItems) this.posted.delete(this.posted.keys().next().value!);
    void this.flush();
  }

  get size(): number {
    return this.posted.size;
  }

  /** Grava (atômico), descartando registros mais velhos que `keepDays`. */
  flush(): Promise<void> {
    const path = this.path;
    if (!path) return Promise.resolve();
    this.saving = this.saving.then(async () => {
      try {
        await this.load();
        const limit = this.now() - this.keepDays * DAY_MS;
        for (const [id, at] of this.posted) if (at < limit) this.posted.delete(id);
        await mkdir(dirname(path), { recursive: true });
        await writeFile(`${path}.tmp`, JSON.stringify({ version: 1, posted: Object.fromEntries(this.posted) }));
        await rename(`${path}.tmp`, path);
      } catch (e) {
        this.log.warn("falha ao gravar o registro de envios", errorFields(e));
      }
    });
    return this.saving;
  }
}
