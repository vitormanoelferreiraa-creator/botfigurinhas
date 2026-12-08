/**
 * Sessão do WhatsApp em disco, à prova de quedas do processo.
 *
 * Substitui o `useMultiFileAuthState` do Baileys (que o próprio Baileys não
 * recomenda para produção) mantendo EXATAMENTE o mesmo formato e os mesmos
 * nomes de arquivo — a sessão existente continua valendo, sem novo pareamento.
 *
 * O que muda, e por quê (cada item é uma forma conhecida de a sessão ficar
 * "conectada mas surda" até apagar a pasta e parear de novo):
 *
 *  1. Gravação atômica: escreve num temporário e renomeia por cima. Um
 *     processo morto no meio (restart/deploy/erro) deixa o arquivo antigo
 *     inteiro, nunca vazio ou cortado. O `creds.json` ainda recebe fsync.
 *  2. Arquivo ilegível não é mais escondido: é isolado em `.corrupt/`
 *     (renomeado, nunca apagado), contado e avisado no log — só a categoria,
 *     nunca nome/conteúdo (nomes contêm telefones; conteúdo são chaves).
 *  3. `creds.json` ilegível é restaurado da cópia `creds-backup.json` em vez
 *     de virar credencial nova (que exige pareamento).
 *  4. Contador de pre-keys reconciliado com o disco: se o `creds.json` ficou
 *     para trás das pre-keys gravadas (queda entre as duas gravações), o
 *     Baileys geraria chaves novas com IDs JÁ publicados no servidor e
 *     gravaria por cima das antigas — quem iniciasse conversa com o bot
 *     usaria a chave antiga e nada seria descriptografado.
 *  5. `flush()`: o encerramento espera as gravações pendentes (com prazo).
 *  6. Gravações do `creds.json` em rajada viram uma só (sempre o estado mais novo).
 *
 * Leituras e gravações do mesmo arquivo continuam em fila (como no original),
 * então uma leitura nunca devolve um valor anterior a uma gravação já pedida.
 */
import { createHash } from "node:crypto";
import { mkdir, open, readdir, readFile, rename, rm, unlink } from "node:fs/promises";
import { join } from "node:path";
import { BufferJSON, initAuthCreds, proto, type AuthenticationCreds, type AuthenticationState, type SignalDataSet, type SignalDataTypeMap } from "baileys";
import { authFileCategory } from "../util/startupAudit.ts";
import { errorFields, silentLogger, type Logger } from "../util/logger.ts";

export const CREDS_FILE = "creds.json";
export const CREDS_BACKUP_FILE = "creds-backup.json";
export const CORRUPT_DIR = ".corrupt";
/** Limite de arquivos isolados guardados (evita crescer sem fim se algo der muito errado). */
const MAX_CORRUPT_KEPT = 500;
/** Intervalo mínimo entre cópias do creds.json. */
const DEFAULT_BACKUP_EVERY_MS = 10 * 60_000;
/** Temporários desta implementação: `<arquivo>.<pid>.<seq>.tmp`. */
const TMP_RE = /\.\d+\.\d+\.tmp$/;

export interface AuthStoreStats {
  /** Arquivos ilegíveis encontrados e isolados desde o início do processo. */
  corrupt: number;
  /** Gravações que falharam (disco cheio, permissão...). */
  writeErrors: number;
  /** creds.json restaurado da cópia nesta inicialização. */
  credsRestoredFromBackup: boolean;
  /** Ajuste do contador de pre-keys nesta inicialização (antes → depois). */
  preKeyIdRepaired?: { from: number; to: number };
  /** Temporários de uma queda anterior removidos nesta inicialização. */
  staleTmpRemoved: number;
}

export interface AuthStoreOptions {
  logger?: Logger;
  /** Intervalo mínimo entre cópias do creds.json (padrão 10 min). */
  backupEveryMs?: number;
  now?: () => number;
  /** Chamado a cada arquivo ilegível isolado (só a categoria). */
  onCorrupt?(category: string): void;
}

