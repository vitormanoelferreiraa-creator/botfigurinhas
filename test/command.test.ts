import { test, before } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { parseCommand } from "../src/bot/command.ts";
import { StickerBot, MESSAGES } from "../src/bot/StickerBot.ts";
import type { InboundEvent } from "../src/bot/events.ts";
import { SoundStickerComposer } from "../src/media/SoundStickerComposer.ts";
import { StickerDeliveryService } from "../src/delivery/StickerDeliveryService.ts";
import { NativeSoundStickerProvider } from "../src/delivery/NativeSoundStickerProvider.ts";
import { SeparateStickerAndAudioProvider } from "../src/delivery/SeparateStickerAndAudioProvider.ts";
import { FileJobRepository } from "../src/storage/JobRepository.ts";
import type { ProcessingJob } from "../src/domain/types.ts";
import { FakeApi, makeVideo, tempDir } from "./helpers.ts";

// ---------- parseCommand ----------

test("comando: reconhece .sfig sozinho e com argumentos", () => {
  assert.deepEqual(parseCommand(".sfig", ".sfig"), { matched: true, args: "" });
  assert.deepEqual(parseCommand(".sfig 2-6", ".sfig"), { matched: true, args: "2-6" });
  assert.deepEqual(parseCommand(".sfig   1:05  ", ".sfig"), { matched: true, args: "1:05" });
  assert.deepEqual(parseCommand(".sfig\n3", ".sfig"), { matched: true, args: "3" });
  assert.deepEqual(parseCommand(".sfig\tde 2 até 4", ".sfig"), { matched: true, args: "de 2 até 4" });
});

test("comando: não diferencia maiúsculas e tolera espaço inicial", () => {
  assert.equal(parseCommand(".SFIG", ".sfig").matched, true);
  assert.equal(parseCommand(".SFig 3", ".sfig").matched, true);
  assert.equal(parseCommand("   .sfig 3", ".sfig").matched, true);
});

test("comando: rejeita variações que não são o comando", () => {
  for (const text of [undefined, "", "   ", "sfig", "sfig 2", ".sfigura", ".sfig2-6", "olha .sfig", "figurinha .sfig 2", ". sfig", ",sfig"]) {
    assert.equal(parseCommand(text, ".sfig").matched, false, `não deveria reconhecer: ${JSON.stringify(text)}`);
  }
});

test("comando: comando vazio nunca reconhece", () => {
  assert.equal(parseCommand(".sfig", "").matched, false);
});

// ---------- StickerBot em modo comando (grupo) ----------

const GROUP = "120363000000000001@g.us";
const OTHER_GROUP = "120363999999999999@g.us";
const SENDER = "5511988887777@s.whatsapp.net";

let dir: string;
let clip: string;

before(async () => {
  dir = await tempDir();
  clip = await makeVideo(dir, "clip", { seconds: 4 });
});

function groupBot(opts: { allowedChats?: string[] } = {}) {
  const api = new FakeApi();
  api.mediaFiles.set("MSG-REF", clip);
  const jobs = new FileJobRepository(join(dir, "data-" + Math.random().toString(36).slice(2)));
  const delivery = new StickerDeliveryService([new NativeSoundStickerProvider(), new SeparateStickerAndAudioProvider(api)]);
  const bot = new StickerBot({
    api,
    channel: "baileys",
    composer: new SoundStickerComposer(),
    delivery,
    jobs,
    commandPrefix: ".sfig",
    allowedChats: new Set(opts.allowedChats ?? [GROUP]),
  });
  return { api, bot, jobs };
}

let seq = 0;
const video = (caption: string | undefined, chatId = GROUP): InboundEvent => ({
  kind: "video", from: SENDER, chatId, messageId: `m${++seq}`, mediaId: "MSG-REF", mimeType: "video/mp4", caption,
});
const text = (body: string, chatId = GROUP): InboundEvent => ({ kind: "text", from: SENDER, chatId, messageId: `t${++seq}`, body });

test("grupo: vídeo SEM .sfig é ignorado em silêncio (nem leitura, nem download)", async () => {
  const { api, bot } = groupBot();
  for (const caption of [undefined, "", "olha isso kkkk", "3", "2-6", "sfig", ".sfigura"]) {
    assert.equal(await bot.handle(video(caption)), undefined);
  }
  assert.deepEqual(api.calls, []);
});

