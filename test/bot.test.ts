import { test, before } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { existsSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { StickerBot, MESSAGES } from "../src/bot/StickerBot.ts";
import { SoundStickerComposer } from "../src/media/SoundStickerComposer.ts";
import { StickerDeliveryService } from "../src/delivery/StickerDeliveryService.ts";
import { NativeSoundStickerProvider } from "../src/delivery/NativeSoundStickerProvider.ts";
import { SeparateStickerAndAudioProvider } from "../src/delivery/SeparateStickerAndAudioProvider.ts";
import { FileJobRepository } from "../src/storage/JobRepository.ts";
import type { ProcessingJob } from "../src/domain/types.ts";
import { FakeApi, makeVideo, tempDir } from "./helpers.ts";

let dir: string;
let withSound: string;
let mute: string;

before(async () => {
  dir = await tempDir();
  withSound = await makeVideo(dir, "som", { seconds: 4 });
  mute = await makeVideo(dir, "mudo", { seconds: 2, audio: "none" });
});

function setup() {
  const api = new FakeApi();
  const jobs = new FileJobRepository(join(dir, "data-" + Math.random().toString(36).slice(2)));
  const delivery = new StickerDeliveryService([new NativeSoundStickerProvider(), new SeparateStickerAndAudioProvider(api)]);
  const bot = new StickerBot({ api, jobs, delivery, composer: new SoundStickerComposer() });
  return { api, jobs, bot };
}

const video = (messageId: string, mediaId: string, caption?: string) => ({ kind: "video" as const, from: "5511988887777", messageId, mediaId, mimeType: "video/mp4", caption });

test("fluxo completo: vídeo → figurinha + nota de voz, job persistido com metadados separados", async () => {
  const { api, jobs, bot } = setup();
  api.mediaFiles.set("V1", withSound);
  const job = (await bot.handle(video("wamid.in1", "V1", "1"))) as ProcessingJob;

  assert.equal(job.status, "delivered");
  assert.deepEqual(job.history.map((h) => h.status), ["received", "downloading", "processing", "delivering", "delivered"]);
  assert.equal(job.segment?.startSec, 1);
  assert.equal(job.segment?.durationSec, 3);
  assert.equal(job.animation?.width, 512);
  assert.equal(job.audio?.channels, 1);
  assert.equal(job.delivery?.mode, "sticker_plus_voice_note");
  assert.equal(job.delivery?.providerId, "cloud-api/sticker+voice-note");

  const saved = await jobs.get(job.id);
  assert.equal(saved?.status, "delivered");
  assert.ok(existsSync(saved!.animation!.path) && existsSync(saved!.audio!.path));
  assert.equal(existsSync(join(jobs.workDir(job.id), "source.bin")), false, "vídeo original deve ser apagado");

  const m = api.methods();
  assert.ok(m.indexOf("sendSticker") < m.indexOf("sendAudio"));
  const texts = api.calls.filter((c) => c.method === "sendText").map((c) => c.args[1]);
  assert.deepEqual(texts, [MESSAGES.fallbackExplainer]);
  const reactions = api.calls.filter((c) => c.method === "sendReaction").map((c) => c.args[2]);
  assert.deepEqual(reactions, ["⏳", "✅"]);
});

test("explicação do modo alternativo aparece só uma vez por usuário", async () => {
  const { api, bot } = setup();
  api.mediaFiles.set("V1", withSound);
  await bot.handle(video("a", "V1"));
  await bot.handle(video("b", "V1"));
  const explainers = api.calls.filter((c) => c.method === "sendText" && c.args[1] === MESSAGES.fallbackExplainer);
  assert.equal(explainers.length, 1);
});

test("webhook repetido não gera figurinha duplicada", async () => {
  const { api, bot } = setup();
  api.mediaFiles.set("V1", withSound);
  await bot.handle(video("dup", "V1"));
  await bot.handle(video("dup", "V1"));
  assert.equal(api.calls.filter((c) => c.method === "sendSticker").length, 1);
});

test("vídeo sem som: só figurinha e aviso", async () => {
  const { api, bot } = setup();
  api.mediaFiles.set("M", mute);
  const job = (await bot.handle(video("m1", "M"))) as ProcessingJob;
  assert.equal(job.delivery?.mode, "sticker_only");
  assert.equal(api.methods().includes("sendAudio"), false);
  assert.ok(api.calls.some((c) => c.method === "sendText" && c.args[1] === MESSAGES.noSound));
});

test("duração reduzida pelo limite de tamanho: figurinha enviada sem mensagem extra", async () => {
  const api = new FakeApi();
  const jobs = new FileJobRepository(join(dir, "data-lim"));
  const delivery = new StickerDeliveryService([new NativeSoundStickerProvider(), new SeparateStickerAndAudioProvider(api)]);
  class LimitedComposer extends SoundStickerComposer {
    override async compose(...args: Parameters<SoundStickerComposer["compose"]>) {
      const pkg = await super.compose(...args);
      return { ...pkg, segment: { ...pkg.segment, limitedBy: { reason: "size" as const, requestedDurationSec: 10 } } };
    }
  }
  const bot = new StickerBot({ api, jobs, delivery, composer: new LimitedComposer() });
  api.mediaFiles.set("V1", withSound);
  const job = (await bot.handle(video("lim1", "V1"))) as ProcessingJob;
  assert.equal(job.status, "delivered");
  assert.equal(api.calls.filter((c) => c.method === "sendSticker").length, 1);
  const texts = api.calls.filter((c) => c.method === "sendText").map((c) => String(c.args[1]));
  assert.deepEqual(texts, [MESSAGES.fallbackExplainer], "nenhum aviso de duração");
});

test("arquivo inválido: job failed, reação ❌ e mensagem amigável", async () => {
  const { api, bot } = setup();
  const bad = join(dir, "bad.mp4");
  await writeFile(bad, "lixo");
  api.mediaFiles.set("BAD", bad);
  const job = (await bot.handle(video("x1", "BAD"))) as ProcessingJob;
  assert.equal(job.status, "failed");
  assert.equal(job.error?.code, "PROBE_FAILED");
  assert.ok(api.calls.some((c) => c.method === "sendReaction" && c.args[2] === "❌"));
  assert.ok(api.calls.some((c) => c.method === "sendText" && /MP4 ou GIF/.test(String(c.args[1]))));
});

test("texto recebe ajuda; outros tipos recebem orientação", async () => {
  const { api, bot } = setup();
  await bot.handle({ kind: "text", from: "55", messageId: "t1", body: "oi" });
  await bot.handle({ kind: "other", from: "55", messageId: "o1", type: "image" });
  const texts = api.calls.filter((c) => c.method === "sendText").map((c) => c.args[1]);
  assert.deepEqual(texts, [MESSAGES.help, MESSAGES.onlyVideo]);
});

test("webhook de status atualiza a mensagem enviada no job", async () => {
  const { api, jobs, bot } = setup();
  api.mediaFiles.set("V1", withSound);
  const job = (await bot.handle(video("s1", "V1"))) as ProcessingJob;
  const stickerMsg = job.delivery!.messages[0]!.messageId;
  await bot.handle({ kind: "status", messageId: stickerMsg, status: "delivered", recipient: "55", timestamp: "1700000000" });
  const saved = await jobs.get(job.id);
  assert.equal(saved?.delivery?.messages[0]?.status, "delivered");
});