export interface AuthStore {
  state: AuthenticationState;
  /** Grava o creds.json (rajadas viram uma gravação só, com o estado mais novo). */
  saveCreds(): Promise<void>;
  /**
   * Espera as gravações pendentes terminarem e o disco ficar quieto por
   * `quietMs` (o Baileys grava em lotes logo após fechar o socket). Nunca
   * passa de `timeoutMs`. Devolve true se terminou tudo dentro do prazo.
   */
  flush(timeoutMs?: number, quietMs?: number): Promise<boolean>;
  readonly stats: AuthStoreStats;
}

/**
 * Sessão já pareada? `registered` só vira true no pareamento por CÓDIGO; no
 * pareamento por QR fica false, e o que indica a conta é `me`.
 */
export const isPaired = (c: Pick<AuthenticationCreds, "me" | "registered">): boolean => !!c.me?.id || !!c.registered;

/** Mesmo nome de arquivo do useMultiFileAuthState (compatibilidade com a sessão salva). */
export const fixFileName = (file: string): string => file.replace(/\//g, "__").replace(/:/g, "-");

/** Fila por chave: operações no mesmo arquivo rodam uma de cada vez, na ordem pedida. */
export class KeyedQueue {
  private readonly tails = new Map<string, Promise<unknown>>();
  run<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.tails.get(key) ?? Promise.resolve();
    const next = prev.then(() => fn());
    const tail = next.catch(() => {});
    this.tails.set(key, tail);
    void tail.then(() => {
      if (this.tails.get(key) === tail) this.tails.delete(key);
    });
    return next;
  }
}

const isErrno = (e: unknown, code: string) => (e as { code?: unknown } | null)?.code === code;
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

let tmpSeq = 0;

/** Escreve num temporário e renomeia por cima: o arquivo final nunca fica pela metade. */
export async function atomicWriteFile(path: string, text: string, fsync = false): Promise<void> {
  const tmp = `${path}.${process.pid}.${++tmpSeq}.tmp`;
  try {
    const fh = await open(tmp, "w");
    try {
      await fh.writeFile(text, "utf8");
      if (fsync) await fh.sync();
    } finally {
      await fh.close();
    }
    // No Windows, antivírus/indexador às vezes seguram o destino por instantes (EPERM/EBUSY).
    for (let attempt = 0; ; attempt++) {
      try {
        await rename(tmp, path);
        return;
      } catch (e) {
        if (attempt >= 4 || !(isErrno(e, "EPERM") || isErrno(e, "EBUSY") || isErrno(e, "EACCES"))) throw e;
        await sleep(20 * (attempt + 1));
      }
    }
  } catch (e) {
    await unlink(tmp).catch(() => {});
    throw e;
  }
}

/** Maior id de pre-key presente na pasta (0 se nenhuma). */
export function maxPreKeyId(fileNames: readonly string[]): number {
  let max = 0;
  for (const n of fileNames) {
    const m = /^pre-key-(\d+)\.json$/.exec(n);
    if (m) max = Math.max(max, Number(m[1]));
  }
  return max;
}

/**
 * Garante que o Baileys nunca gere uma pre-key com um id que já existe em
 * disco (ver item 4 do cabeçalho). Só AVANÇA os contadores; nunca recua.
 */
export function reconcilePreKeyCounters(creds: Pick<AuthenticationCreds, "nextPreKeyId" | "firstUnuploadedPreKeyId">, maxOnDisk: number): { from: number; to: number } | undefined {
  if (maxOnDisk <= 0 || creds.nextPreKeyId > maxOnDisk) return undefined;
  const from = creds.nextPreKeyId;
  const to = maxOnDisk + 1;
  creds.nextPreKeyId = to;
  // As que estão em disco já foram (ou serão consideradas) publicadas: o próximo lote começa depois delas.
  creds.firstUnuploadedPreKeyId = Math.max(creds.firstUnuploadedPreKeyId, to);
  return { from, to };
}

