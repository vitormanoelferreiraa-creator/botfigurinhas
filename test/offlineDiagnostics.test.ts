import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { OfflineSyncDiagnostics, BUFFER_TIMEOUT_LINE, type FrameNode } from "../src/baileys/offlineDiagnostics.ts";
import { createBaileysLogger } from "../src/baileys/logger.ts";
import { silentLogger, type Logger } from "../src/util/logger.ts";

type Line = { level: string; msg: string; f?: Record<string, unknown> };
function recorder() {
  const lines: Line[] = [];
  const logger: Logger = {
    debug: (msg, f) => void lines.push({ level: "debug", msg, f }),
    info: (msg, f) => void lines.push({ level: "info", msg, f }),
    warn: (msg, f) => void lines.push({ level: "warn", msg, f }),
    error: (msg, f) => void lines.push({ level: "error", msg, f }),
    child: () => logger,
  };
  return { lines, logger };
}

const PERSONAL = /5534|@g\.us|@s\.whatsapp\.net|@lid|Fulano|SEGREDO/;
const msgNode = (offline: boolean, type = "media"): FrameNode => ({
  tag: "message",
  attrs: { from: "120363000000000001@g.us", participant: "5534900000000@s.whatsapp.net", notify: "Fulano", id: "ABC", type, ...(offline ? { offline: "0" } : {}) },
  content: [{ tag: "enc", attrs: {}, content: new Uint8Array([1, 2, 3]) }],
});
const ib = (tag: string, attrs: Record<string, string>): FrameNode => ({ tag: "ib", attrs: { from: "s.whatsapp.net" }, content: [{ tag, attrs }] });

test("diagnóstico: preview, contagens e conclusão da fila offline, sem dados pessoais", () => {
  const { lines, logger } = recorder();
  const ws = new EventEmitter();
  const d = new OfflineSyncDiagnostics(logger, { timeoutMs: 60_000 });
  d.attach(ws);
  ws.emit("CB:ib", ib("offline_preview", { count: "250", message: "180", notification: "70", jid: "5534900000000@s.whatsapp.net" }));
  for (let i = 0; i < 3; i++) ws.emit("CB:message", msgNode(true));
  ws.emit("CB:notification", { tag: "notification", attrs: { offline: "0", from: "x@g.us" } });
  ws.emit("CB:receipt", { tag: "receipt", attrs: { offline: "0", from: "5534900000000@s.whatsapp.net" } });
  ws.emit("CB:receipt", { tag: "receipt", attrs: { from: "5534900000000@s.whatsapp.net" } });
  ws.emit("CB:call", { tag: "call", attrs: { offline: "0" } });
  ws.emit("CB:ib", ib("offline", { count: "4" }));
  ws.emit("CB:message", msgNode(false));
  d.stop();

  const started = lines.find((l) => /iniciada/.test(l.msg));
  assert.deepEqual(started?.f?.preview, { count: 250, message: 180, notification: 70 }, "só atributos numéricos");
  const done = lines.find((l) => /concluída/.test(l.msg));
  assert.deepEqual(done?.f?.offline, { count: 4 });
  assert.equal(done?.f?.messageOffline, 3);
  assert.equal(done?.f?.notificationOffline, 1);
  assert.equal(done?.f?.receipt, 2);
  assert.equal(done?.f?.receiptOffline, 1);
  assert.equal(done?.f?.callOffline, 1);
  assert.deepEqual(done?.f?.ibChildren, { offline_preview: 1, offline: 1 });
  assert.equal(d.snapshot().messageOnline, 1);
  const rt = lines.find((l) => /tempo real/.test(l.msg));
  assert.equal(rt?.f?.stanzaType, "media");
  assert.equal(rt?.f?.phase, "done");
  assert.ok(!lines.some((l) => /TIMEOUT/.test(l.msg)));
  assert.doesNotMatch(JSON.stringify(lines), PERSONAL);
});

test("diagnóstico: timeout antes da conclusão e quadros depois do 'Buffer timeout' do Baileys", async () => {
  const { lines, logger } = recorder();
  const ws = new EventEmitter();
  const d = new OfflineSyncDiagnostics(logger, { timeoutMs: 20 });
  d.attach(ws);
  ws.emit("CB:ib", ib("offline_preview", { count: "500" }));
  ws.emit("CB:message", msgNode(true));
  await new Promise((r) => setTimeout(r, 40));
  const timeout = lines.find((l) => /TIMEOUT/.test(l.msg));
  assert.ok(timeout);
  assert.equal(timeout.f?.previewSeen, true);
  assert.equal(timeout.f?.messageOffline, 1);

  // O aviso do Baileys chega pela ponte de log (gancho onWarn).
  const bl = createBaileysLogger(silentLogger, { onWarn: (t) => d.onBaileysWarn(t) });
  bl.warn(BUFFER_TIMEOUT_LINE);
  bl.warn(BUFFER_TIMEOUT_LINE);
  assert.equal(lines.filter((l) => /liberou o buffer/.test(l.msg)).length, 1);

  ws.emit("CB:message", msgNode(true));
  ws.emit("CB:message", msgNode(false, "text"));
  const after = lines.filter((l) => /APÓS o timeout/.test(l.msg));
  assert.deepEqual(after.map((l) => [l.f?.offline, l.f?.stanzaType]), [[true, "media"], [false, "text"]]);
  assert.equal(d.snapshot().messagesAfterBufferTimeout, 2);
  assert.doesNotMatch(JSON.stringify(lines), PERSONAL);
  d.stop();
});

test("diagnóstico: reconexão zera contadores e ignora quadros do socket antigo; erros não escapam", () => {
  const { logger } = recorder();
  const oldWs = new EventEmitter();
  const newWs = new EventEmitter();
  const d = new OfflineSyncDiagnostics(logger, { timeoutMs: 60_000 });
  d.attach(oldWs);
  oldWs.emit("CB:message", msgNode(false));
  d.attach(newWs);
  oldWs.emit("CB:message", msgNode(false));
  assert.equal(d.snapshot().message, 0);
  newWs.emit("CB:message", msgNode(false));
  assert.equal(d.snapshot().message, 1);
  // Quadro malformado não lança no listener do WebSocket.
  assert.doesNotThrow(() => newWs.emit("CB:ib", { tag: "ib", attrs: undefined } as unknown as FrameNode));
  d.stop();
});

test("ponte de log: gancho onWarn não muda o que é repassado ao logger", () => {
  const { lines, logger } = recorder();
  const warns: string[] = [];
  const bl = createBaileysLogger(logger, { onWarn: (t) => warns.push(t) });
  bl.warn({ creds: "SEGREDO" }, BUFFER_TIMEOUT_LINE);
  bl.error({ creds: "SEGREDO" }, "falhou");
  assert.deepEqual(warns, [BUFFER_TIMEOUT_LINE]);
  assert.deepEqual(lines.map((l) => l.msg), [`[baileys] ${BUFFER_TIMEOUT_LINE}`, "[baileys] falhou"]);
  assert.doesNotMatch(JSON.stringify(lines), /SEGREDO/);
});
