/**
 * Diagnóstico do processo (inicialização, encerramento, memória e binários).
 *
 * Só observa e registra: não reinicia, não reconecta e não muda o código de
 * saída que o Node já usaria. Nunca registra valores de variáveis de ambiente,
 * credenciais nem conteúdo de mensagens — só presença (sim/não) e metadados.
 */
import { access, constants } from "node:fs/promises";
import { existsSync, writeSync } from "node:fs";
import { resolve } from "node:path";
import { spawn } from "node:child_process";
import type { Logger } from "./logger.ts";

const MB = 1024 * 1024;
const mb = (n: number) => Math.round((n / MB) * 10) / 10;

/** Erro completo para log: nome, código, mensagem, stack e causa (um nível). */
export function errorDetails(err: unknown): Record<string, unknown> {
  if (err instanceof Error) {
    const e = err as Error & { code?: unknown; cause?: unknown };
    return {
      errorName: e.name,
      error: e.message,
      ...(e.code !== undefined ? { code: String(e.code) } : {}),
      stack: e.stack,
      ...(e.cause !== undefined ? { cause: e.cause instanceof Error ? `${e.cause.name}: ${e.cause.message}` : String(e.cause) } : {}),
    };
  }
  return { error: String(err), errorName: typeof err };
}

/** Variáveis cuja PRESENÇA é registrada na inicialização (nunca o valor). */
export const STARTUP_ENV_KEYS = ["BAILEYS_GROUP_JIDS", "BAILEYS_RESET_SESSION", "BAILEYS_SELF_TEST", "BAILEYS_ALLOW_FROM_ME", "BAILEYS_COMMAND", "DATA_DIR", "FFMPEG_PATH", "FFPROBE_PATH"];

/** Ambiente de execução: versão do Node, plataforma, limite de memória e presença das variáveis. */
export function startupInfo(env: NodeJS.ProcessEnv = process.env, cwd = process.cwd()): Record<string, unknown> {
  const constrained = typeof process.constrainedMemory === "function" ? process.constrainedMemory() : undefined;
  return {
    node: process.version,
    platform: process.platform,
    arch: process.arch,
    pid: process.pid,
    // 0/undefined = sem limite conhecido (cgroup).
    memoryLimitMb: constrained ? mb(constrained) : undefined,
    rssMb: mb(process.memoryUsage().rss),
    npmScript: env.npm_lifecycle_event,
    dotEnvFile: existsSync(resolve(cwd, ".env")),
    env: Object.fromEntries(STARTUP_ENV_KEYS.map((k) => [k, env[k] !== undefined && env[k] !== ""])),
  };
}

/**
 * Escreve uma linha JSON de forma SÍNCRONA (fd 2). Usado nos caminhos de
 * encerramento, onde um write assíncrono pode se perder antes do exit.
 */
export function writeFatalLine(msg: string, fields: Record<string, unknown> = {}, base: Record<string, unknown> = {}): void {
  const line = JSON.stringify({ t: new Date().toISOString(), level: "error", msg, ...base, ...fields });
  try {
    writeSync(2, line + "\n");
  } catch {
    /* sem stderr: nada a fazer */
  }
}

/** Subconjunto de `process` usado pelos handlers (injetável nos testes). */
export interface ProcessLike {
  on(event: "uncaughtException", l: (err: Error, origin: string) => void): unknown;
  on(event: "unhandledRejection", l: (reason: unknown) => void): unknown;
  on(event: "exit", l: (code: number) => void): unknown;
  exit(code?: number): never | void;
  uptime(): number;
}

/**
 * Rejeição que veio de dentro do Baileys (ou do libsignal que ele usa), ou um
 * erro Boom (o tipo de erro do Baileys, ex.: "Connection Closed" ao enviar com
 * a conexão caindo). Erros desse tipo são do protocolo ou da rede, e o
 * Baileys se recupera sozinho reconectando. Derrubar o processo por causa
 * deles só piora (sessão gravada pela metade, jobs interrompidos).
 */
