import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { join } from "node:path";
import {
  checkBinary,
  errorDetails,
  installFatalHandlers,
  logBinaryChecks,
  startMemoryMonitor,
  startupInfo,
  type ProcessLike,
} from "../src/util/processDiagnostics.ts";
import { FFMPEG_PATH, FFPROBE_PATH } from "../src/media/ffmpeg.ts";
import { silentLogger, type Logger } from "../src/util/logger.ts";
import { tempDir } from "./helpers.ts";

function recorder() {
  const lines: Array<{ level: string; msg: string; f?: Record<string, unknown> }> = [];
  const logger: Logger = {
    debug: (msg, f) => void lines.push({ level: "debug", msg, f }),
    info: (msg, f) => void lines.push({ level: "info", msg, f }),
    warn: (msg, f) => void lines.push({ level: "warn", msg, f }),
    error: (msg, f) => void lines.push({ level: "error", msg, f }),
    child: () => logger,
  };
  return { lines, logger };
}

test("errorDetails: nome, código, mensagem, stack e causa", () => {
  const e = Object.assign(new Error("falhou", { cause: new TypeError("raiz") }), { code: "EACCES" });
  const d = errorDetails(e);
  assert.equal(d.errorName, "Error");
  assert.equal(d.error, "falhou");
  assert.equal(d.code, "EACCES");
  assert.match(String(d.stack), /falhou[\s\S]*processDiagnostics\.test\.ts/);
  assert.equal(d.cause, "TypeError: raiz");
  assert.deepEqual(errorDetails("texto"), { error: "texto", errorName: "string" });
});

test("startupInfo: versão do Node e presença das variáveis, nunca os valores", async () => {
  const dir = await tempDir();
  const info = startupInfo({ BAILEYS_GROUP_JIDS: "120363000000000001@g.us", BAILEYS_SELF_TEST: "", npm_lifecycle_event: "start:baileys" }, dir);
  assert.equal(info.node, process.version);
  assert.equal(info.npmScript, "start:baileys");
  assert.equal(info.dotEnvFile, false);
  const env = info.env as Record<string, boolean>;
  assert.equal(env.BAILEYS_GROUP_JIDS, true);
  assert.equal(env.BAILEYS_SELF_TEST, false, "vazia conta como ausente");
  assert.equal(env.BAILEYS_ALLOW_FROM_ME, false);
  assert.doesNotMatch(JSON.stringify(info), /120363/);
});

test("installFatalHandlers: registra e mantém o encerramento com código 1 (sem recuperação)", () => {
  const proc = Object.assign(new EventEmitter(), { exits: [] as number[], exit(c?: number) { this.exits.push(c ?? 0); }, uptime: () => 12 });
  installFatalHandlers({ svc: "t" }, proc as unknown as ProcessLike);
  proc.emit("uncaughtException", new Error("boom"), "uncaughtException");
  proc.emit("unhandledRejection", new Error("rej"));
  proc.emit("exit", 1);
  assert.deepEqual(proc.exits, [1, 1]);
});

test("memória: uma linha por intervalo com pico de RSS; 0 desliga", async () => {
  const { lines, logger } = recorder();
  let rss = 100;
  const stop = startMemoryMonitor(logger, 10, () => ({ rssMb: (rss += 50) }));
  await new Promise((r) => setTimeout(r, 35));
  stop();
  assert.ok(lines.length >= 2);
  assert.equal(lines.at(-1)!.f?.peakRssMb, lines.at(-1)!.f?.rssMb);
  const off = recorder();
  startMemoryMonitor(off.logger, 0)();
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(off.lines.length, 0);
});

test("checkBinary: binário inexistente, sem caminho e binário que roda", async () => {
  const missing = await checkBinary("ffmpeg", join(await tempDir(), "nao-existe"));
  assert.equal(missing.exists, false);
  assert.equal(missing.runs, false);
  assert.ok(missing.error);
  const none = await checkBinary("ffmpeg", null);
  assert.match(none.error!, /caminho não definido/);
  const node = await checkBinary("node", process.execPath, ["--version"]);
  assert.ok(node.exists && node.executable && node.runs);
  assert.equal(node.version, process.version);
});

test("logBinaryChecks: ffmpeg/ffprobe do projeto rodam; problema vira aviso, não exceção", async () => {
  const { lines, logger } = recorder();
  const res = await logBinaryChecks(logger, [
    { name: "ffmpeg", path: FFMPEG_PATH },
    { name: "ffprobe", path: FFPROBE_PATH },
    { name: "faltando", path: undefined },
  ]);
  assert.deepEqual(res.map((r) => r.runs), [true, true, false]);
  assert.match(String(res[0]!.version), /^ffmpeg version/);
  assert.deepEqual(lines.map((l) => l.level), ["info", "info", "warn"]);
  await logBinaryChecks(silentLogger, []);
});
