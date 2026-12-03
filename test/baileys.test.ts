import { test, before } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { createReadStream } from "node:fs";
import { writeFile } from "node:fs/promises";
import type { AnyMessageContent, MiscMessageGenerationOptions, WAMessage, WAMessageKey } from "baileys";
import { toInboundEvent, type InboundFilter } from "../src/baileys/inbound.ts";
import { BaileysChat, DestinationNotAllowedError, type BaileysSocketLike, type MediaDownloader } from "../src/baileys/BaileysChat.ts";
import { BaileysStickerAndAudioProvider } from "../src/baileys/BaileysStickerAndAudioProvider.ts";
import { createBaileysLogger } from "../src/baileys/logger.ts";
import { StickerBot } from "../src/bot/StickerBot.ts";
import { SoundStickerComposer } from "../src/media/SoundStickerComposer.ts";
import { StickerDeliveryService } from "../src/delivery/StickerDeliveryService.ts";
import { NativeSoundStickerProvider } from "../src/delivery/NativeSoundStickerProvider.ts";
import { FileJobRepository } from "../src/storage/JobRepository.ts";
import { StickerError, type AudioMetadata, type ProcessingJob, type SoundStickerPackage } from "../src/domain/types.ts";
import type { Logger } from "../src/util/logger.ts";
import { makeVideo, tempDir } from "./helpers.ts";

const GROUP = "120363000000000001@g.us";
const OTHER_GROUP = "120363999999999999@g.us";
const SENDER_PN = "5511988887777@s.whatsapp.net";
const SENDER_LID = "123456789012345@lid";
const filter: InboundFilter = { allowedGroups: new Set([GROUP]), allowFromMe: false };

let seq = 0;
function waMsg(message: WAMessage["message"], key: Partial<WAMessageKey> = {}): WAMessage {
  return {
    key: { remoteJid: GROUP, id: `IN${++seq}`, fromMe: false, participant: SENDER_LID, participantAlt: SENDER_PN, ...key },
    message,
  } as WAMessage;
}
const videoMsg = (caption?: string, extra: Record<string, unknown> = {}) =>
  waMsg({ videoMessage: { caption, mimetype: "video/mp4", fileLength: 1000, ...extra } });

// ---------------- inbound ----------------

test("inbound: vídeo no grupo autorizado vira evento com remetente, grupo e mídia", () => {
  const msg = videoMsg(".sfig 2-6");
  const r = toInboundEvent(msg, "notify", filter);
  assert.ok(r.ok);
  assert.deepEqual(r.event, {
    kind: "video", from: SENDER_PN, chatId: GROUP, messageId: msg.key.id, mediaId: msg.key.id,
    mimeType: "video/mp4", caption: ".sfig 2-6", fileSize: 1000,
  });
});

test("inbound: grupo é validado ANTES de ler o conteúdo", () => {
  const booby = {
    get videoMessage(): never {
      throw new Error("conteúdo lido antes de validar o grupo!");
    },
  } as unknown as WAMessage["message"];
  assert.deepEqual(toInboundEvent(waMsg(booby, { remoteJid: OTHER_GROUP }), "notify", filter), { ok: false, reason: "chat-not-allowed" });
});

test("inbound: rejeita outros grupos, conversas diretas, status e jid vazio", () => {
  for (const remoteJid of [OTHER_GROUP, SENDER_PN, "status@broadcast", ""]) {
    const msg = videoMsg(".sfig");
    msg.key.remoteJid = remoteJid;
    assert.deepEqual(toInboundEvent(msg, "notify", filter), { ok: false, reason: "chat-not-allowed" });
  }
  // Conversa direta não passa nem se for colocada por engano na lista.
  const dm = videoMsg(".sfig");
  dm.key.remoteJid = SENDER_PN;
  assert.deepEqual(toInboundEvent(dm, "notify", { allowedGroups: new Set([SENDER_PN]), allowFromMe: false }), { ok: false, reason: "chat-not-allowed" });
});

