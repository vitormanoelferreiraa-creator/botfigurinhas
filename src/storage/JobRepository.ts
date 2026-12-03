import { mkdir, readFile, writeFile, rename, readdir, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import type { JobStatus, ProcessingJob } from "../domain/types.ts";

export interface JobRepository {
  create(source: ProcessingJob["source"]): Promise<ProcessingJob>;
  get(id: string): Promise<ProcessingJob | undefined>;
  save(job: ProcessingJob): Promise<void>;
  /** Encontra o job que enviou a mensagem `wamid` (para webhooks de status). */
  findByOutboundMessageId(messageId: string): Promise<ProcessingJob | undefined>;
  /**
   * Job criado para a mensagem recebida `messageId` (source.inboundMessageId),
   * em qualquer estado. Usado para não reprocessar um pedido após reinício.
   */
  findByInboundMessageId(messageId: string): Promise<ProcessingJob | undefined>;
  workDir(id: string): string;
}

export function transition(job: ProcessingJob, status: JobStatus, note?: string): ProcessingJob {
  const at = new Date().toISOString();
  job.status = status;
  job.updatedAt = at;
  job.history.push(note ? { at, status, note } : { at, status });
  return job;
}

function newJob(source: ProcessingJob["source"]): ProcessingJob {
  const at = new Date().toISOString();
  return { id: randomUUID(), createdAt: at, updatedAt: at, status: "received", source, history: [{ at, status: "received" }] };
}

/**
 * Persiste cada job em `<dataDir>/jobs/<id>/job.json`, junto dos arquivos
 * de mídia (sticker.webp, audio.ogg). Escrita atômica via rename.
 */
export class FileJobRepository implements JobRepository {
  private readonly root: string;
  private readonly outboundIndex = new Map<string, string>();
  /** inboundMessageId → id do job. Carregado do disco na 1ª consulta (sobrevive a reinícios). */
  private inboundIndex?: Promise<Map<string, string>>;

  constructor(dataDir: string) {
    this.root = join(dataDir, "jobs");
  }

  workDir(id: string): string {
    if (!/^[0-9a-f-]{36}$/.test(id)) throw new Error(`id de job inválido: ${id}`);
    return join(this.root, id);
  }

  async create(source: ProcessingJob["source"]): Promise<ProcessingJob> {
    const job = newJob(source);
    await this.save(job);
    return job;
  }

  async get(id: string): Promise<ProcessingJob | undefined> {
    try {
      return JSON.parse(await readFile(join(this.workDir(id), "job.json"), "utf8")) as ProcessingJob;
    } catch {
      return undefined;
    }
  }

  async save(job: ProcessingJob): Promise<void> {
    const dir = this.workDir(job.id);
    await mkdir(dir, { recursive: true });
    const tmp = join(dir, `job.json.${process.pid}.tmp`);
    await writeFile(tmp, JSON.stringify(job, null, 2));
    await rename(tmp, join(dir, "job.json"));
    for (const m of job.delivery?.messages ?? []) this.outboundIndex.set(m.messageId, job.id);
    if (job.source.inboundMessageId) (await this.loadInboundIndex()).set(job.source.inboundMessageId, job.id);
  }

  async findByOutboundMessageId(messageId: string): Promise<ProcessingJob | undefined> {
    const id = this.outboundIndex.get(messageId);
    return id ? this.get(id) : undefined;
  }

  async findByInboundMessageId(messageId: string): Promise<ProcessingJob | undefined> {
    const id = (await this.loadInboundIndex()).get(messageId);
    return id ? this.get(id) : undefined;
  }

  /** Lê uma única vez os job.json existentes para montar o índice de mensagens recebidas. */
  private loadInboundIndex(): Promise<Map<string, string>> {
    this.inboundIndex ??= (async () => {
      const index = new Map<string, string>();
      let entries: string[] = [];
      try {
        entries = await readdir(this.root);
      } catch {
        return index;
      }
      for (const id of entries) {
        const job = await this.get(id).catch(() => undefined);
        if (job?.source.inboundMessageId) index.set(job.source.inboundMessageId, job.id);
      }
      return index;
    })();
    return this.inboundIndex;
  }

  /** Remove jobs mais antigos que `maxAgeHours`. Retorna quantos foram apagados. */
  async purgeOlderThan(maxAgeHours: number): Promise<number> {
    let removed = 0;
    let entries: string[];
    try {
      entries = await readdir(this.root);
    } catch {
      return 0;
    }
    const cutoff = Date.now() - maxAgeHours * 3600_000;
    for (const id of entries) {
      try {
        const s = await stat(join(this.root, id));
        if (s.mtimeMs < cutoff) {
          await rm(join(this.root, id), { recursive: true, force: true });
          removed++;
        }
      } catch {
        /* ignora entradas que sumiram no meio do caminho */
      }
    }
    const remaining = new Set(await readdir(this.root).catch(() => [] as string[]));
    for (const [mid, jid] of this.outboundIndex) if (!remaining.has(jid)) this.outboundIndex.delete(mid);
    if (this.inboundIndex) {
      const inbound = await this.inboundIndex;
      for (const [mid, jid] of inbound) if (!remaining.has(jid)) inbound.delete(mid);
    }
    return removed;
  }
}

/** Implementação em memória para testes. */
export class InMemoryJobRepository implements JobRepository {
  readonly jobs = new Map<string, ProcessingJob>();
  private readonly baseDir: string;

  constructor(baseDir: string) {
    this.baseDir = baseDir;
  }

  workDir(id: string): string {
    return join(this.baseDir, id);
  }

  async create(source: ProcessingJob["source"]): Promise<ProcessingJob> {
    const job = newJob(source);
    this.jobs.set(job.id, structuredClone(job));
    return job;
  }

  async get(id: string): Promise<ProcessingJob | undefined> {
    const j = this.jobs.get(id);
    return j && structuredClone(j);
  }

  async save(job: ProcessingJob): Promise<void> {
    this.jobs.set(job.id, structuredClone(job));
  }

  async findByOutboundMessageId(messageId: string): Promise<ProcessingJob | undefined> {
    for (const j of this.jobs.values()) if (j.delivery?.messages.some((m) => m.messageId === messageId)) return structuredClone(j);
    return undefined;
  }

  async findByInboundMessageId(messageId: string): Promise<ProcessingJob | undefined> {
    for (const j of this.jobs.values()) if (j.source.inboundMessageId === messageId) return structuredClone(j);
    return undefined;
  }
}
