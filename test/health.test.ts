import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { ConnectionHealth, PROCESSING_STUCK_MSG, STUB_CIPHERTEXT, classifyDecryptFailure, startHealthMonitor } from "../src/baileys/health.ts";
import { InFlightTracker } from "../src/baileys/inflight.ts";
import { createBaileysLogger } from "../src/baileys/logger.ts";
import type { Logger } from "../src/util/logger.ts";

function clock(start = 1_000_000) {
  let t = start;
  return { now: () => t, advance: (ms: number) => void (t += ms) };
}

const PERSONAL = /5534|@g\.us|@s\.whatsapp\.net|@lid|SEGREDO|ABCID/;
const okMsg = { key: { remoteJid: "120363000000000001@g.us", id: "ABCID" }, message: { conversation: "SEGREDO" } };
const failMsg = (param: string) => ({ key: { remoteJid: "120363000000000001@g.us", id: "ABCID" }, messageStubType: STUB_CIPHERTEXT, messageStubParameters: [param] });

test("saúde: conectando → aberto e saudável com tráfego", () => {
  const c = clock();
  const h = new ConnectionHealth({ now: c.now });
  const ws = new EventEmitter();
  h.attach(ws);
  assert.equal(h.verdict(), "connecting");
  h.onConnectionUpdate({ connection: "open" });
  ws.emit("frame", {});
  c.advance(60_000);
  ws.emit("frame", {});
  assert.equal(h.verdict(), "healthy");
  assert.equal(h.snapshot().opens, 1);
});

test("saúde: aberto, mas sem nenhum quadro há mais de 2 min = silent (conectado ≠ saudável)", () => {
  const c = clock();
  const h = new ConnectionHealth({ now: c.now });
  const ws = new EventEmitter();
  h.attach(ws);
  h.onConnectionUpdate({ connection: "open" });
  ws.emit("frame", {});
  c.advance(121_000);
  assert.equal(h.verdict(), "silent");
  ws.emit("frame", {});
  assert.equal(h.verdict(), "healthy");
});

test("saúde: aberto sem nenhum quadro desde a abertura também vira silent", () => {
  const c = clock();
  const h = new ConnectionHealth({ now: c.now });
  h.attach(new EventEmitter());
  h.onConnectionUpdate({ connection: "open" });
  c.advance(121_000);
  assert.equal(h.verdict(), "silent");
});

test("saúde: só falhas de descriptografia na janela = decrypt-failing; uma legível desfaz", () => {
  const c = clock();
  const h = new ConnectionHealth({ now: c.now });
  const ws = new EventEmitter();
  h.attach(ws);
  h.onConnectionUpdate({ connection: "open" });
  ws.emit("frame", {});
  h.onUpsert({ type: "notify", messages: [failMsg("Bad MAC"), failMsg("No session found"), failMsg("Key used already or never filled")] });
  assert.equal(h.verdict(), "decrypt-failing");
  const w = h.snapshot().window as { decryptFailures: Record<string, number> };
  assert.deepEqual(w.decryptFailures, { "missing-keys": 1, absent: 0, "no-session": 1, "bad-mac": 1, other: 0 });
  h.onUpsert({ type: "notify", messages: [okMsg] });
  assert.equal(h.verdict(), "healthy");
});

test("saúde: report() zera a janela e mantém os totais", () => {
  const c = clock();
  const h = new ConnectionHealth({ now: c.now });
  const ws = new EventEmitter();
  h.attach(ws);
  h.onConnectionUpdate({ connection: "open" });
  ws.emit("frame", {});
  h.onUpsert({ type: "notify", messages: [failMsg("Bad MAC"), failMsg("Bad MAC"), failMsg("Bad MAC")] });
  const first = h.report();
  assert.equal(first.verdict, "decrypt-failing");
  assert.equal(h.verdict(), "healthy");
  const s = h.snapshot() as { window: { messages: number }; totals: { messages: number } };
  assert.equal(s.window.messages, 0);
  assert.equal(s.totals.messages, 3);
});

test("saúde: quadros de um socket antigo não contam no novo", () => {
  const c = clock();
  const h = new ConnectionHealth({ now: c.now });
  const old = new EventEmitter();
  h.attach(old);
  h.onConnectionUpdate({ connection: "open" });
  const fresh = new EventEmitter();
  h.attach(fresh);
  h.onConnectionUpdate({ connection: "open" });
  c.advance(121_000);
  old.emit("frame", {});
  assert.equal(h.verdict(), "silent");
});

test("saúde: queda registra o código e o estado closed", () => {
  const h = new ConnectionHealth();
  h.attach(new EventEmitter());
  h.onConnectionUpdate({ connection: "open" });
  h.onConnectionUpdate({ connection: "close", lastDisconnect: { error: { output: { statusCode: 440 } } } });
  assert.equal(h.verdict(), "closed");
  assert.equal(h.snapshot().lastCloseCode, 440);
});

test("saúde: linhas 'failed to decrypt' do Baileys chegam ao contador pela ponte de log", () => {
  const h = new ConnectionHealth();
  const bl = createBaileysLogger(undefined, { onError: (t) => h.onBaileysError(t) });
  bl.error({ err: new Error("Bad MAC"), key: { remoteJid: "5534999999999@s.whatsapp.net" } }, "failed to decrypt message");
  bl.error({}, "outra coisa");
  assert.equal((h.snapshot().totals as { decryptErrorLines: number }).decryptErrorLines, 1);
});

test("saúde: classificação fixa das falhas, sem repassar o texto", () => {
  assert.equal(classifyDecryptFailure("Message absent from node"), "absent");
  assert.equal(classifyDecryptFailure("No SenderKeyRecord found for decryption"), "no-session");
  assert.equal(classifyDecryptFailure("qualquer 5534999 coisa"), "other");
  assert.equal(classifyDecryptFailure(undefined), "other");
});