test("inbound: ignora append sem timestamp (histórico) e mensagens do próprio bot", () => {
  assert.deepEqual(toInboundEvent(videoMsg(".sfig"), "append", filter), { ok: false, reason: "stale-append" });
  const mine = videoMsg(".sfig");
  mine.key.fromMe = true;
  assert.deepEqual(toInboundEvent(mine, "notify", filter), { ok: false, reason: "from-me" });
  assert.equal(toInboundEvent(mine, "notify", { ...filter, allowFromMe: true }).ok, true);
});

test("inbound: desembrulha mensagem temporária, visualização única e documento com legenda", () => {
  const inner = { videoMessage: { caption: ".sfig", mimetype: "video/mp4" } };
  for (const wrapped of [
    { ephemeralMessage: { message: inner } },
    { viewOnceMessageV2: { message: inner } },
    { documentWithCaptionMessage: { message: { documentMessage: { caption: ".sfig 1", mimetype: "video/quicktime", fileLength: { toNumber: () => 2048 } } } } },
  ]) {
    const r = toInboundEvent(waMsg(wrapped as WAMessage["message"]), "notify", filter);
    assert.ok(r.ok && r.event.kind === "video", JSON.stringify(Object.keys(wrapped)));
  }
  const doc = toInboundEvent(
    waMsg({ documentWithCaptionMessage: { message: { documentMessage: { caption: ".sfig 1", mimetype: "video/quicktime", fileLength: { toNumber: () => 2048 } } } } } as WAMessage["message"]),
    "notify",
    filter,
  );
  assert.ok(doc.ok && doc.event.kind === "video");
  assert.equal(doc.event.fileSize, 2048, "fileLength Long deve virar number");
});

test("inbound: GIF (gifPlayback) é tratado como vídeo; documento não-vídeo vira 'other'", () => {
  const gif = toInboundEvent(videoMsg(".sfig", { gifPlayback: true }), "notify", filter);
  assert.ok(gif.ok && gif.event.kind === "video");
  const pdf = toInboundEvent(waMsg({ documentMessage: { mimetype: "application/pdf", caption: ".sfig" } }), "notify", filter);
  assert.ok(pdf.ok && pdf.event.kind === "other");
});

test("inbound: textos simples e estendidos; mensagens de sistema são descartadas", () => {
  const a = toInboundEvent(waMsg({ conversation: ".sfig" }), "notify", filter);
  const b = toInboundEvent(waMsg({ extendedTextMessage: { text: ".sfig 2" } }), "notify", filter);
  assert.ok(a.ok && a.event.kind === "text" && a.event.body === ".sfig");
  assert.ok(b.ok && b.event.kind === "text" && b.event.body === ".sfig 2");
  assert.deepEqual(toInboundEvent(waMsg({ protocolMessage: { type: 0 } }), "notify", filter), { ok: false, reason: "system-message" });
  assert.deepEqual(toInboundEvent(waMsg({ reactionMessage: { text: "👍" } }), "notify", filter), { ok: false, reason: "system-message" });
});

test("inbound: remetente LID sem participantAlt mantém o LID", () => {
  const r = toInboundEvent(videoMsg(".sfig", {}), "notify", filter);
  assert.ok(r.ok && r.event.from === SENDER_PN);
  const lidOnly = videoMsg(".sfig");
  delete (lidOnly.key as WAMessageKey).participantAlt;
  const r2 = toInboundEvent(lidOnly, "notify", filter);
  assert.ok(r2.ok && r2.event.from === SENDER_LID);
});

// ---------------- BaileysChat ----------------

class FakeSocket implements BaileysSocketLike {
  sent: Array<{ jid: string; content: AnyMessageContent; options?: MiscMessageGenerationOptions; id: string }> = [];
  reads: WAMessageKey[] = [];
  private n = 0;
  async sendMessage(jid: string, content: AnyMessageContent, options?: MiscMessageGenerationOptions): Promise<WAMessage> {
    const id = `BOT${++this.n}`;
    this.sent.push({ jid, content, options, id });
    return { key: { remoteJid: jid, id, fromMe: true }, message: {} } as WAMessage;
  }
  async readMessages(keys: WAMessageKey[]): Promise<void> {
    this.reads.push(...keys);
  }
  async updateMediaMessage(m: WAMessage): Promise<WAMessage> {
    return m;
  }
}

