/**
 * Mensagens entregues como `append` (fila offline do servidor, Baileys 7) e
 * canal duplo: grupos autorizados + chat "Mensagem para você" do próprio número.
 */
import { test, before } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { createReadStream } from "node:fs";
import type { AnyMessageContent, MiscMessageGenerationOptions, WAMessage, WAMessageKey } from "baileys";
import { toInboundEvent, DEFAULT_APPEND_MAX_AGE_SEC, type InboundFilter } from "../src/baileys/inbound.ts";
import { buildBaileysApp } from "../src/baileys/app.ts";
import { OfflineSyncState } from "../src/baileys/connection.ts";
import { createBaileysLogger } from "../src/baileys/logger.ts";
import type { BaileysSocketLike } from "../src/baileys/BaileysChat.ts";
import { loadBaileysConfig, loadConfig, type BaileysConfig } from "../src/config.ts";
import { StickerBot } from "../src/bot/StickerBot.ts";
import type { InboundEvent } from "../src/bot/events.ts";
import { FileJobRepository } from "../src/storage/JobRepository.ts";
import { silentLogger, type Logger } from "../src/util/logger.ts";
import { makeVideo, tempDir } from "./helpers.ts";

const GROUP = "120363000000000001@g.us";
const SELF_PN = "5534900000000@s.whatsapp.net";
const USER = { id: "5534900000000:7@s.whatsapp.net", lid: "111222333444555:7@lid" };
const OTHER_LID = "123456789012345@lid";
const OTHER_PN = "5511988887777@s.whatsapp.net";
const NOW_MS = 1_800_000_000_000;
const nowSec = () => Math.floor(Date.now() / 1000);

let seq = 0;
function video(remoteJid: string, opts: { fromMe?: boolean; ts?: number | null; caption?: string; id?: string } = {}): WAMessage {
  const fromMe = opts.fromMe ?? false;
  return {
    key: { remoteJid, id: opts.id ?? `A${++seq}`, fromMe, ...(remoteJid.endsWith("@g.us") && !fromMe ? { participant: OTHER_LID, participantAlt: OTHER_PN } : {}) },
    message: { videoMessage: { caption: opts.caption ?? ".sfig", mimetype: "video/mp4", fileLength: 1000 }, messageContextInfo: {} },
    ...(opts.ts === null ? {} : { messageTimestamp: opts.ts ?? NOW_MS / 1000 - 5 }),
  } as WAMessage;
}

const selfChat = { isSelfChat: (j: string) => j === SELF_PN, selfJid: () => SELF_PN };
const filter = (extra: Partial<InboundFilter> = {}): InboundFilter => ({
  allowedGroups: new Set([GROUP]),
  allowFromMe: false,
  selfChat,
  now: () => NOW_MS,
  ...extra,
});

// ---------------- filtro de entrada ----------------

test("append recente é aceito nos dois canais (grupo e chat próprio)", () => {
  const g = toInboundEvent(video(GROUP), "append", filter());
  assert.ok(g.ok && g.event.kind === "video" && g.event.from === OTHER_PN);
  const s = toInboundEvent(video(SELF_PN, { fromMe: true }), "append", filter());
  assert.ok(s.ok && s.event.kind === "video" && s.event.chatId === SELF_PN && s.event.from === SELF_PN);
  // Timestamp Long do protobuf também funciona.
  const long = video(GROUP, { ts: null });
  (long as { messageTimestamp: unknown }).messageTimestamp = { toNumber: () => NOW_MS / 1000 - 30 };
  assert.ok(toInboundEvent(long, "append", filter()).ok);
});

