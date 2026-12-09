import { test, before } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import type { WAMessage } from "baileys";
import { StickerBot } from "../src/bot/StickerBot.ts";
import { SoundStickerComposer } from "../src/media/SoundStickerComposer.ts";
import { StickerDeliveryService } from "../src/delivery/StickerDeliveryService.ts";
import { NativeSoundStickerProvider } from "../src/delivery/NativeSoundStickerProvider.ts";
import { SeparateStickerAndAudioProvider } from "../src/delivery/SeparateStickerAndAudioProvider.ts";
import { FileJobRepository } from "../src/storage/JobRepository.ts";
import { hdParentId, toInboundEvent } from "../src/baileys/inbound.ts";
import type { ProcessingJob } from "../src/domain/types.ts";
import { FakeApi, makeVideo, tempDir } from "./helpers.ts";

const GROUP = "120363000000000001@g.us";
let dir: string;
let clip: string;

before(async () => {
  dir = await tempDir();
  clip = await makeVideo(dir, "hd", { seconds: 2 });
});

function setup() {
  const api = new FakeApi();
  api.mediaFiles.set("SD", clip);
  api.mediaFiles.set("HD", clip);
  const jobs = new FileJobRepository(join(dir, "data-" + Math.random().toString(36).slice(2)));
  const delivery = new StickerDeliveryService([new NativeSoundStickerProvider(), new SeparateStickerAndAudioProvider(api)]);
  const bot = new StickerBot({ api, jobs, delivery, composer: new SoundStickerComposer() });
  return { api, jobs, bot };
}

const normal = { kind: "video" as const, from: "5511988887777", messageId: "normal", mediaId: "SD", mimeType: "video/mp4", caption: "x" };
const hd = { ...normal, messageId: "hd", mediaId: "HD", hdOf: "normal" };
const stickers = (api: FakeApi) => api.calls.filter((c) => c.method === "sendSticker").length;
const reactionsOn = (api: FakeApi) => api.calls.filter((c) => c.method === "sendReaction").map((c) => `${c.args[1]}:${c.args[2]}`);

test("inbound: reconhece a cópia HD (HD_VIDEO_DUAL_UPLOAD) e aponta para a mensagem normal", () => {
  const msg = {
    key: { id: "hd1", remoteJid: GROUP, participant: "1@s.whatsapp.net" },
    message: {
      associatedChildMessage: {
        message: {
          videoMessage: { mimetype: "video/mp4", caption: ".sfig", fileLength: 10 },
          messageContextInfo: { messageAssociation: { associationType: 5, parentMessageKey: { id: "sd1" } } },
        },
      },
    },
  } as unknown as WAMessage;
  assert.equal(hdParentId(msg), "sd1");
  const r = toInboundEvent(msg, "notify", { allowedGroups: new Set([GROUP]), allowFromMe: false });
  assert.ok(r.ok && r.event.kind === "video" && r.event.hdOf === "sd1");
  // Vídeo comum: sem hdOf. Outra associação (álbum) não conta como HD.
  const plain = { key: msg.key, message: { videoMessage: { mimetype: "video/mp4", caption: ".sfig" } } } as unknown as WAMessage;
  assert.equal(hdParentId(plain), undefined);
  const album = structuredClone(msg) as any;
  album.message.associatedChildMessage.message.messageContextInfo.messageAssociation.associationType = 1;
  assert.equal(hdParentId(album as WAMessage), undefined);
});

test("só vídeo normal: figurinha normal", async () => {
  const { api, bot } = setup();
  const job = (await bot.handle(normal)) as ProcessingJob;
  assert.equal(job.status, "delivered");
  assert.equal(stickers(api), 1);
});

test("normal e HD juntos: a normal é cancelada antes do envio; sai UMA figurinha, da HD, respondendo na mensagem normal", async () => {
  const { api, bot } = setup();
  const pNormal = bot.handle(normal);
  const pHd = bot.handle(hd);
  const [jn, jh] = (await Promise.all([pNormal, pHd])) as ProcessingJob[];
  assert.equal(jn!.status, "superseded");
  assert.equal(jh!.status, "delivered");
  assert.equal(jh!.source.mediaId, "HD");
  assert.equal(stickers(api), 1);
  assert.ok(reactionsOn(api).every((r) => r.startsWith("normal:")), `reações: ${reactionsOn(api)}`);
  assert.ok(reactionsOn(api).includes("normal:✅"));
  assert.ok(!reactionsOn(api).some((r) => r.endsWith("❌")), "cancelamento não é erro");
  assert.equal(api.calls.filter((c) => c.method === "sendText").length <= 1, true, "nenhuma mensagem de erro");
});

test("HD chega primeiro: a normal que chegar depois é ignorada", async () => {
  const { api, bot } = setup();
  await bot.handle(hd);
  assert.equal(await bot.handle(normal), undefined);
  assert.equal(stickers(api), 1);
});

test("HD chega depois da figurinha normal enviada: HD ignorada (sem duplicar)", async () => {
  const { api, bot } = setup();
  await bot.handle(normal);
  assert.equal(await bot.handle(hd), undefined);
  assert.equal(stickers(api), 1);
});