function chatWith(download?: MediaDownloader) {
  const sock = new FakeSocket();
  const chat = new BaileysChat(sock, { allowedChats: new Set([GROUP]), download });
  return { sock, chat };
}

const bytes = (...sizes: number[]): MediaDownloader => async () =>
  (async function* () {
    for (const s of sizes) yield new Uint8Array(s);
  })();

test("chat: bloqueia envio para conversa não autorizada sem tocar no socket", async () => {
  const { sock, chat } = chatWith();
  await assert.rejects(chat.sendText(OTHER_GROUP, "oi"), DestinationNotAllowedError);
  await assert.rejects(chat.sendReaction(OTHER_GROUP, "x", "✅"), DestinationNotAllowedError);
  await assert.rejects(chat.sendSticker(OTHER_GROUP, "nao-existe.webp"), DestinationNotAllowedError);
  await assert.rejects(chat.sendVoiceNote(SENDER_PN, "nao-existe.ogg"), DestinationNotAllowedError);
  assert.equal(sock.sent.length, 0);
});

test("chat: resposta cita a mensagem original e respeita mensagens temporárias", async () => {
  const { sock, chat } = chatWith();
  const original = waMsg({ videoMessage: { caption: ".sfig", contextInfo: { expiration: 604800 } } });
  chat.remember(original);
  await chat.sendText(GROUP, "oi", { replyTo: original.key.id! });
  assert.equal(sock.sent[0]!.options?.quoted, original);
  assert.equal(sock.sent[0]!.options?.ephemeralExpiration, 604800);
  // Sem replyTo conhecido: envia sem citar.
  await chat.sendText(GROUP, "oi", { replyTo: "desconhecido" });
  assert.equal(sock.sent[1]!.options?.quoted, undefined);
});

test("chat: reação usa a key da mensagem; leitura usa readMessages", async () => {
  const { sock, chat } = chatWith();
  const original = videoMsg(".sfig");
  chat.remember(original);
  await chat.sendReaction(GROUP, original.key.id!, "⏳");
  assert.deepEqual(sock.sent[0]!.content, { react: { text: "⏳", key: original.key } });
  await chat.markRead(original.key.id!);
  assert.deepEqual(sock.reads, [original.key]);
  // Mensagem desconhecida: não reage nem lê.
  await chat.sendReaction(GROUP, "nada", "✅");
  await chat.markRead("nada");
  assert.equal(sock.sent.length, 1);
  assert.equal(sock.reads.length, 1);
});

test("chat: download junta o stream e respeita limites", async () => {
  const ok = chatWith(bytes(100, 200));
  const m = videoMsg(".sfig");
  ok.chat.remember(m);
  const got = await ok.chat.downloadMedia(m.key.id!, 1000);
  assert.equal(got.data.length, 300);
  assert.equal(got.mimeType, "video/mp4");

  // Tamanho declarado acima do limite: nem começa o download.
  let called = false;
  const declared = chatWith(async () => {
    called = true;
    return bytes(1)(m);
  });
  const big = videoMsg(".sfig", { fileLength: 50_000_000 });
  declared.chat.remember(big);
  await assert.rejects(declared.chat.downloadMedia(big.key.id!, 1000), (e: unknown) => e instanceof StickerError && e.code === "MEDIA_TOO_LARGE");
  assert.equal(called, false);

  // Stream maior que o limite: aborta no meio.
  const stream = chatWith(bytes(600, 600));
  stream.chat.remember(m);
  await assert.rejects(stream.chat.downloadMedia(m.key.id!, 1000), (e: unknown) => e instanceof StickerError && e.code === "MEDIA_TOO_LARGE");

  // Mensagem fora do cache.
  await assert.rejects(ok.chat.downloadMedia("sumiu", 1000), (e: unknown) => e instanceof StickerError && e.code === "MEDIA_UNAVAILABLE");
});

