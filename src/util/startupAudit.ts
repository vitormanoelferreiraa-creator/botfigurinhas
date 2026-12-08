/**
 * Auditoria de inicialização (FASE 1: só leitura, exceto o marcador de
 * persistência). Responde, com evidência nos logs:
 *  - a pasta de dados sobreviveu ao último reinício/deploy?
 *  - a sessão do WhatsApp em disco está íntegra (JSONs legíveis)?
 *  - há jobs interrompidos e eles ainda têm o vídeo original?
 *
 * Privacidade: nomes de arquivo da sessão contêm números de telefone e JIDs,
 * e o conteúdo são credenciais. Só saem contagens por CATEGORIA (prefixo em
 * minúsculas, ex.: "session", "pre-key"), tamanhos e idades. Nunca nomes,
 * valores ou trechos.
 */
import { randomUUID } from "node:crypto";
import { mkdir, readdir, readFile, rename, stat, statfs, writeFile } from "node:fs/promises";
import { join } from "node:path";

/** Categoria segura de um arquivo da sessão: só as palavras iniciais em minúsculas (nunca números/ids). */
export function authFileCategory(name: string): string {
  if (name === "creds.json") return "creds";
  if (!name.endsWith(".json")) return "non-json";
  const words: string[] = [];
  for (const part of name.slice(0, -5).split("-")) {
    if (!/^[a-z]{1,20}$/.test(part)) break;
    words.push(part);
  }
  return words.length ? words.join("-").slice(0, 40) : "other";
}

export interface AuthIntegrity {
  exists: boolean;
  files: number;
  bytes: number;
  /** Arquivos .json vazios ou que não são JSON válido (sintoma de gravação interrompida). */
  invalid: number;
  byCategory: Record<string, { files: number; invalid: number }>;
  creds: { present: boolean; valid: boolean; registered?: boolean; hasAccount?: boolean };
  newestWriteSecAgo?: number;
  /** Arquivos em `.corrupt/` (isolados por estarem ilegíveis em execuções anteriores). */
  quarantinedFiles?: number;
}

export async function auditAuthDir(dir: string, now = Date.now()): Promise<AuthIntegrity> {
  const out: AuthIntegrity = { exists: false, files: 0, bytes: 0, invalid: 0, byCategory: {}, creds: { present: false, valid: false } };
  let names: string[];
  try {
    names = await readdir(dir);
    out.exists = true;
  } catch {
    return out;
  }
  let newest = 0;
  for (const name of names) {
    const path = join(dir, name);
    const s = await stat(path).catch(() => undefined);
    if (!s?.isFile()) continue;
    out.files++;
    out.bytes += s.size;
    newest = Math.max(newest, s.mtimeMs);
    const cat = authFileCategory(name);
    const c = (out.byCategory[cat] ??= { files: 0, invalid: 0 });
    c.files++;
    if (cat === "non-json") continue;
    let parsed: unknown;
    try {
      const text = await readFile(path, "utf8");
      if (!text.trim()) throw new Error("vazio");
      // Qualquer JSON válido é legível: os `lid-mapping` do Baileys v7, por
      // exemplo, guardam só um texto. Antes, eles contavam como "ilegíveis".
      parsed = JSON.parse(text);
      if (cat === "creds" && (parsed === null || typeof parsed !== "object")) throw new Error("creds não é objeto");
    } catch {
      out.invalid++;
      c.invalid++;
      parsed = undefined;
    }
    if (cat === "creds") {
      out.creds.present = true;
      out.creds.valid = parsed !== undefined;
      if (parsed) {
        const p = parsed as { registered?: unknown; me?: unknown };
        out.creds.registered = p.registered === true;
        out.creds.hasAccount = !!p.me;
      }
    }
  }
  if (newest) out.newestWriteSecAgo = Math.round((now - newest) / 1000);
  // Arquivos ilegíveis já isolados pelo armazenamento da sessão (baileys/authStore.ts).
  const isolated = await readdir(join(dir, ".corrupt")).catch(() => undefined);
  if (isolated) out.quarantinedFiles = isolated.length;
  return out;
}

const NON_TERMINAL = new Set(["received", "downloading", "processing", "delivering"]);