export const RESET_STATE_FILE = ".session-reset.json";

export interface ResetResult {
  /** A pasta foi posta de lado nesta inicialização. */
  reset: boolean;
  /** Nome (só o nome, sem caminho) da pasta posta de lado. */
  quarantinedAs?: string;
  /** O valor pedido já tinha sido aplicado antes (nada feito). */
  alreadyApplied?: boolean;
}

/**
 * Reset MANUAL e reversível da sessão (BAILEYS_RESET_SESSION).
 *
 * Pôr um valor NOVO qualquer na variável (ex.: a data de hoje) faz, UMA vez,
 * a pasta da sessão ser renomeada para `<pasta>.quarantine-<data>` — nada é
 * apagado — e o bot sobe pedindo novo pareamento. O valor aplicado fica
 * registrado (só o hash) em `<dataDir>/.session-reset.json`, então reinícios
 * seguintes com a mesma variável não repetem o reset. Para voltar à sessão
 * antiga, basta renomear a pasta de volta.
 */
export async function resetSessionIfRequested(
  authDir: string,
  dataDir: string,
  token: string | undefined,
  log: Logger = silentLogger,
  now: () => number = Date.now,
): Promise<ResetResult> {
  const value = token?.trim();
  if (!value) return { reset: false };
  const hash = createHash("sha256").update(value).digest("hex");
  const statePath = join(dataDir, RESET_STATE_FILE);
  let applied: unknown;
  try {
    applied = (JSON.parse(await readFile(statePath, "utf8")) as { tokenHash?: unknown }).tokenHash;
  } catch {
    applied = undefined;
  }
  if (applied === hash) return { reset: false, alreadyApplied: true };

  let quarantinedAs: string | undefined;
  const stamp = new Date(now()).toISOString().replace(/[:.]/g, "-");
  const target = `${authDir}.quarantine-${stamp}`;
  try {
    await rename(authDir, target);
    quarantinedAs = target.split(/[\\/]/).pop();
  } catch (e) {
    if (!isErrno(e, "ENOENT")) throw e; // sem pasta: nada a pôr de lado, mas registra o pedido
  }
  await mkdir(dataDir, { recursive: true });
  await atomicWriteFile(statePath, JSON.stringify({ tokenHash: hash, appliedAt: now() }), true);
  log.warn("sessão: reset manual aplicado (BAILEYS_RESET_SESSION); a pasta antiga foi renomeada, não apagada. Pareie de novo.", {
    quarantinedAs: quarantinedAs ?? "(não havia sessão)",
  });
  return { reset: true, ...(quarantinedAs ? { quarantinedAs } : {}) };
}

type ReadResult ={ ok: true; value: unknown } | { ok: false; reason: "missing" | "corrupt" | "error" };