test("chat: cache limitado descarta as mensagens mais antigas", async () => {
  const sock = new FakeSocket();
  const chat = new BaileysChat(sock, { allowedChats: new Set([GROUP]), cacheSize: 2, download: bytes(1) });
  const [a, b, c] = [videoMsg(), videoMsg(), videoMsg()];
  for (const m of [a, b, c]) chat.remember(m);
  await assert.rejects(chat.downloadMedia(a.key.id!, 5000), (e: unknown) => e instanceof StickerError && e.code === "MEDIA_UNAVAILABLE");
  assert.equal((await chat.downloadMedia(b.key.id!, 5000)).data.length, 1);
  assert.equal((await chat.downloadMedia(c.key.id!, 5000)).data.length, 1);
});

// ---------------- provider ----------------

let dir: string;
let pkg: SoundStickerPackage;
let clip: string;

before(async () => {
  dir = await tempDir();
  const webp = join(dir, "s.webp");
  const ogg = join(dir, "a.ogg");
  await writeFile(webp, "WEBPDATA");
  await writeFile(ogg, "OGGDATA");
  const audio: AudioMetadata = {
    path: ogg, mimeType: "audio/ogg", codec: "opus", channels: 1, sampleRate: 48000, bitrateKbps: 48,
    sizeBytes: 7, durationMs: 4600, peakDb: -3, silent: false, sha256: "b",
  };
  pkg = {
    jobId: "job",
    segment: { startSec: 0, durationSec: 4.6, sourceDurationSec: 5, origin: "auto" },
    animation: { path: webp, mimeType: "image/webp", sizeBytes: 8, width: 512, height: 512, animated: true, frameCount: 69, durationMs: 4600, fps: 15, quality: 75, sha256: "a" },
    audio,
  };
  clip = await makeVideo(dir, "clip", { seconds: 4 });
});

test("provider: figurinha citando o vídeo, depois nota de voz (ptt) citando a figurinha", async () => {
  const { sock, chat } = chatWith();
  const original = videoMsg(".sfig");
  chat.remember(original);
  const r = await new BaileysStickerAndAudioProvider(chat).deliver(pkg, GROUP, { replyTo: original.key.id! });

  assert.equal(r.providerId, "baileys/sticker+voice-note");
  assert.equal(r.mode, "sticker_plus_voice_note");
  assert.deepEqual(r.messages, [{ kind: "sticker", messageId: "BOT1" }, { kind: "audio", messageId: "BOT2" }]);

  const [sticker, audio] = sock.sent;
  assert.equal(sticker!.jid, GROUP);
  assert.deepEqual(sticker!.content, { sticker: Buffer.from("WEBPDATA"), isAnimated: true });
  assert.equal(sticker!.options?.quoted, original);

  assert.equal(audio!.jid, GROUP);
  assert.deepEqual(audio!.content, { audio: Buffer.from("OGGDATA"), mimetype: "audio/ogg; codecs=opus", ptt: true, seconds: 5 });
  assert.equal(audio!.options?.quoted?.key.id, "BOT1", "o áudio deve citar a figurinha enviada");
});

test("provider: sem som envia só a figurinha; nunca declara suporte nativo", async () => {
  for (const audio of [null, { ...pkg.audio!, silent: true }]) {
    const { sock, chat } = chatWith();
    const r = await new BaileysStickerAndAudioProvider(chat).deliver({ ...pkg, audio }, GROUP);
    assert.equal(r.mode, "sticker_only");
    assert.equal(sock.sent.length, 1);
  }
  const p = new BaileysStickerAndAudioProvider(chatWith().chat);
  assert.deepEqual(p.availability(), { available: true, supportsNativeSoundSticker: false });
  const svc = new StickerDeliveryService([new NativeSoundStickerProvider(), p]);
  assert.equal(svc.pick().id, "baileys/sticker+voice-note");
  assert.equal(svc.nativeSoundStickersSupported, false);
});

test("provider: com vínculo desligado o áudio não cita a figurinha", async () => {
  const { sock, chat } = chatWith();
  await new BaileysStickerAndAudioProvider(chat, { linkAudioToSticker: false }).deliver(pkg, GROUP);
  assert.equal(sock.sent[1]!.options?.quoted, undefined);
});

// ---------------- logger ----------------

