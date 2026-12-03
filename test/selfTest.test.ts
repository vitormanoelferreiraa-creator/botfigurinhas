import { test, before } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { createReadStream } from "node:fs";
import type { AnyMessageContent, MiscMessageGenerationOptions, WAMessage, WAMessageKey } from "baileys";
import { toInboundEvent, type InboundFilter } from "../src/baileys/inbound.ts";
import { BaileysChat, DestinationNotAllowedError, type BaileysSocketLike } from "../src/baileys/BaileysChat.ts";
import { BaileysStickerAndAudioProvider } from "../src/baileys/BaileysStickerAndAudioProvider.ts";
import { ChatAllowlist, selfChatJids } from "../src/baileys/selfChat.ts";
import { buildBaileysApp } from "../src/baileys/app.ts";
import { loadBaileysConfig, loadConfig, type BaileysConfig } from "../src/config.ts";
import { StickerBot } from "../src/bot/StickerBot.ts";
import { SoundStickerComposer } from "../src/media/SoundStickerComposer.ts";
import { StickerDeliveryService } from "../src/delivery/StickerDeliveryService.ts";
import { NativeSoundStickerProvider } from "../src/delivery/NativeSoundStickerProvider.ts";
import { FileJobRepository } from "../src/storage/JobRepository.ts";
import type { ProcessingJob } from "../src/domain/types.ts";
import { silentLogger } from "../src/util/logger.ts";
import { makeVideo, tempDir } from "./helpers.ts";

const GROUP = "120363000000000001@g.us";
const SELF_PN = "5534900000000@s.whatsapp.net";
const SELF_LID = "111222333444555@lid";
const USER = { id: "5534900000000:7@s.whatsapp.net", lid: "111222333444555:7@lid" };
const OTHER_PN = "5511988887777@s.whatsapp.net";

let dir: string;
let clip: string;
before(async () => {
  dir = await tempDir("sticker-selftest-");
  clip = await makeVideo(dir, "self", { seconds: 4 });
});

class FakeSocket implements BaileysSocketLike {
  sent: Array<{ jid: string; content: AnyMessageContent; options?: MiscMessageGenerationOptions; id: string }> = [];
  user = USER;
  private n = 0;
  async sendMessage(jid: string, content: AnyMessageContent, options?: MiscMessageGenerationOptions): Promise<WAMessage> {
    const id = `BOT${++this.n}`;
    this.sent.push({ jid, content, options, id });
    return { key: { remoteJid: jid, id, fromMe: true }, message: {} } as WAMessage;
  }
  async readMessages(_k: WAMessageKey[]): Promise<void> {}
  async updateMediaMessage(m: WAMessage): Promise<WAMessage> {
    return m;
  }
}

const allow = (selfTest: boolean) => new ChatAllowlist(new Set([GROUP]), { selfTest, user: () => USER });
const filterFor = (selfTest: boolean, extra: Partial<InboundFilter> = {}): InboundFilter => {
  const a = allow(selfTest);
  return { allowedGroups: a.groups, allowFromMe: false, ...(selfTest ? { selfChat: a } : {}), ...extra };
};
let seq = 0;
const selfVideo = (caption: string, remoteJid = SELF_PN, fromMe = true): WAMessage =>
  ({ key: { remoteJid, id: `ME${++seq}`, fromMe }, message: { videoMessage: { caption, mimetype: "video/mp4", fileLength: 1000 } } }) as WAMessage;

// ---------------- identidade e lista ----------------

test("selfChatJids: telefone e LID do número conectado, sem o sufixo de aparelho", () => {
  assert.deepEqual([...selfChatJids(USER)].sort(), [SELF_LID, SELF_PN].sort());
  assert.equal(selfChatJids(null).size, 0);
});

test("ChatAllowlist: chat próprio só com o modo de teste; outras conversas diretas nunca", () => {
  const on = allow(true);
  const off = allow(false);
  assert.ok(on.has(GROUP) && off.has(GROUP));
  assert.ok(on.has(SELF_PN) && on.has(SELF_LID) && on.has("5534900000000:7@s.whatsapp.net"));
  assert.ok(!off.has(SELF_PN) && !off.has(SELF_LID));
  assert.ok(!on.has(OTHER_PN) && !on.has("120363999999999999@g.us"));
  // Antes de conectar (sem identidade) nada além dos grupos.
  assert.ok(!new ChatAllowlist(new Set([GROUP]), { selfTest: true, user: () => null }).has(SELF_PN));
});

