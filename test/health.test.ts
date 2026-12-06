import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { ConnectionHealth, STUB_CIPHERTEXT, classifyDecryptFailure, startHealthMonitor } from "../src/baileys/health.ts";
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