export function isBaileysRejection(reason: unknown): boolean {
  if (!reason || typeof reason !== "object") return false;
  if ((reason as { isBoom?: unknown }).isBoom === true) return true;
  const stack = (reason as { stack?: unknown }).stack;
  return typeof stack === "string" && /node_modules[\\/](?:baileys|@whiskeysockets[\\/]baileys|libsignal)[\\/]/.test(stack);
}

export interface FatalHandlerOptions {
  /** Quantas rejeições do Baileys tolerar dentro da janela antes de encerrar (padrão 20). */
  maxToleratedRejections?: number;
  /** Janela da contagem acima, em ms (padrão 10 min). */
  toleranceWindowMs?: number;
  now?: () => number;
}

/** Linha de aviso SÍNCRONA no stdout (o painel da Discloud pode não mostrar o stderr). */
function writeWarnLine(msg: string, fields: Record<string, unknown>, base: Record<string, unknown>): void {
  try {
    writeSync(1, JSON.stringify({ t: new Date().toISOString(), level: "warn", msg, ...base, ...fields }) + "\n");
  } catch {
    /* sem stdout: nada a fazer */
  }
}

/**
 * Registra exceções não tratadas e o código de saída. Exceções e rejeições
 * do nosso código continuam encerrando com código 1, como o Node faria.
 * Rejeições do Baileys viram aviso e o processo segue, até um limite por
 * janela de tempo. Acima do limite, o processo encerra como antes, para não
 * ficar rodando quebrado.
 */
export interface FatalHandlers {
  /**
   * Tarefa rápida para rodar ANTES de encerrar por erro (ex.: terminar de
   * gravar a sessão do WhatsApp). Tem prazo: passado `timeoutMs`, encerra
   * assim mesmo. Sem tarefa registrada, o encerramento é imediato, como antes.
   */
  setBeforeExit(fn: (() => Promise<unknown>) | undefined, timeoutMs?: number): void;
  /** Encerra com `code`, rodando a tarefa acima (uma vez só). */
  exit(code: number): void;
}

export function installFatalHandlers(
  base: Record<string, unknown>,
  proc: ProcessLike = process as unknown as ProcessLike,
  opts: FatalHandlerOptions = {},
): FatalHandlers {
  const max = opts.maxToleratedRejections ?? 20;
  const windowMs = opts.toleranceWindowMs ?? 10 * 60_000;
  const now = opts.now ?? Date.now;
  let tolerated: number[] = [];
  let beforeExit: { fn: () => Promise<unknown>; timeoutMs: number } | undefined;
  let exiting = false;
  const exit = (code: number) => {
    if (!beforeExit) {
      proc.exit(code);
      return;
    }
    if (exiting) return; // a tarefa já está rodando; o primeiro pedido decide o código
    exiting = true;
    const { fn, timeoutMs } = beforeExit;
    let timer: NodeJS.Timeout | undefined;
    const deadline = new Promise<void>((r) => {
      timer = setTimeout(r, timeoutMs);
    });
    void Promise.race([Promise.resolve().then(fn).catch(() => {}), deadline]).then(() => {
      clearTimeout(timer);
      proc.exit(code);
    });
  };
  proc.on("uncaughtException", (err, origin) => {
    writeFatalLine("processo encerrando: exceção não tratada", { origin, ...errorDetails(err) }, base);
    exit(1);
  });
  proc.on("unhandledRejection", (reason) => {
    if (isBaileysRejection(reason)) {
      const t = now();
      tolerated = tolerated.filter((x) => t - x < windowMs);
      tolerated.push(t);
      if (tolerated.length <= max) {
        writeWarnLine("promise rejeitada no Baileys; processo continua", { ...errorDetails(reason), recentCount: tolerated.length, limit: max }, base);
        return;
      }
      writeFatalLine("processo encerrando: rejeições do Baileys acima do limite", { ...errorDetails(reason), recentCount: tolerated.length, limit: max, windowMs }, base);
      exit(1);
      return;
    }
    writeFatalLine("processo encerrando: promise rejeitada sem tratamento", errorDetails(reason), base);
    exit(1);
  });
  proc.on("exit", (code) => {
    const mem = process.memoryUsage();
    const line = JSON.stringify({ t: new Date().toISOString(), level: code === 0 ? "info" : "error", msg: "processo encerrado", ...base, exitCode: code, uptimeSec: Math.round(proc.uptime()), rssMb: mb(mem.rss) });
    try {
      writeSync(code === 0 ? 1 : 2, line + "\n");
    } catch {
      /* ignora */
    }
  });
  return {
    setBeforeExit(fn, timeoutMs = 5000) {
      beforeExit = fn ? { fn, timeoutMs } : undefined;
    },
    exit,
  };
}