// ---------------- filtro de entrada ----------------

test("inbound: vídeo no chat próprio vira evento só com BAILEYS_SELF_TEST; remetente identificado", () => {
  const msg = selfVideo(".sfig 1-3");
  assert.deepEqual(toInboundEvent(msg, "notify", filterFor(false)), { ok: false, reason: "chat-not-allowed" });
  const r = toInboundEvent(msg, "notify", filterFor(true));
  assert.ok(r.ok);
  assert.equal(r.event.kind, "video");
  assert.equal(r.event.chatId, SELF_PN);
  assert.equal(r.event.from, SELF_PN, "remetente = JID de telefone do número conectado");
  // Forma LID do chat próprio também é reconhecida.
  assert.ok(toInboundEvent(selfVideo(".sfig", SELF_LID), "notify", filterFor(true)).ok);
});

test("inbound: modo de teste não abre conversas de terceiros nem muda a regra dos grupos", () => {
  const f = filterFor(true);
  assert.deepEqual(toInboundEvent(selfVideo(".sfig", OTHER_PN), "notify", f), { ok: false, reason: "chat-not-allowed" });
  assert.deepEqual(toInboundEvent(selfVideo(".sfig", OTHER_PN, false), "notify", f), { ok: false, reason: "chat-not-allowed" });
  // No chat próprio, mensagem que não é do próprio número é recusada.
  assert.deepEqual(toInboundEvent(selfVideo(".sfig", SELF_PN, false), "notify", f), { ok: false, reason: "chat-not-allowed" });
  // Nos grupos, mensagens do próprio número continuam dependendo de BAILEYS_ALLOW_FROM_ME.
  const groupMine = { key: { remoteJid: GROUP, id: "G1", fromMe: true }, message: { videoMessage: { caption: ".sfig" } } } as WAMessage;
  assert.deepEqual(toInboundEvent(groupMine, "notify", f), { ok: false, reason: "from-me" });
});

test("inbound: eco de mensagem enviada pelo bot é descartado (chat próprio e grupos)", () => {
  const sent = new Set(["BOT1"]);
  const f = filterFor(true, { allowFromMe: true, isOwnEcho: (id) => sent.has(id) });
  const echo = { ...selfVideo(".sfig"), key: { remoteJid: SELF_PN, id: "BOT1", fromMe: true } } as WAMessage;
  assert.deepEqual(toInboundEvent(echo, "notify", f), { ok: false, reason: "own-echo" });
  const groupEcho = { ...echo, key: { remoteJid: GROUP, id: "BOT1", fromMe: true } } as WAMessage;
  assert.deepEqual(toInboundEvent(groupEcho, "notify", f), { ok: false, reason: "own-echo" });
  // Ecos em "append" RECENTE (como o Baileys emite o que o próprio bot envia) também não passam.
  const fresh = { messageTimestamp: Math.floor(Date.now() / 1000) };
  assert.deepEqual(toInboundEvent({ ...echo, ...fresh } as WAMessage, "append", f), { ok: false, reason: "own-echo" });
  assert.deepEqual(toInboundEvent({ ...groupEcho, ...fresh } as WAMessage, "append", f), { ok: false, reason: "own-echo" });
});

// ---------------- envio ----------------

test("chat: envio ao chat próprio só com o modo de teste; ids enviados ficam registrados", async () => {
  const sock = new FakeSocket();
  const off = new BaileysChat(sock, { allowedChats: allow(false) });
  await assert.rejects(off.sendText(SELF_PN, "x"), DestinationNotAllowedError);
  const on = new BaileysChat(sock, { allowedChats: allow(true) });
  const id = await on.sendText(SELF_PN, "x");
  assert.ok(on.sentByBot(id));
  assert.ok(!on.sentByBot("ME1"));
  await assert.rejects(on.sendText(OTHER_PN, "x"), DestinationNotAllowedError);
});

// ---------------- ponta a ponta ----------------

