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
 *  - trace/debug/info são descartados;
 *  - warn/error repassam SOMENTE a mensagem de texto e, se houver, a
 *    mensagem do erro — nenhum objeto, chave ou campo arbitrário.
 */
export function createBaileysLogger(target?: Logger): BaileysLoggerLike {
  const forward = (level: "warn" | "error") => (obj: unknown, msg?: string) => {
    if (!target) return;
    const text = typeof obj === "string" ? obj : (msg ?? "evento do baileys");
    const err = obj instanceof Error ? obj : (obj as { err?: unknown } | null)?.err;
    const fields = err instanceof Error ? { error: err.message } : undefined;
    target[level](`[baileys] ${text}`, fields);
  };
  const self: BaileysLoggerLike = {
    level: "warn",
    child: () => self,
    trace: () => {},
    debug: () => {},
    info: () => {},
    warn: forward("warn"),
    error: forward("error"),
  };
  return self;
}