test("logger do Baileys: nunca repassa objetos (credenciais/sessão), só texto", () => {
  const seen: Array<{ level: string; msg: string; f?: Record<string, unknown> }> = [];
  const target: Logger = {
    debug: (msg, f) => seen.push({ level: "debug", msg, f }),
    info: (msg, f) => seen.push({ level: "info", msg, f }),
    warn: (msg, f) => seen.push({ level: "warn", msg, f }),
    error: (msg, f) => seen.push({ level: "error", msg, f }),
    child: () => target,
  };
  const bl = createBaileysLogger(target);
  const secret = { creds: { noiseKey: "SEGREDO" }, keys: "SEGREDO", token: "SEGREDO" };
  bl.trace(secret, "trace");
  bl.debug(secret, "debug");
  bl.info(secret, "info");
  bl.child({ creds: "SEGREDO" }).warn(secret, "conexão instável");
  bl.error({ err: new Error("falhou"), ...secret }, "erro ao enviar");
  assert.deepEqual(seen.map((s) => s.level), ["warn", "error"]);
  assert.doesNotMatch(JSON.stringify(seen), /SEGREDO/);
  assert.deepEqual(seen[1], { level: "error", msg: "[baileys] erro ao enviar", f: { error: "falhou" } });
});

// ---------------- ponta a ponta (sem conexão real) ----------------

test("ponta a ponta: mensagem do grupo com .sfig → figurinha + nota de voz no mesmo grupo", async () => {
  const sock = new FakeSocket();
  const chat = new BaileysChat(sock, { allowedChats: new Set([GROUP]), download: async () => createReadStream(clip) });
  const bot = new StickerBot({
    api: chat,
    channel: "baileys",
    composer: new SoundStickerComposer(),
    delivery: new StickerDeliveryService([new NativeSoundStickerProvider(), new BaileysStickerAndAudioProvider(chat)]),
    jobs: new FileJobRepository(join(dir, "data-e2e")),
    commandPrefix: ".sfig",
    allowedChats: new Set([GROUP]),
  });
  // Mesmo fluxo que o listener de messages.upsert fará na etapa 4.
  const receive = async (msg: WAMessage) => {
    const r = toInboundEvent(msg, "notify", filter);
    if (!r.ok) return undefined;
    chat.remember(msg);
    return bot.handle(r.event);
  };

  assert.equal(await receive(videoMsg("sem comando")), undefined);
  assert.equal(await receive({ ...videoMsg(".sfig"), key: { ...videoMsg(".sfig").key, remoteJid: OTHER_GROUP } } as WAMessage), undefined);
  assert.equal(sock.sent.length, 0);
  assert.equal(sock.reads.length, 0);

  const original = videoMsg(".sfig 1-3");
  const job = (await receive(original)) as ProcessingJob;
  assert.equal(job.status, "delivered", JSON.stringify(job.error));
  assert.equal(job.source.channel, "baileys");
  assert.equal(job.source.from, SENDER_PN);
  assert.equal(job.source.chatId, GROUP);
  assert.equal(job.segment?.durationSec, 2);
  assert.equal(job.delivery?.providerId, "baileys/sticker+voice-note");

  for (const s of sock.sent) assert.equal(s.jid, GROUP, "nada pode sair para outra conversa");
  const kinds = sock.sent.map((s) => Object.keys(s.content)[0]);
  assert.deepEqual(kinds, ["react", "sticker", "audio", "text", "react"]);
  const sticker = sock.sent.find((s) => "sticker" in s.content)!;
  const audio = sock.sent.find((s) => "audio" in s.content)!;
  assert.equal(sticker.options?.quoted, original);
  assert.equal(audio.options?.quoted?.key.id, sticker.id);
  assert.ok((sticker.content as { sticker: Buffer }).sticker.subarray(0, 4).equals(Buffer.from("RIFF")), "figurinha deve ser o WebP real");
  assert.ok((audio.content as { audio: Buffer }).audio.subarray(0, 4).equals(Buffer.from("OggS")), "áudio deve ser o OGG real");
  assert.deepEqual(sock.reads, [original.key]);
});