test("grupo: vídeo COM .sfig gera figurinha + áudio respondendo no próprio grupo", async () => {
  const { api, bot, jobs } = groupBot();
  const ev = video(".sfig 1-3");
  const job = (await bot.handle(ev)) as ProcessingJob;

  assert.equal(job.status, "delivered");
  assert.equal(job.source.channel, "baileys");
  assert.equal(job.source.from, SENDER);
  assert.equal(job.source.chatId, GROUP);
  assert.equal(job.source.caption, ".sfig 1-3");
  // Trecho vem dos argumentos do comando.
  assert.equal(job.segment?.startSec, 1);
  assert.equal(job.segment?.durationSec, 2);
  assert.equal(job.delivery?.mode, "sticker_plus_voice_note");

  // Toda saída vai para o grupo, nunca para o remetente direto.
  const outbound = api.calls.filter((c) => ["sendSticker", "sendAudio", "sendText", "sendReaction"].includes(c.method));
  assert.ok(outbound.length >= 4);
  for (const c of outbound) assert.equal(c.args[0], GROUP, `${c.method} foi para ${String(c.args[0])}`);
  const sticker = api.calls.find((c) => c.method === "sendSticker")!;
  assert.deepEqual(sticker.args[2], { replyTo: ev.messageId });
  assert.equal((await jobs.get(job.id))?.source.chatId, GROUP);
});

test("grupo: .sfig sem argumentos usa o trecho padrão", async () => {
  const { bot } = groupBot();
  const job = (await bot.handle(video(".SFIG"))) as ProcessingJob;
  assert.equal(job.segment?.startSec, 0);
  assert.equal(job.segment?.origin, "auto");
});

test("grupo: '.sfig' em texto responde a ajuda no grupo; outros textos são ignorados", async () => {
  const { api, bot } = groupBot();
  await bot.handle(text("bom dia"));
  await bot.handle(text("como faz figurinha?"));
  assert.equal(api.calls.length, 0);

  const ev = text(".sfig");
  await bot.handle(ev);
  const sends = api.calls.filter((c) => c.method === "sendText");
  assert.equal(sends.length, 1);
  assert.equal(sends[0]!.args[0], GROUP);
  assert.match(String(sends[0]!.args[1]), /legenda `\.sfig`/);
  assert.doesNotMatch(String(sends[0]!.args[1]), /\{cmd\}/);
  assert.deepEqual(sends[0]!.args[2], { replyTo: ev.messageId });
});

test("grupo: outros tipos de mensagem são ignorados", async () => {
  const { api, bot } = groupBot();
  await bot.handle({ kind: "other", from: SENDER, chatId: GROUP, messageId: "o1", type: "imageMessage" });
  assert.deepEqual(api.calls, []);
});

test("grupo não autorizado: descartado antes de qualquer download ou resposta", async () => {
  const { api, bot } = groupBot();
  assert.equal(await bot.handle(video(".sfig 1", OTHER_GROUP)), undefined);
  assert.equal(await bot.handle(text(".sfig", OTHER_GROUP)), undefined);
  // Sem chatId, a conversa é o próprio remetente — também não autorizada.
  assert.equal(await bot.handle({ kind: "video", from: SENDER, messageId: "dm1", mediaId: "MSG-REF", mimeType: "video/mp4", caption: ".sfig" }), undefined);
  assert.deepEqual(api.calls, []);
});

test("grupo: explicação do modo alternativo só uma vez por grupo", async () => {
  const { api, bot } = groupBot();
  await bot.handle(video(".sfig"));
  await bot.handle(video(".sfig 1"));
  const explainers = api.calls.filter((c) => c.method === "sendText" && c.args[1] === MESSAGES.fallbackExplainer);
  assert.equal(explainers.length, 1);
  assert.equal(explainers[0]!.args[0], GROUP);
});

test("grupo: mesma mensagem repetida não gera figurinha duplicada", async () => {
  const { api, bot } = groupBot();
  const ev = video(".sfig");
  await bot.handle(ev);
  await bot.handle(ev);
  assert.equal(api.calls.filter((c) => c.method === "sendSticker").length, 1);
});