test("saúde: o log periódico não contém dados pessoais; atenção vai como warn", async () => {
  const lines: Array<{ level: string; msg: string; f?: Record<string, unknown> }> = [];
  const logger: Logger = {
    debug: () => {},
    info: (msg, f) => void lines.push({ level: "info", msg, f }),
    warn: (msg, f) => void lines.push({ level: "warn", msg, f }),
    error: () => {},
    child: () => logger,
  };
  const h = new ConnectionHealth();
  const ws = new EventEmitter();
  h.attach(ws);
  h.onConnectionUpdate({ connection: "open" });
  ws.emit("frame", {});
  h.onUpsert({ type: "notify", messages: [okMsg, failMsg("Bad MAC 5534999@s.whatsapp.net")] });
  const stop = startHealthMonitor(logger, h, 20);
  await new Promise((r) => setTimeout(r, 50));
  stop();
  assert.ok(lines.length >= 1);
  assert.equal(lines[0]!.level, "info");
  assert.doesNotMatch(JSON.stringify(lines), PERSONAL);
});

test("saúde: intervalo 0 desliga o monitor", () => {
  const stop = startHealthMonitor({} as Logger, new ConnectionHealth(), 0);
  stop();
});

// ---------------- "stalled": mensagens chegam pelo socket, mas não viram upsert ----------------

test("saúde: quadros de mensagem sem nenhum upsert por mais de 2 min = stalled", () => {
  const c = clock();
  const h = new ConnectionHealth({ now: c.now });
  const ws = new EventEmitter();
  h.attach(ws);
  h.onConnectionUpdate({ connection: "open" });
  for (let i = 0; i < 3; i++) ws.emit("frame", { tag: "message" });
  c.advance(60_000);
  ws.emit("frame", { tag: "iq" }); // keep-alive: socket "vivo"
  assert.equal(h.verdict(), "healthy", "ainda dentro do prazo");
  c.advance(61_000);
  ws.emit("frame", { tag: "iq" });
  assert.equal(h.verdict(), "stalled");
  assert.equal(h.snapshot().messageFramesWithoutUpsert, 3);
  // Um upsert prova que o Baileys voltou a entregar.
  h.onUpsert({ type: "notify", messages: [okMsg] });
  assert.equal(h.verdict(), "healthy");
  assert.equal(h.snapshot().messageFramesWithoutUpsert, 0);
});

test("saúde: grupo quieto (sem quadros de mensagem) nunca é stalled; poucos quadros também não", () => {
  const c = clock();
  const h = new ConnectionHealth({ now: c.now });
  const ws = new EventEmitter();
  h.attach(ws);
  h.onConnectionUpdate({ connection: "open" });
  for (let i = 0; i < 20; i++) {
    c.advance(30_000);
    ws.emit("frame", { tag: "iq" });
  }
  assert.equal(h.verdict(), "healthy");
  ws.emit("frame", { tag: "message" });
  ws.emit("frame", { tag: "message" });
  c.advance(30_000);
  ws.emit("frame", { tag: "iq" });
  c.advance(100_000);
  ws.emit("frame", { tag: "iq" });
  assert.equal(h.verdict(), "healthy", "2 quadros < mínimo de 3");
});

test("saúde: quadros de mensagem vêm antes da abertura (fila offline): prazo conta da abertura; socket novo zera", () => {
  const c = clock();
  const h = new ConnectionHealth({ now: c.now });
  const ws = new EventEmitter();
  h.attach(ws);
  for (let i = 0; i < 5; i++) ws.emit("frame", { tag: "message" });
  c.advance(200_000);
  h.onConnectionUpdate({ connection: "open" });
  ws.emit("frame", { tag: "iq" });
  assert.equal(h.verdict(), "healthy");
  c.advance(121_000);
  ws.emit("frame", { tag: "iq" });
  assert.equal(h.verdict(), "stalled");
  const ws2 = new EventEmitter();
  h.attach(ws2);
  h.onConnectionUpdate({ connection: "open" });
  ws.emit("frame", { tag: "message" }); // socket antigo: ignorado
  assert.equal(h.snapshot().messageFramesWithoutUpsert, 0);
  assert.equal(h.verdict(), "healthy");
});

test("saúde: relatório inclui o processamento e avisa mensagem presa, sem dados pessoais", async () => {
  const lines: Array<{ level: string; msg: string; f?: Record<string, unknown> }> = [];
  const logger: Logger = {
    debug: () => {},
    info: (msg, f) => void lines.push({ level: "info", msg, f }),
    warn: (msg, f) => void lines.push({ level: "warn", msg, f }),
    error: () => {},
    child: () => logger,
  };
  let t = 1_000_000;
  const inflight = new InFlightTracker(() => t);
  inflight.start();
  const done = inflight.start();
  t += 400_000;
  done();
  done(); // repetir não conta de novo
  assert.deepEqual(inflight.snapshot(), { inFlight: 1, oldestSec: 400, started: 2, finished: 1 });
  const h = new ConnectionHealth();
  h.attach(new EventEmitter());
  h.onConnectionUpdate({ connection: "open" });
  const stop = startHealthMonitor(logger, h, 20, { processing: inflight });
  await new Promise((r) => setTimeout(r, 50));
  stop();
  assert.ok(lines.some((l) => l.msg === PROCESSING_STUCK_MSG && l.level === "warn" && l.f?.oldestSec === 400));
  assert.ok(lines.some((l) => (l.f?.processing as { inFlight?: number } | undefined)?.inFlight === 1));
  assert.doesNotMatch(JSON.stringify(lines), PERSONAL);
});