test("append antigo, sem timestamp ou no futuro é rejeitado como stale-append; tipo desconhecido é unknown-upsert", () => {
  const stale = { ok: false, reason: "stale-append" };
  assert.equal(DEFAULT_APPEND_MAX_AGE_SEC, 600);
  assert.deepEqual(toInboundEvent(video(GROUP, { ts: NOW_MS / 1000 - 601 }), "append", filter()), stale);
  assert.ok(toInboundEvent(video(GROUP, { ts: NOW_MS / 1000 - 600 }), "append", filter()).ok, "limite inclusivo");
  assert.deepEqual(toInboundEvent(video(GROUP, { ts: null }), "append", filter()), stale);
  assert.deepEqual(toInboundEvent(video(GROUP, { ts: 0 }), "append", filter()), stale);
  assert.deepEqual(toInboundEvent(video(GROUP, { ts: NOW_MS / 1000 + 3600 }), "append", filter()), stale);
  assert.deepEqual(toInboundEvent(video(SELF_PN, { fromMe: true, ts: NOW_MS / 1000 - 3600 }), "append", filter()), stale);
  // Limite configurável (BAILEYS_APPEND_MAX_AGE_S).
  assert.deepEqual(toInboundEvent(video(GROUP, { ts: NOW_MS / 1000 - 61 }), "append", filter({ appendMaxAgeSec: 60 })), stale);
  assert.deepEqual(toInboundEvent(video(GROUP), "replace", filter()), { ok: false, reason: "unknown-upsert" });
  // notify continua sem limite de idade (comportamento anterior).
  assert.ok(toInboundEvent(video(GROUP, { ts: null }), "notify", filter()).ok);
});

test("append com fromMe respeita BAILEYS_ALLOW_FROM_ME nos grupos, selfTest no chat próprio e bloqueia ecos", () => {
  const mine = video(GROUP, { fromMe: true });
  assert.deepEqual(toInboundEvent(mine, "append", filter()), { ok: false, reason: "from-me" });
  const ok = toInboundEvent(mine, "append", filter({ allowFromMe: true }));
  assert.ok(ok.ok && ok.event.from === SELF_PN);
  // Sem o modo de teste o chat próprio não existe.
  const { selfChat: _drop, ...noSelf } = filter();
  assert.deepEqual(toInboundEvent(video(SELF_PN, { fromMe: true }), "append", noSelf), { ok: false, reason: "chat-not-allowed" });
  // Chat próprio: só mensagens do próprio número.
  assert.deepEqual(toInboundEvent(video(SELF_PN, { fromMe: false }), "append", filter()), { ok: false, reason: "chat-not-allowed" });
  // Ecos do bot (ids que ele enviou) nunca passam, em nenhum canal.
  const echo = (jid: string) => video(jid, { fromMe: true, id: "BOTSENT" });
  const f = filter({ allowFromMe: true, isOwnEcho: (id) => id === "BOTSENT" });
  assert.deepEqual(toInboundEvent(echo(GROUP), "append", f), { ok: false, reason: "own-echo" });
  assert.deepEqual(toInboundEvent(echo(SELF_PN), "append", f), { ok: false, reason: "own-echo" });
});

test("config: BAILEYS_APPEND_MAX_AGE_S com padrão 600 e validação", () => {
  const prev = process.env.BAILEYS_APPEND_MAX_AGE_S;
  try {
    delete process.env.BAILEYS_APPEND_MAX_AGE_S;
    assert.equal(loadBaileysConfig("./data").appendMaxAgeSec, 600);
    process.env.BAILEYS_APPEND_MAX_AGE_S = "120";
    assert.equal(loadBaileysConfig("./data").appendMaxAgeSec, 120);
    process.env.BAILEYS_APPEND_MAX_AGE_S = "-1";
    assert.throws(() => loadBaileysConfig("./data"), /BAILEYS_APPEND_MAX_AGE_S/);
    process.env.BAILEYS_APPEND_MAX_AGE_S = "abc";
    assert.throws(() => loadBaileysConfig("./data"), /BAILEYS_APPEND_MAX_AGE_S/);
  } finally {
    if (prev === undefined) delete process.env.BAILEYS_APPEND_MAX_AGE_S;
    else process.env.BAILEYS_APPEND_MAX_AGE_S = prev;
  }
});