test("HD acima do limite de download: ignorada, vale a normal", async () => {
  const { api, bot } = setup();
  const pNormal = bot.handle(normal);
  assert.equal(await bot.handle({ ...hd, fileSize: 50 * 1024 * 1024 }), undefined);
  assert.equal(((await pNormal) as ProcessingJob).status, "delivered");
  assert.equal(stickers(api), 1);
});

test("inbound: marcação HD direto na mensagem (sem envelope) também é reconhecida; duração e resolução vão no evento", () => {
  const msg = {
    key: { id: "hd2", remoteJid: GROUP, participant: "1@s.whatsapp.net" },
    message: {
      videoMessage: { mimetype: "video/mp4", caption: ".sfig", seconds: 6, width: 720, height: 720 },
      messageContextInfo: { messageAssociation: { associationType: 5, parentMessageKey: { id: "sd2" } } },
    },
  } as unknown as WAMessage;
  assert.equal(hdParentId(msg), "sd2");
  const r = toInboundEvent(msg, "notify", { allowedGroups: new Set([GROUP]), allowFromMe: false });
  assert.ok(r.ok && r.event.kind === "video");
  if (!r.ok || r.event.kind !== "video") return;
  assert.equal(r.event.durationSec, 6);
  assert.equal(r.event.width, 720);
});

// Sem a marcação do protocolo: pareamento por chat, autor, legenda e duração com resolução diferente.
const sdShape = { ...normal, durationSec: 6, width: 368, height: 368 };
const hdShape = { ...normal, messageId: "hd-shape", mediaId: "HD", durationSec: 6, width: 720, height: 720 };

test("sem marcação: normal (368) e depois HD (720) → uma figurinha, da HD", async () => {
  const { api, bot } = setup();
  const [jn, jh] = (await Promise.all([bot.handle(sdShape), bot.handle(hdShape)])) as ProcessingJob[];
  assert.equal(jn!.status, "superseded");
  assert.equal(jh!.status, "delivered");
  assert.equal(stickers(api), 1);
  assert.ok(reactionsOn(api).includes("normal:✅"));
});

test("sem marcação: HD primeiro e normal depois → normal ignorada", async () => {
  const { api, bot } = setup();
  await bot.handle({ ...hdShape, messageId: "first-hd" });
  assert.equal(await bot.handle({ ...sdShape, messageId: "late-sd" }), undefined);
  assert.equal(stickers(api), 1);
});

test("sem marcação: mesmo vídeo duas vezes na MESMA resolução → são pedidos independentes", async () => {
  const { api, bot } = setup();
  await bot.handle({ ...sdShape, messageId: "a1" });
  await bot.handle({ ...sdShape, messageId: "a2" });
  assert.equal(stickers(api), 2);
});

test("sem marcação: legenda ou duração diferente não pareia", async () => {
  const { api, bot } = setup();
  await bot.handle({ ...sdShape, messageId: "b1" });
  await bot.handle({ ...hdShape, messageId: "b2", caption: "outra" });
  await bot.handle({ ...hdShape, messageId: "b3", durationSec: 7 });
  assert.equal(stickers(api), 3);
});

test("cancelamento: o ffmpeg em andamento é encerrado na hora (MediaCancelledError)", async () => {
  const { ffmpeg, MediaCancelledError } = await import("../src/media/ffmpeg.ts");
  const ac = new AbortController();
  const t0 = Date.now();
  // 10 min de vídeo sintético: sem cancelamento levaria muito mais que 3 s.
  const run = ffmpeg(["-f", "lavfi", "-i", "testsrc2=size=1280x720:rate=30:duration=600", "-f", "null", "-"], 60_000, ac.signal);
  setTimeout(() => ac.abort(), 300);
  await assert.rejects(run, (e: unknown) => e instanceof MediaCancelledError);
  assert.ok(Date.now() - t0 < 3000, `demorou ${Date.now() - t0} ms`);
  // Sinal já cancelado: nem inicia.
  await assert.rejects(ffmpeg(["-version"], 5000, ac.signal), (e: unknown) => e instanceof MediaCancelledError);
});

test("cancelamento: AnimationProcessor para e não deixa arquivos temporários", async () => {
  const { AnimationProcessor } = await import("../src/media/AnimationProcessor.ts");
  const { MediaCancelledError } = await import("../src/media/ffmpeg.ts");
  const { readdir } = await import("node:fs/promises");
  const work = join(dir, "cancel");
  await (await import("node:fs/promises")).mkdir(work, { recursive: true });
  const ac = new AbortController();
  ac.abort();
  const seg = { startSec: 0, durationSec: 2, sourceDurationSec: 2, origin: "auto" as const };
  await assert.rejects(new AnimationProcessor().process(clip, seg, join(work, "out.webp"), null, undefined, ac.signal), (e: unknown) => e instanceof MediaCancelledError);
  assert.deepEqual(await readdir(work), []);
});
