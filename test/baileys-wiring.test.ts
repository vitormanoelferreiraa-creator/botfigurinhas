import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import { join, resolve } from "node:path";
import { DisconnectReason, type AnyMessageContent, type GroupMetadata, type MiscMessageGenerationOptions, type WAMessage, type WAMessageKey } from "baileys";
import { loadBaileysConfig, loadConfig, type BaileysConfig } from "../src/config.ts";
import { createUpsertHandler, buildBaileysApp } from "../src/baileys/app.ts";
import { InFlightTracker } from "../src/baileys/inflight.ts";
import { classifyDisconnect, GroupMetadataCache, SocketRef } from "../src/baileys/connection.ts";
import type { BaileysSocketLike } from "../src/baileys/BaileysChat.ts";
import type { InboundEvent } from "../src/bot/events.ts";
import { silentLogger } from "../src/util/logger.ts";
import { tempDir } from "./helpers.ts";

const GROUP = "120363000000000001@g.us";
const OTHER_GROUP = "120363999999999999@g.us";
const ENV_KEYS = ["BAILEYS_GROUP_JIDS", "BAILEYS_COMMAND", "BAILEYS_ALLOW_FROM_ME", "BAILEYS_AUTH_DIR"];
const saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));

afterEach(() => {
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
});

function env(vars: Record<string, string | undefined>): void {
  for (const k of ENV_KEYS) delete process.env[k];
  for (const [k, v] of Object.entries(vars)) if (v !== undefined) process.env[k] = v;
}

// ---------------- configuração ----------------

test("config: padrões seguros para número dedicado", () => {
  env({ BAILEYS_GROUP_JIDS: GROUP });
  const c = loadBaileysConfig("/dados", { requireGroups: true });
  assert.deepEqual([...c.groupJids], [GROUP]);
  assert.equal(c.commandPrefix, ".sfig");
  assert.equal(c.allowFromMe, false);
  assert.equal(c.authDir, resolve("/dados", "baileys-auth"));
});

test("config: vários grupos, com espaços e formato antigo de JID", () => {
  env({ BAILEYS_GROUP_JIDS: ` ${GROUP} , 5511999999999-1600000000@g.us ,` });
  assert.deepEqual([...loadBaileysConfig("/d").groupJids], [GROUP, "5511999999999-1600000000@g.us"]);
});

test("config: recusa JID que não é de grupo", () => {
  for (const bad of ["5511999999999@s.whatsapp.net", "123@lid", "grupo", "120363000000000001@g.us.evil", "@g.us"]) {
    env({ BAILEYS_GROUP_JIDS: `${GROUP},${bad}` });
    assert.throws(() => loadBaileysConfig("/d"), /não são JID de grupo/, bad);
  }
});

test("config: start:baileys exige ao menos um grupo; baileys:groups não", () => {
  env({});
  assert.throws(() => loadBaileysConfig("/d", { requireGroups: true }), /BAILEYS_GROUP_JIDS está vazio/);
  assert.equal(loadBaileysConfig("/d").groupJids.size, 0);
});

test("config: comando personalizado e validação", () => {
  env({ BAILEYS_GROUP_JIDS: GROUP, BAILEYS_COMMAND: "!fig", BAILEYS_ALLOW_FROM_ME: "true" });
  const c = loadBaileysConfig("/d");
  assert.equal(c.commandPrefix, "!fig");
  assert.equal(c.allowFromMe, true);
  env({ BAILEYS_GROUP_JIDS: GROUP, BAILEYS_COMMAND: ".s fig" });
  assert.throws(() => loadBaileysConfig("/d"), /sem espaços/);
});

// ---------------- conexão ----------------

test("desconexão: sessão deslogada e substituída são fatais; o resto reconecta", () => {
  assert.equal(classifyDisconnect(DisconnectReason.loggedOut, false), "logged-out");
  assert.equal(classifyDisconnect(DisconnectReason.connectionReplaced, false), "replaced");
  assert.equal(classifyDisconnect(DisconnectReason.restartRequired, false), "reconnect");
  assert.equal(classifyDisconnect(DisconnectReason.connectionLost, false), "reconnect");
  assert.equal(classifyDisconnect(undefined, false), "reconnect");
  assert.equal(classifyDisconnect(DisconnectReason.loggedOut, true), "stopped");
});

test("SocketRef: falha claramente quando desconectado", async () => {
  const ref = new SocketRef();
  await assert.rejects(async () => ref.sendMessage(GROUP, { text: "oi" }), /desconectado/);
});

test("cache de grupos: expira e pode ser invalidado", async () => {
  const cache = new GroupMetadataCache(30);
  const meta = { id: GROUP, subject: "Teste", participants: [] } as unknown as GroupMetadata;
  cache.set(meta);
  assert.equal(cache.get(GROUP), meta);
  cache.invalidate(GROUP);
  assert.equal(cache.get(GROUP), undefined);
  cache.set(meta);
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(cache.get(GROUP), undefined);
});

