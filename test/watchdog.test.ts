import { test } from "node:test";
import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import type { AnyMessageContent, MiscMessageGenerationOptions, WAMessage, WAMessageKey } from "baileys";
import { withTimeout } from "../src/util/timeout.ts";
import { BaileysChat, WhatsAppTimeoutError, type BaileysSocketLike, type WhatsAppOp } from "../src/baileys/BaileysChat.ts";
import { ConnectionWatchdog, type RestartReason } from "../src/baileys/watchdog.ts";
import type { HealthVerdict } from "../src/baileys/health.ts";
import { silentLogger } from "../src/util/logger.ts";

const GROUP = "120363000000000001@g.us";
const never = <T>() => new Promise<T>(() => {});

test("withTimeout: resolve normalmente; estoura com o erro pedido e chama onTimeout", async () => {
  assert.equal(await withTimeout(Promise.resolve(7), 50, () => new Error("x")), 7);
  let fired = false;
  await assert.rejects(withTimeout(never(), 20, () => new Error("prazo"), () => (fired = true)), /prazo/);
  assert.ok(fired);
  // Rejeição tardia da promessa original não vira unhandledRejection.
  const late = new Promise((_, rej) => setTimeout(() => rej(new Error("tarde")), 30));
  await assert.rejects(withTimeout(late, 5, () => new Error("prazo")), /prazo/);
  await new Promise((r) => setTimeout(r, 40));
});

/** Socket que nunca responde: simula a conexão "meio morta". */
class HungSocket implements BaileysSocketLike {
  user = { id: "5511999990000@s.whatsapp.net" };
  sendMessage(_j: string, _c: AnyMessageContent, _o?: MiscMessageGenerationOptions): Promise<WAMessage | undefined> {
    return never();
  }
  readMessages(_k: WAMessageKey[]): Promise<void> {
    return never();
  }
  updateMediaMessage(m: WAMessage): Promise<WAMessage> {
    return Promise.resolve(m);
  }
}

const video = (id: string): WAMessage =>
  ({ key: { id, remoteJid: GROUP, participant: "1@s.whatsapp.net" }, message: { videoMessage: { mimetype: "video/mp4", fileLength: 10 } } }) as unknown as WAMessage;

test("BaileysChat: envio sem resposta falha no prazo com erro amigável e avisa o watchdog", async () => {
  const ops: WhatsAppOp[] = [];
  const chat = new BaileysChat(new HungSocket(), { allowedChats: new Set([GROUP]), timeoutsMs: { send: 30, read: 30 }, onTimeout: (op) => ops.push(op) });
  await assert.rejects(chat.sendText(GROUP, "oi"), (e: unknown) => e instanceof WhatsAppTimeoutError && e.code === "WHATSAPP_TIMEOUT" && /WhatsApp/.test(e.userMessage));
  chat.remember(video("m1"));
  await assert.rejects(chat.markRead("m1"), WhatsAppTimeoutError);
  assert.deepEqual(ops, ["send", "read"]);
});

test("BaileysChat: download travado no meio é interrompido (stream destruído) dentro do prazo", async () => {
  const stream = new PassThrough();
  stream.write(Buffer.alloc(5));
  const chat = new BaileysChat(new HungSocket(), { allowedChats: new Set([GROUP]), timeoutsMs: { download: 40 }, download: async () => stream });
  chat.remember(video("v1"));
  const t0 = Date.now();
  await assert.rejects(chat.downloadMedia("v1", 1024), WhatsAppTimeoutError);
  assert.ok(Date.now() - t0 < 1000);
  assert.ok(stream.destroyed, "stream deveria ter sido destruído");
});

function dog(verdict: HealthVerdict = "healthy", over: Partial<ConstructorParameters<typeof ConnectionWatchdog>[0]> = {}) {
  let t = 0;
  const state = { verdict, restarts: [] as RestartReason[], ok: true };
  const w = new ConnectionWatchdog({
    health: { verdict: () => state.verdict },
    restart: (r) => (state.restarts.push(r), state.ok),
    logger: silentLogger,
    now: () => t,
    ...over,
  });
  return { w, state, advance: (ms: number) => (t += ms) };
}

test("watchdog: conexão muda (silent) → reinicia só o socket; saudável ou decrypt-failing → nada", () => {
  const healthy = dog("healthy");
  healthy.w.check();
  assert.deepEqual(healthy.state.restarts, []);
  const decrypt = dog("decrypt-failing");
  decrypt.w.check();
  assert.deepEqual(decrypt.state.restarts, [], "reiniciar o socket não conserta chaves da sessão");
  const silent = dog("silent");
  silent.w.check();
  assert.deepEqual(silent.state.restarts, ["silent"]);
});

test("watchdog: 2 prazos estourados em 10 min → reinicia; prazos espaçados não", () => {
  const a = dog();
  a.w.onTimeout();
  a.advance(11 * 60_000);
  a.w.onTimeout();
  assert.deepEqual(a.state.restarts, [], "prazos fora da janela não somam");
  a.advance(60_000);
  a.w.onTimeout();
  assert.deepEqual(a.state.restarts, ["timeouts"]);
});

test("watchdog: respeita o intervalo mínimo e o teto por hora (sem laço de reinícios)", () => {
  const d = dog("silent", { cooldownMs: 3 * 60_000, maxRestartsPerHour: 4 });
  d.w.check();
  d.advance(60_000);
  d.w.check();
  assert.equal(d.state.restarts.length, 1, "dentro do intervalo mínimo");
  for (let i = 0; i < 10; i++) {
    d.advance(3 * 60_000);
    d.w.check();
  }
  assert.equal(d.state.restarts.length, 4, "teto de 4 por hora");
  d.advance(60 * 60_000);
  d.w.check();
  assert.equal(d.state.restarts.length, 5, "janela liberou");
});

test("watchdog: reinício recusado (encerrando/reconexão já agendada) não conta", () => {
  const d = dog("silent");
  d.state.ok = false;
  d.w.check();
  d.state.ok = true;
  d.advance(1000);
  d.w.check();
  assert.equal(d.state.restarts.length, 2, "tentou de novo sem esperar o intervalo mínimo");
});

test("watchdog: stalled (mensagens chegam mas não são entregues ao bot) → reinicia só o socket", () => {
  const d = dog("stalled");
  d.w.check();
  assert.deepEqual(d.state.restarts, ["stalled"]);
  d.advance(60_000);
  d.w.check();
  assert.deepEqual(d.state.restarts, ["stalled"], "respeita o intervalo mínimo");
});