test("logger do Baileys: repassa só as linhas fixas da fila offline, sem o nó bruto", () => {
  const seen: string[] = [];
  const target: Logger = { ...silentLogger, info: (m, f) => void seen.push(m + (f ? JSON.stringify(f) : "")), child: () => target };
  const bl = createBaileysLogger(target);
  bl.info("handled 3 offline messages/notifications");
  bl.info("offline preview received", '{"SEGREDO":1}');
  bl.info("qualquer outra coisa");
  bl.info({ creds: "SEGREDO" }, "handled 3 offline messages/notifications");
  assert.deepEqual(seen, ["[baileys] handled 3 offline messages/notifications", "[baileys] offline preview received"]);
});

// ---------------- canal duplo ponta a ponta (composition root real) ----------------

let clip: string;
before(async () => {
  clip = await makeVideo(await tempDir("sticker-append-"), "clip", { seconds: 3 });
});

/** Socket falso que respeita options.messageId, como o Baileys real. */
class Socket implements BaileysSocketLike {
  sent: Array<{ jid: string; content: AnyMessageContent; id: string }> = [];
  user = USER;
  async sendMessage(jid: string, content: AnyMessageContent, options?: MiscMessageGenerationOptions): Promise<WAMessage> {
    const id = options?.messageId ?? `X${this.sent.length}`;
    this.sent.push({ jid, content, id });
    return { key: { remoteJid: jid, id, fromMe: true }, message: {} } as WAMessage;
  }
  async readMessages(_k: WAMessageKey[]): Promise<void> {}
  async updateMediaMessage(m: WAMessage): Promise<WAMessage> {
    return m;
  }
}

async function dualChannelApp(dataDir?: string) {
  const d = await tempDir();
  const cfg = { ...loadConfig(), dataDir: dataDir ?? join(d, "data") };
  // Configuração do usuário: o próprio número conectado envia nos grupos e no chat pessoal.
  const bcfg: BaileysConfig = { groupJids: new Set([GROUP]), commandPrefix: ".sfig", allowFromMe: true, selfTest: true, authDir: join(d, "auth") };
  const sock = new Socket();
  const logs: Array<{ msg: string; f?: Record<string, unknown> }> = [];
  const logger: Logger = { ...silentLogger, info: (msg, f) => void logs.push({ msg, f }), child: () => logger };
  const syncState = new OfflineSyncState();
  const app = buildBaileysApp(cfg, bcfg, logger, sock, { syncState, download: async () => createReadStream(clip) });
  return { app, sock, logs, syncState, dataDir: cfg.dataDir };
}

const stickersTo = (sock: Socket, jid: string) => sock.sent.filter((s) => s.jid === jid && "sticker" in s.content).length;

test("canal duplo: o próprio número envia .sfig no grupo autorizado e no chat pessoal (append) → figurinha nos dois, sem eco", async () => {
  const { app, sock, logs, syncState } = await dualChannelApp();
  const groupMsg = video(GROUP, { fromMe: true, ts: nowSec(), caption: ".sfig 0-2" });
  const selfMsg = video(SELF_PN, { fromMe: true, ts: nowSec(), caption: ".sfig 0-2" });

  await app.onUpsert({ type: "append", messages: [groupMsg] });
  syncState.pendingNotificationsReceived = true;
  await app.onUpsert({ type: "notify", messages: [selfMsg] });

  assert.equal(stickersTo(sock, GROUP), 1, "figurinha no grupo autorizado");
  assert.equal(stickersTo(sock, SELF_PN), 1, "figurinha no chat 'Mensagem para você'");
  for (const s of sock.sent) assert.ok(s.jid === GROUP || s.jid === SELF_PN);

  // Diagnóstico: tipo do upsert, idade e estado da fila offline.
  const received = logs.filter((l) => /recebida/.test(l.msg));
  assert.equal(received.length, 2);
  assert.equal(received[0]!.f?.upsertType, "append");
  assert.equal(received[0]!.f?.pendingNotificationsReceived, false);
  assert.equal(typeof received[0]!.f?.ageSec, "number");
  assert.equal(received[1]!.f?.pendingNotificationsReceived, true);

  // Tudo o que o bot enviou volta como eco append/notify (fromMe): nada é reprocessado.
  const before = sock.sent.length;
  for (const s of [...sock.sent]) {
    const echo = video(s.jid, { fromMe: true, id: s.id, ts: nowSec() });
    await app.onUpsert({ type: "append", messages: [echo] });
    await app.onUpsert({ type: "notify", messages: [echo] });
  }
  assert.equal(sock.sent.length, before, "nenhuma resposta a ecos do próprio bot");
});