/** Amostra de memória (MB). */
export function memorySample(): Record<string, number> {
  const m = process.memoryUsage();
  return { rssMb: mb(m.rss), heapUsedMb: mb(m.heapUsed), heapTotalMb: mb(m.heapTotal), externalMb: mb(m.external), arrayBuffersMb: mb(m.arrayBuffers) };
}

/**
 * Log de memória periódico (padrão 60 s; 0 desliga). Uma linha por intervalo,
 * com o pico de RSS visto — custo desprezível. Timer `unref`: não segura o processo.
 */
export function startMemoryMonitor(log: Logger, intervalMs = 60_000, sample: () => Record<string, number> = memorySample): () => void {
  if (!(intervalMs > 0)) return () => {};
  let peakRssMb = 0;
  const timer = setInterval(() => {
    const s = sample();
    peakRssMb = Math.max(peakRssMb, s.rssMb ?? 0);
    log.info("memória", { ...s, peakRssMb, uptimeSec: Math.round(process.uptime()) });
  }, intervalMs);
  timer.unref();
  return () => clearInterval(timer);
}

export interface BinaryCheck {
  name: string;
  path: string;
  exists: boolean;
  executable: boolean;
  runs: boolean;
  /** Primeira linha da saída (ex.: "ffmpeg version 6.1 ..."). */
  version?: string;
  error?: string;
}

/** Confere se o binário existe, tem permissão de execução e roda `<args>` com sucesso. Nunca lança. */
export async function checkBinary(name: string, path: string | null | undefined, args = ["-version"], timeoutMs = 10_000): Promise<BinaryCheck> {
  const r: BinaryCheck = { name, path: path ?? "", exists: false, executable: false, runs: false };
  if (!path) return { ...r, error: "caminho não definido (pacote sem binário para esta plataforma?)" };
  try {
    await access(path, constants.F_OK);
    r.exists = true;
    await access(path, constants.X_OK);
    r.executable = true;
  } catch (e) {
    return { ...r, error: (e as Error).message };
  }
  return new Promise((done) => {
    let out = "";
    let settled = false;
    const finish = (extra: Partial<BinaryCheck>) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      done({ ...r, ...extra });
    };
    const child = spawn(path, args, { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      finish({ error: `sem resposta em ${timeoutMs} ms` });
    }, timeoutMs);
    const collect = (d: Buffer) => {
      if (out.length < 4096) out += d.toString();
    };
    child.stdout.on("data", collect);
    child.stderr.on("data", collect);
    child.on("error", (e) => finish({ error: e.message }));
    child.on("close", (code) => {
      const version = out.split(/\r?\n/).find((l) => l.trim())?.trim().slice(0, 200);
      finish(code === 0 ? { runs: true, ...(version ? { version } : {}) } : { error: `saiu com código ${code}`, ...(version ? { version } : {}) });
    });
  });
}

/** Checa os binários e registra o resultado; falhas viram aviso, nunca interrompem a inicialização. */
export async function logBinaryChecks(log: Logger, bins: Array<{ name: string; path: string | null | undefined }>): Promise<BinaryCheck[]> {
  const results = await Promise.all(bins.map((b) => checkBinary(b.name, b.path)));
  for (const c of results) {
    if (c.runs) log.info(`dependência ok: ${c.name}`, { ...c });
    else log.warn(`dependência com problema: ${c.name} (figurinhas vão falhar até corrigir)`, { ...c });
  }
  return results;
}