test("ponta a ponta: vídeo no chat próprio → mesmo pipeline, figurinha e relatório no mesmo chat, sem loop", async () => {
  const sock = new FakeSocket();
  const allowlist = allow(true);
  const chat = new BaileysChat(sock, { allowedChats: allowlist, download: async () => createReadStream(clip) });
  const bot = new StickerBot({
    api: chat,
    channel: "baileys",
    composer: new SoundStickerComposer(),
    delivery: new StickerDeliveryService([new NativeSoundStickerProvider(), new BaileysStickerAndAudioProvider(chat)]),
    jobs: new FileJobRepository(join(dir, "data-e2e")),
    commandPrefix: ".sfig",
    allowedChats: allowlist,
    testChats: { has: (j) => allowlist.isSelfChat(j) },
  });
  const filter = filterFor(true, { isOwnEcho: (id) => chat.sentByBot(id) });
  const jobs: ProcessingJob[] = [];
  const receive = async (msg: WAMessage) => {
    const r = toInboundEvent(msg, "notify", filter);
    if (!r.ok) return r.reason;
    chat.remember(msg);
    const job = await bot.handle(r.event);
    if (job) jobs.push(job);
    return "ok";
  };

  const original = selfVideo(".sfig 0-3");
  assert.equal(await receive(original), "ok");
  assert.equal(jobs.length, 1);
  const job = jobs[0]!;
  assert.equal(job.status, "delivered", JSON.stringify(job.error));
  assert.equal(job.source.from, SELF_PN);
  assert.equal(job.source.chatId, SELF_PN);
  assert.equal(job.segment?.durationSec, 3);
  for (const s of sock.sent) assert.equal(s.jid, SELF_PN, "tudo volta para o chat próprio");
  const texts = sock.sent.filter((s) => "text" in s.content).map((s) => (s.content as { text: string }).text);
  const report = texts.find((t) => t.startsWith("🧪"));
  assert.ok(report, "relatório de teste enviado");
  assert.match(report, /Trecho: 0–3 s/);
  assert.match(report, /diferença para a animação \d+ ms/);
  for (const t of texts) assert.ok(!t.startsWith(".sfig"), "resposta do bot nunca começa com o comando");

  // Loop: tudo o que o bot enviou volta como eco "notify" — nada é reprocessado.
  const before = sock.sent.length;
  for (const s of [...sock.sent]) {
    const echo = { key: { remoteJid: SELF_PN, id: s.id, fromMe: true }, message: { videoMessage: { caption: ".sfig" } } } as WAMessage;
    assert.equal(await receive(echo), "own-echo");
  }
  // Mesmo vídeo entregue de novo (reenvio do WhatsApp): não duplica.
  await receive(original);
  assert.equal(jobs.length, 1);
  assert.equal(sock.sent.length, before);
});

test("app Baileys: '.sfig' no chat próprio responde lá com o modo ligado; desligado, nada é enviado", async () => {
  for (const selfTest of [true, false]) {
    const sock = new FakeSocket();
    const d = await tempDir();
    const cfg = { ...loadConfig(), dataDir: join(d, "data") };
    const bcfg: BaileysConfig = { groupJids: new Set([GROUP]), commandPrefix: ".sfig", allowFromMe: false, authDir: join(d, "auth"), selfTest };
    const app = buildBaileysApp(cfg, bcfg, silentLogger, sock);
    const help = { key: { remoteJid: SELF_PN, id: `H${selfTest}`, fromMe: true }, message: { conversation: ".sfig" } } as WAMessage;
    await app.onUpsert({ type: "notify", messages: [help] });
    assert.deepEqual(sock.sent.map((s) => s.jid), selfTest ? [SELF_PN] : []);
    // O eco da própria resposta não gera nova resposta.
    if (selfTest) {
      const echo = { key: { remoteJid: SELF_PN, id: sock.sent[0]!.id, fromMe: true }, message: { conversation: ".sfig" } } as WAMessage;
      await app.onUpsert({ type: "notify", messages: [echo] });
      assert.equal(sock.sent.length, 1);
    }
  }
});

test("config: BAILEYS_SELF_TEST desligado por padrão", () => {
  const prev = process.env.BAILEYS_SELF_TEST;
  try {
    delete process.env.BAILEYS_SELF_TEST;
    assert.equal(loadBaileysConfig("./data").selfTest, false);
    process.env.BAILEYS_SELF_TEST = "1";
    assert.equal(loadBaileysConfig("./data").selfTest, true);
  } finally {
    if (prev === undefined) delete process.env.BAILEYS_SELF_TEST;
    else process.env.BAILEYS_SELF_TEST = prev;
  }
});