test("deduplicação: a mesma mensagem em notify e append vira um job só", async () => {
  const { app, sock } = await dualChannelApp();
  const m = video(GROUP, { ts: nowSec() });
  await app.onUpsert({ type: "notify", messages: [m] });
  await app.onUpsert({ type: "append", messages: [m] });
  await app.onUpsert({ type: "append", messages: [m] });
  assert.equal(stickersTo(sock, GROUP), 1);
});

test("deduplicação persistente: após reinício, pedido já registrado em jobs não é reprocessado", async () => {
  const first = await dualChannelApp();
  const m = video(SELF_PN, { fromMe: true, ts: nowSec() });
  await first.app.onUpsert({ type: "append", messages: [m] });
  assert.equal(stickersTo(first.sock, SELF_PN), 1);

  // "Reinício": app novo (memória vazia) sobre o mesmo DATA_DIR.
  const second = await dualChannelApp(first.dataDir);
  await second.app.onUpsert({ type: "append", messages: [m] });
  assert.equal(second.sock.sent.length, 0, "nada enviado de novo");
  assert.ok(second.logs.some((l) => l.f?.reason === "duplicate-job"));
});

test("FileJobRepository: findByInboundMessageId lê jobs do disco e acompanha novos e removidos", async () => {
  const dir = await tempDir();
  const a = new FileJobRepository(dir);
  const job = await a.create({ channel: "baileys", from: SELF_PN, inboundMessageId: "IN-1" });
  assert.equal((await a.findByInboundMessageId("IN-1"))?.id, job.id);
  const b = new FileJobRepository(dir);
  assert.equal((await b.findByInboundMessageId("IN-1"))?.id, job.id, "índice reconstruído do disco");
  assert.equal(await b.findByInboundMessageId("IN-2"), undefined);
  const j2 = await b.create({ channel: "baileys", from: SELF_PN, inboundMessageId: "IN-2" });
  assert.equal((await b.findByInboundMessageId("IN-2"))?.id, j2.id);
  assert.equal(await b.purgeOlderThan(-1), 2);
  assert.equal(await b.findByInboundMessageId("IN-1"), undefined);
});

test("StickerBot: vídeo sem o comando é ignorado com motivo registrado (sem conteúdo)", async () => {
  const logs: Array<{ msg: string; f?: Record<string, unknown> }> = [];
  const logger: Logger = { ...silentLogger, info: (msg, f) => void logs.push({ msg, f }), child: () => logger };
  const sent: string[] = [];
  const bot = new StickerBot({
    api: {
      sendText: async (c: string) => (sent.push(c), "t"),
      markRead: async () => {},
    } as never,
    channel: "baileys",
    composer: {} as never,
    delivery: {} as never,
    jobs: new FileJobRepository(await tempDir()),
    logger,
    commandPrefix: ".sfig",
    allowedChats: { has: (j) => j === GROUP },
  });
  const ev: InboundEvent = { kind: "video", from: OTHER_PN, chatId: GROUP, messageId: "V1", mediaId: "V1", mimeType: "video/mp4", caption: "olha isso" };
  await bot.handle(ev);
  assert.deepEqual(sent, []);
  const l = logs.find((x) => /sem o comando/.test(x.msg));
  assert.ok(l);
  assert.doesNotMatch(JSON.stringify(l), /olha isso/, "legenda não vai para o log");
  // Conversa não autorizada: nenhum log.
  await bot.handle({ ...ev, chatId: "120363999999999999@g.us", messageId: "V2" });
  assert.equal(logs.length, 1);
});
