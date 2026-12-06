import type { Logger } from "../util/logger.ts";

/** Formato de logger que o Baileys espera (compatível com pino). */
export interface BaileysLoggerLike {
  level: string;
  child(obj: Record<string, unknown>): BaileysLoggerLike;
  trace(obj: unknown, msg?: string): void;
  debug(obj: unknown, msg?: string): void;
  info(obj: unknown, msg?: string): void;
  warn(obj: unknown, msg?: string): void;
  error(obj: unknown, msg?: string): void;
}

/**
 * Ponte segura entre o logger interno do Baileys e o nosso.
 *
 * Os logs internos do Baileys podem conter chaves de sessão, credenciais,
 * pre-keys e conteúdo de mensagens. Por isso:
 *  - trace/debug são descartados; info também, EXCETO as linhas fixas da
 *    fila offline (OFFLINE_INFO_LINES), repassadas só como texto — sem o
 *    segundo argumento, que pode trazer o nó bruto do protocolo;
 *  - warn/error repassam SOMENTE a mensagem de texto e, se houver, a
 *    mensagem do erro — nenhum objeto, chave ou campo arbitrário.
 */
/** Linhas de info do Baileys sobre a fila offline (socket.js) — texto fixo, sem dados. */
const OFFLINE_INFO_LINES = [/^handled \d+ offline messages\/notifications$/, /^offline preview received$/];

export function createBaileysLogger(target?: Logger, hooks: { onWarn?(text: string): void; onError?(text: string): void } = {}): BaileysLoggerLike {
  const forward = (level: "warn" | "error") => (obj: unknown, msg?: string) => {
    const text = typeof obj === "string" ? obj : (msg ?? "evento do baileys");
    // Gancho de diagnóstico (temporário): recebe só o texto, como o log.
    if (level === "warn") hooks.onWarn?.(text);
    if (level === "error") hooks.onError?.(text);
    if (!target) return;
    const err = obj instanceof Error ? obj : (obj as { err?: unknown } | null)?.err;
    const fields = err instanceof Error ? { error: err.message } : undefined;
    target[level](`[baileys] ${text}`, fields);
  };
  const self: BaileysLoggerLike = {
    level: "warn",
    child: () => self,
    trace: () => {},
    debug: () => {},
    info: (obj: unknown) => {
      if (target && typeof obj === "string" && OFFLINE_INFO_LINES.some((re) => re.test(obj))) target.info(`[baileys] ${obj}`);
    },
    warn: forward("warn"),
    error: forward("error"),
  };
  return self;
}