export async function useAtomicAuthState(folder: string, opts: AuthStoreOptions = {}): Promise<AuthStore> {
  const log = opts.logger ?? silentLogger;
  const now = opts.now ?? Date.now;
  const backupEveryMs = opts.backupEveryMs ?? DEFAULT_BACKUP_EVERY_MS;
  const queue = new KeyedQueue();
  const stats: AuthStoreStats = { corrupt: 0, writeErrors: 0, credsRestoredFromBackup: false, staleTmpRemoved: 0 };
  const inflight = new Set<Promise<unknown>>();
  let lastActivityAt = 0;
  let corruptKept: number | undefined;

  await mkdir(folder, { recursive: true });

  const track = <T>(p: Promise<T>): Promise<T> => {
    inflight.add(p);
    lastActivityAt = Date.now();
    void p.then(
      () => {
        inflight.delete(p);
        lastActivityAt = Date.now();
      },
      () => {
        inflight.delete(p);
        lastActivityAt = Date.now();
      },
    );
    return p;
  };

  /** Move um arquivo ilegível para `.corrupt/` (nunca apaga). */
  const quarantine = async (name: string): Promise<void> => {
    const category = authFileCategory(name);
    stats.corrupt++;
    opts.onCorrupt?.(category);
    const dir = join(folder, CORRUPT_DIR);
    try {
      if (corruptKept === undefined) corruptKept = (await readdir(dir).catch(() => [])).length;
      if (corruptKept >= MAX_CORRUPT_KEPT) {
        // Já há muitos isolados: tira do caminho mesmo assim (renomeado no lugar), para não ser relido.
        await rename(join(folder, name), join(folder, `${name}.corrupt`));
      } else {
        await mkdir(dir, { recursive: true });
        await rename(join(folder, name), join(dir, `${name}.${now()}`));
        corruptKept++;
      }
      log.warn("sessão: arquivo ilegível isolado (gravação interrompida?)", { category, corruptTotal: stats.corrupt });
    } catch (e) {
      log.warn("sessão: arquivo ilegível encontrado; não foi possível isolá-lo", { category, ...errorFields(e) });
    }
  };

  /** Lê e decodifica um arquivo, sem fila (quem chama decide). */
  const readRaw = async (name: string): Promise<ReadResult> => {
    let text: string;
    try {
      text = await readFile(join(folder, name), "utf8");
    } catch (e) {
      if (isErrno(e, "ENOENT")) return { ok: false, reason: "missing" };
      log.warn("sessão: falha ao ler arquivo", { category: authFileCategory(name), ...errorFields(e) });
      return { ok: false, reason: "error" };
    }
    try {
      if (!text.trim()) throw new Error("vazio");
      return { ok: true, value: JSON.parse(text, BufferJSON.reviver) };
    } catch {
      return { ok: false, reason: "corrupt" };
    }
  };

  const readData = (name: string): Promise<unknown> =>
    queue.run(name, async () => {
      const r = await readRaw(name);
      if (r.ok) return r.value;
      if (r.reason === "corrupt") await quarantine(name);
      return null;
    });

  const writeData = (name: string, value: unknown, fsync = false): Promise<void> =>
    track(
      queue.run(name, async () => {
        try {
          await atomicWriteFile(join(folder, name), JSON.stringify(value, BufferJSON.replacer), fsync);
        } catch (e) {
          stats.writeErrors++;
          log.error("sessão: falha ao gravar arquivo", { category: authFileCategory(name), ...errorFields(e) });
          throw e;
        }
      }),
    );

  const removeData = (name: string): Promise<void> =>
    track(
      queue.run(name, async () => {
        await unlink(join(folder, name)).catch((e) => {
          if (!isErrno(e, "ENOENT")) log.warn("sessão: falha ao remover arquivo", { category: authFileCategory(name), ...errorFields(e) });
        });
      }),
    );

  // ---- inicialização ----
  let names = await readdir(folder).catch(() => [] as string[]);
  // Temporários de uma queda anterior: incompletos por definição (o original segue intacto).
  for (const n of names.filter((x) => TMP_RE.test(x))) {
    await rm(join(folder, n), { force: true }).catch(() => {});
    stats.staleTmpRemoved++;
  }
  if (stats.staleTmpRemoved) {
    log.warn("sessão: gravações interrompidas da execução anterior descartadas (arquivos originais intactos)", { count: stats.staleTmpRemoved });
    names = names.filter((x) => !TMP_RE.test(x));
  }

  let creds: AuthenticationCreds;
  const main = await readRaw(CREDS_FILE);
  if (main.ok && main.value && typeof main.value === "object") {
    creds = main.value as AuthenticationCreds;
  } else {
    if (!main.ok && main.reason === "corrupt") await quarantine(CREDS_FILE);
    const backup = await readRaw(CREDS_BACKUP_FILE);
    if (backup.ok && backup.value && typeof backup.value === "object") {
      creds = backup.value as AuthenticationCreds;
      stats.credsRestoredFromBackup = true;
      log.warn("sessão: creds.json ausente ou ilegível; restaurado da cópia de segurança (sem novo pareamento)", { reason: main.ok ? "invalid" : main.reason });
    } else {
      if (!backup.ok && backup.reason === "corrupt") await quarantine(CREDS_BACKUP_FILE);
      creds = initAuthCreds();
      if (!main.ok && main.reason !== "missing") {
        log.error("sessão: creds.json ilegível e sem cópia válida; será preciso parear de novo", { reason: main.reason });
      }
    }
  }

  const repaired = reconcilePreKeyCounters(creds, maxPreKeyId(names));
  if (repaired) {
    stats.preKeyIdRepaired = repaired;
    log.warn("sessão: contador de pre-keys estava atrás das chaves em disco; ajustado para não sobrescrever chaves publicadas", repaired);
  }

  // ---- creds.json: gravação coalescida + cópia periódica ----
  let credsDirty = false;
  let credsWriting: Promise<void> | undefined;
  let lastBackupAt = 0;

  const writeCredsNow = async (): Promise<void> => {
    while (credsDirty) {
      credsDirty = false;
      await writeData(CREDS_FILE, creds, true);
      // Só copia um creds que acabou de ser gravado inteiro e que já é de uma sessão pareada.
      if (isPaired(creds) && now() - lastBackupAt >= backupEveryMs) {
        lastBackupAt = now();
        await writeData(CREDS_BACKUP_FILE, creds).catch(() => {});
      }
    }
  };

  const saveCreds = (): Promise<void> => {
    credsDirty = true;
    if (!credsWriting) {
      credsWriting = track(
        writeCredsNow().finally(() => {
          credsWriting = undefined;
        }),
      );
    }
    return credsWriting;
  };

  // Restaurado da cópia ou contador ajustado: grava já, para o disco refletir o estado em uso.
  if (stats.credsRestoredFromBackup || repaired) await saveCreds().catch(() => {});
  // Cópia inicial de uma sessão boa (a anterior pode ter ficado velha).
  if (!stats.credsRestoredFromBackup && main.ok && isPaired(creds)) {
    lastBackupAt = now();
    await writeData(CREDS_BACKUP_FILE, creds).catch(() => {});
  }

  const state: AuthenticationState = {
    creds,
    keys: {
      get: async <T extends keyof SignalDataTypeMap>(type: T, ids: string[]) => {
        const data: { [id: string]: SignalDataTypeMap[T] } = {};
        await Promise.all(
          ids.map(async (id) => {
            let value = (await readData(fixFileName(`${type}-${id}.json`))) as unknown;
            if (type === "app-state-sync-key" && value) {
              value = proto.Message.AppStateSyncKeyData.fromObject(value as Record<string, unknown>);
            }
            data[id] = value as SignalDataTypeMap[T];
          }),
        );
        return data;
      },
      set: async (data: SignalDataSet) => {
        const tasks: Promise<void>[] = [];
        for (const category in data) {
          const items = data[category as keyof SignalDataTypeMap] ?? {};
          for (const id in items) {
            const value = items[id];
            const file = fixFileName(`${category}-${id}.json`);
            tasks.push(value ? writeData(file, value) : removeData(file));
          }
        }
        await Promise.all(tasks);
      },
    },
  };

  return {
    state,
    saveCreds,
    stats,
    async flush(timeoutMs = 5000, quietMs = 300) {
      // Relógio real (o `now` injetável é só para carimbos): o prazo precisa andar de verdade.
      const deadline = Date.now() + timeoutMs;
      for (;;) {
        if (inflight.size === 0 && Date.now() - lastActivityAt >= quietMs) return true;
        const left = deadline - Date.now();
        if (left <= 0) return false;
        if (inflight.size > 0) {
          await Promise.race([Promise.allSettled([...inflight]), sleep(Math.min(left, 100))]);
        } else {
          await sleep(Math.max(1, Math.min(left, quietMs - (Date.now() - lastActivityAt), 100)));
        }
      }
    },
  };
}