// ---------------- listener messages.upsert ----------------

const msg = (remoteJid: string, caption: string, id: string): WAMessage =>
  ({ key: { remoteJid, id, fromMe: false, participant: "1@lid", participantAlt: "5511@s.whatsapp.net" }, message: { videoMessage: { caption } } }) as WAMessage;

test("upsert: só mensagens do grupo autorizado são guardadas e entregues ao bot", async () => {
  const remembered: string[] = [];
  const handled: InboundEvent[] = [];
  const onUpsert = createUpsertHandler({
    filter: { allowedGroups: new Set([GROUP]), allowFromMe: false },
    chat: { remember: (m) => remembered.push(m.key.id!) },
    bot: { handle: async (e) => void handled.push(e) },
    logger: silentLogger,
  });
  await onUpsert({ type: "notify", messages: [msg(OTHER_GROUP, ".sfig", "a"), msg(GROUP, ".sfig", "b"), msg("5511@s.whatsapp.net", ".sfig", "c")] });
  await onUpsert({ type: "append", messages: [msg(GROUP, ".sfig", "d")] });
  assert.deepEqual(remembered, ["b"]);
  assert.deepEqual(handled.map((e) => e.messageId), ["b"]);
});

test("upsert: erro no bot é registrado e não derruba o listener", async () => {
  const errors: string[] = [];
  const onUpsert = createUpsertHandler({
    filter: { allowedGroups: new Set([GROUP]), allowFromMe: false },
    chat: { remember: () => {} },
    bot: {
      handle: async () => {
        throw new Error("boom");
      },
    },
    logger: { ...silentLogger, error: (m) => void errors.push(m) },
  });
  await onUpsert({ type: "notify", messages: [msg(GROUP, ".sfig", "x")] });
  assert.deepEqual(errors, ["falha ao tratar mensagem"]);
});

// ---------------- composition root ----------------

class RecordingSocket implements BaileysSocketLike {
  sent: string[] = [];
  async sendMessage(jid: string, _c: AnyMessageContent, _o?: MiscMessageGenerationOptions): Promise<WAMessage> {
    this.sent.push(jid);
    return { key: { remoteJid: jid, id: `S${this.sent.length}`, fromMe: true } } as WAMessage;
  }
  async readMessages(_k: WAMessageKey[]): Promise<void> {}
  async updateMediaMessage(m: WAMessage): Promise<WAMessage> {
    return m;
  }
}

async function app() {
  const dir = await tempDir();
  const cfg = { ...loadConfig(), dataDir: join(dir, "data") };
  const bcfg: BaileysConfig = { groupJids: new Set([GROUP]), commandPrefix: ".sfig", allowFromMe: false, authDir: join(dir, "auth") };
  const sock = new RecordingSocket();
  return { sock, app: buildBaileysApp(cfg, bcfg, silentLogger, sock) };
}

test("app Baileys: usa o modo alternativo e não declara figurinha sonora nativa", async () => {
  const { app: a } = await app();
  assert.equal(a.delivery.pick().id, "baileys/sticker+voice-note");
  assert.equal(a.delivery.nativeSoundStickersSupported, false);
});

test("app Baileys: '.sfig' no grupo responde; outros grupos e envio direto bloqueados", async () => {
  const { sock, app: a } = await app();
  const text = (remoteJid: string, id: string) =>
    ({ key: { remoteJid, id, fromMe: false, participant: "1@lid" }, message: { conversation: ".sfig" } }) as WAMessage;
  await a.onUpsert({ type: "notify", messages: [text(OTHER_GROUP, "o1"), text(GROUP, "g1")] });
  assert.deepEqual(sock.sent, [GROUP]);
  await assert.rejects(a.chat.sendText(OTHER_GROUP, "x"), /não autorizada/);
  assert.deepEqual(sock.sent, [GROUP]);
});

test("upsert: cada mensagem aceita fica em tratamento até o bot terminar (também com erro)", async () => {
  const inflight = new InFlightTracker();
  let release!: () => void;
  const onUpsert = createUpsertHandler({
    filter: { allowedGroups: new Set([GROUP]), allowFromMe: false },
    chat: { remember: () => {} },
    bot: { handle: (e) => (e.messageId === "slow" ? new Promise<void>((r) => (release = r)) : Promise.reject(new Error("boom"))) },
    logger: silentLogger,
    inflight,
  });
  const p = onUpsert({ type: "notify", messages: [msg(GROUP, ".sfig", "slow"), msg(GROUP, ".sfig", "bad"), msg(OTHER_GROUP, ".sfig", "x")] });
  await new Promise((r) => setImmediate(r));
  assert.equal(inflight.snapshot().inFlight, 1, "a que falhou já saiu; a de outro grupo nem entrou");
  release();
  await p;
  assert.deepEqual(inflight.snapshot(), { inFlight: 0, oldestSec: undefined, started: 2, finished: 2 });
});