export interface JobsAudit {
  exists: boolean;
  jobs: number;
  invalid: number;
  bytes: number;
  byStatus: Record<string, number>;
  /** Jobs parados no meio (o processo morreu): base da análise de recuperabilidade da Fase 5. */
  interrupted: { total: number; withSource: number; oldestSecAgo?: number };
}

export async function auditJobsDir(jobsDir: string, now = Date.now()): Promise<JobsAudit> {
  const out: JobsAudit = { exists: false, jobs: 0, invalid: 0, bytes: 0, byStatus: {}, interrupted: { total: 0, withSource: 0 } };
  let ids: string[];
  try {
    ids = await readdir(jobsDir);
    out.exists = true;
  } catch {
    return out;
  }
  let oldest: number | undefined;
  for (const id of ids) {
    const dir = join(jobsDir, id);
    const files = await readdir(dir).catch(() => undefined);
    if (!files) continue;
    out.jobs++;
    for (const f of files) out.bytes += (await stat(join(dir, f)).catch(() => undefined))?.size ?? 0;
    let job: { status?: unknown; updatedAt?: unknown };
    try {
      job = JSON.parse(await readFile(join(dir, "job.json"), "utf8"));
    } catch {
      out.invalid++;
      continue;
    }
    const status = typeof job.status === "string" && /^[a-z_]{1,20}$/.test(job.status) ? job.status : "unknown";
    out.byStatus[status] = (out.byStatus[status] ?? 0) + 1;
    if (NON_TERMINAL.has(status)) {
      out.interrupted.total++;
      if (files.includes("source.bin")) out.interrupted.withSource++;
      const at = typeof job.updatedAt === "string" ? Date.parse(job.updatedAt) : NaN;
      if (Number.isFinite(at)) oldest = Math.min(oldest ?? at, at);
    }
  }
  if (oldest !== undefined) out.interrupted.oldestSecAgo = Math.round((now - oldest) / 1000);
  return out;
}

export interface PersistenceMarker {
  /** O marcador já existia: a pasta de dados sobreviveu desde o boot anterior. */
  persisted: boolean;
  boots: number;
  firstSeenSecAgo?: number;
  previousBootSecAgo?: number;
  /** Valor aleatório criado no primeiro boot desta pasta (não identifica ninguém). */
  dataDirId: string;
}

/**
 * Marcador `<dataDir>/.persistence.json`: conta boots. Se após um deploy
 * `persisted` vier false e `boots` 1, a pasta foi recriada (dados perdidos).
 * Escrita atômica (temporário + rename).
 */
export async function touchPersistenceMarker(dataDir: string, now = Date.now()): Promise<PersistenceMarker> {
  const path = join(dataDir, ".persistence.json");
  let prev: { id?: unknown; firstSeenAt?: unknown; lastBootAt?: unknown; boots?: unknown } | undefined;
  try {
    prev = JSON.parse(await readFile(path, "utf8"));
  } catch {
    prev = undefined;
  }
  const valid = !!prev && typeof prev.id === "string" && typeof prev.firstSeenAt === "number";
  const next = {
    id: valid ? (prev!.id as string) : randomUUID(),
    firstSeenAt: valid ? (prev!.firstSeenAt as number) : now,
    lastBootAt: now,
    boots: (valid && typeof prev!.boots === "number" ? prev!.boots : 0) + 1,
  };
  await mkdir(dataDir, { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  await writeFile(tmp, JSON.stringify(next));
  await rename(tmp, path);
  return {
    persisted: valid,
    boots: next.boots,
    dataDirId: next.id.slice(0, 8),
    ...(valid ? { firstSeenSecAgo: Math.round((now - next.firstSeenAt) / 1000) } : {}),
    ...(valid && typeof prev!.lastBootAt === "number" ? { previousBootSecAgo: Math.round((now - (prev!.lastBootAt as number)) / 1000) } : {}),
  };
}

/** Espaço livre do volume (MB). undefined se o sistema não informar. */
export async function diskFreeMb(path: string): Promise<{ freeMb: number; totalMb: number } | undefined> {
  try {
    const s = await statfs(path);
    const mb = (blocks: number) => Math.round((blocks * s.bsize) / 1048576);
    return { freeMb: mb(s.bavail), totalMb: mb(s.blocks) };
  } catch {
    return undefined;
  }
}
