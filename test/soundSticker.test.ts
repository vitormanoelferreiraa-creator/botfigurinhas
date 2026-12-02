import { test, before } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { createReadStream } from "node:fs";
import { proto, type AnyMessageContent, type MiscMessageGenerationOptions, type WAMediaUploadFunction, type WAMessage, type WAMessageKey } from "baileys";
import { BaileysChat, DestinationNotAllowedError, SOUND_STICKER_AUDIO_MIMETYPE, type BaileysSocketLike } from "../src/baileys/BaileysChat.ts";
import { BaileysSoundStickerProvider } from "../src/baileys/BaileysSoundStickerProvider.ts";
import {
  attachStickerAudio,
  detachStickerAudio,
  installStickerAudioPatch,
  markSoundStickerMessage,
  SOUND_STICKER_ENVELOPE_TAG,
  STICKER_AUDIO_TAG,
} from "../src/baileys/stickerAudioPatch.ts";
import { analyzeRawSticker, findBytes, findRawStickers, hasSoundStickerEnvelope, looksLikeAudioMessage, parseRawFields } from "../src/baileys/rawProto.ts";
import { toInboundEvent } from "../src/baileys/inbound.ts";
import { buildBaileysApp } from "../src/baileys/app.ts";
import { loadConfig, type BaileysConfig } from "../src/config.ts";
import { StickerBot } from "../src/bot/StickerBot.ts";
import { StickerDeliveryService } from "../src/delivery/StickerDeliveryService.ts";
import { SoundStickerComposer } from "../src/media/SoundStickerComposer.ts";
import { FileJobRepository } from "../src/storage/JobRepository.ts";
import type { SoundStickerPackage } from "../src/domain/types.ts";
import { silentLogger } from "../src/util/logger.ts";
import { makeVideo, tempDir } from "./helpers.ts";

const GROUP = "120363000000000001@g.us";
const OTHER_GROUP = "120363999999999999@g.us";

/** Socket falso: upload fictício, registra sendMessage e relayMessage. */
class SoundSocket implements BaileysSocketLike {
  sent: Array<{ jid: string; content: AnyMessageContent; options?: MiscMessageGenerationOptions }> = [];
  relayed: Array<{ jid: string; message: proto.IMessage; bytes: Uint8Array; messageId?: string }> = [];
  uploads = 0;
  user = { id: "5511000000000:7@s.whatsapp.net" };
  waUploadToServer: WAMediaUploadFunction = async (_path, opts) => {
    this.uploads++;
    return { mediaUrl: `https://mmg.example/${opts.mediaType}/${this.uploads}`, directPath: `/v/t62/${opts.mediaType}-${this.uploads}` };
  };
  async relayMessage(jid: string, message: proto.IMessage, opts: { messageId?: string }): Promise<string> {
    // Codifica como o Baileys faz no envio real.
    this.relayed.push({ jid, message, bytes: proto.Message.encode(message).finish(), messageId: opts.messageId });
    return opts.messageId!;
  }
  async sendMessage(jid: string, content: AnyMessageContent, options?: MiscMessageGenerationOptions): Promise<WAMessage> {
    this.sent.push({ jid, content, options });
    return { key: { remoteJid: jid, id: `BOT${this.sent.length}`, fromMe: true } } as WAMessage;
  }
  async readMessages(_k: WAMessageKey[]): Promise<void> {}
  async updateMediaMessage(m: WAMessage): Promise<WAMessage> {
    return m;
  }
}

let dir: string;
let pkg: SoundStickerPackage;
let clipWithAudio: string;
let clipNoAudio: string;

before(async () => {
  dir = await tempDir();
  clipWithAudio = await makeVideo(dir, "tom", { seconds: 3, width: 320, height: 240 });
  clipNoAudio = await makeVideo(dir, "mudo", { seconds: 3, width: 320, height: 240, audio: "none" });
  pkg = await new SoundStickerComposer().compose("job-som", clipWithAudio, join(dir, "job-som"));
  assert.ok(pkg.audio && !pkg.audio.silent, "o vídeo de teste deve ter áudio audível");
});

function decodeStickerAudio(bytes: Uint8Array) {
  const stickers = findRawStickers(bytes);
  assert.equal(stickers.length, 1, "deve haver exatamente uma figurinha na mensagem");
  const analysis = analyzeRawSticker(stickers[0]!);
  return { analysis, audio: analysis.audioBytes ? proto.Message.AudioMessage.decode(analysis.audioBytes) : undefined };
}

// ---------------- patch do encode ----------------

test("patch: figurinha sem áudio registrado é codificada byte a byte igual", () => {
  const sticker = { url: "https://x", fileSha256: Buffer.alloc(32, 1), mimetype: "image/webp", isAnimated: true };
  const before = proto.Message.encode({ stickerMessage: sticker }).finish();
  installStickerAudioPatch();
  installStickerAudioPatch(); // idempotente
  assert.deepEqual(proto.Message.encode({ stickerMessage: sticker }).finish(), before);
});

test("patch: áudio registrado vai no campo 26 (tag 210) e decodifica como AudioMessage", () => {
  installStickerAudioPatch();
  assert.equal(STICKER_AUDIO_TAG, 210);
  const sha = Buffer.alloc(32, 2);
  const audio = proto.Message.AudioMessage.encode({ mimetype: SOUND_STICKER_AUDIO_MIMETYPE, ptt: true, seconds: 3 }).finish();
  attachStickerAudio(sha, audio);
  try {
    const bytes = proto.Message.encode({ stickerMessage: { fileSha256: sha, mimetype: "image/webp" } }).finish();
    const { analysis, audio: decoded } = decodeStickerAudio(bytes);
    assert.equal(analysis.hasField26, true);
    assert.deepEqual(analysis.unknownStickerFields.map((f) => f.field), [26]);
    assert.equal(decoded!.mimetype, SOUND_STICKER_AUDIO_MIMETYPE);
    assert.equal(decoded!.ptt, true);
    // O decode normal do Baileys continua funcionando (campo desconhecido é ignorado).
    assert.equal(proto.Message.decode(bytes).stickerMessage?.mimetype, "image/webp");
  } finally {
    detachStickerAudio(sha);
  }
  const after = proto.Message.encode({ stickerMessage: { fileSha256: sha } }).finish();
  assert.equal(decodeStickerAudio(after).analysis.hasField26, false);
});

test("envelope #134: mesma forma do app (#35 + #134 → #1 → #26 figurinha → #26 áudio), sem #26 solto", () => {
  installStickerAudioPatch();
  assert.equal(SOUND_STICKER_ENVELOPE_TAG, 1074);
  const sha = Buffer.alloc(32, 3);
  const audio = proto.Message.AudioMessage.encode({ mimetype: SOUND_STICKER_AUDIO_MIMETYPE, seconds: 6 }).finish();
  attachStickerAudio(sha, audio);
  try {
    const msg: proto.IMessage = { stickerMessage: { fileSha256: sha, mimetype: "image/webp" }, messageContextInfo: { messageSecret: Buffer.alloc(32, 9) } };
    const plain = proto.Message.encode(msg).finish();
    assert.equal(hasSoundStickerEnvelope(plain), false, "sem marca: formato antigo");
    markSoundStickerMessage(msg);
    const bytes = proto.Message.encode(msg).finish();
    const top = parseRawFields(bytes);
    assert.deepEqual(top.map((f) => f.field).sort((a, b) => a - b), [35, 134]);
    assert.ok(hasSoundStickerEnvelope(bytes));
    const inner = parseRawFields(findBytes(parseRawFields(findBytes(top, 134)!), 1)!);
    assert.deepEqual(inner.map((f) => f.field), [26]);
    const decoded = decodeStickerAudio(bytes).audio!;
    assert.equal(decoded.mimetype, SOUND_STICKER_AUDIO_MIMETYPE);
    assert.equal(decoded.seconds, 6);
    // A cópia para os outros aparelhos do bot (deviceSentMessage) também sai no envelope.
    const dsm = proto.Message.encode({ deviceSentMessage: { destinationJid: GROUP, message: msg } }).finish();
    const dsmInner = findBytes(parseRawFields(findBytes(parseRawFields(dsm), 31)!), 2)!;
    assert.ok(hasSoundStickerEnvelope(dsmInner));
    // O objeto continua sendo uma figurinha para o Baileys.
    assert.equal(msg.stickerMessage?.mimetype, "image/webp");
  } finally {
    detachStickerAudio(sha);
  }
});

// ---------------- BaileysChat.sendSoundSticker ----------------

test("sendSoundSticker: UMA mensagem relayMessage no envelope #134, áudio OGG/Opus como o do app (sem ptt/waveform)", async () => {
  const sock = new SoundSocket();
  const chat = new BaileysChat(sock, { allowedChats: new Set([GROUP]) });
  const original = { key: { remoteJid: GROUP, id: "IN1", fromMe: false, participant: "1@lid" }, message: { videoMessage: { caption: ".sfig" } } } as WAMessage;
  chat.remember(original);

  const id = await chat.sendSoundSticker(GROUP, pkg.animation.path, pkg.audio!.path, { replyTo: "IN1", animated: true, seconds: 3 });

  assert.equal(sock.sent.length, 0, "nada pode ir por sendMessage (nem nota de voz separada)");
  assert.equal(sock.relayed.length, 1);
  const r = sock.relayed[0]!;
  assert.equal(r.jid, GROUP);
  assert.equal(r.messageId, id);
  assert.equal(sock.uploads, 2, "upload do áudio e da figurinha");

  const sticker = r.message.stickerMessage!;
  assert.equal(sticker.mimetype, "image/webp");
  assert.equal(sticker.isAnimated, true);
  assert.equal(sticker.contextInfo?.stanzaId, "IN1", "deve citar o vídeo original");

  assert.ok(hasSoundStickerEnvelope(r.bytes), "deve sair no envelope #134");
  const { analysis, audio } = decodeStickerAudio(r.bytes);
  assert.ok(looksLikeAudioMessage(analysis));
  assert.equal(audio!.mimetype, SOUND_STICKER_AUDIO_MIMETYPE);
  assert.ok(!audio!.ptt, "o app não marca ptt");
  assert.equal(audio!.seconds, 3);
  assert.ok(!audio!.waveform?.length, "o app não envia waveform");
  assert.ok(audio!.mediaKey?.length && audio!.directPath?.startsWith("/v/t62/audio"));
  assert.ok(audio!.fileSha256?.length === 32 && audio!.fileEncSha256?.length === 32);
  assert.equal(Number(audio!.fileLength), pkg.audio!.sizeBytes);
});

test("sendSoundSticker: respeita mensagens temporárias do grupo (envelope continua com o áudio)", async () => {
  const sock = new SoundSocket();
  const chat = new BaileysChat(sock, { allowedChats: new Set([GROUP]) });
  chat.remember({ key: { remoteJid: GROUP, id: "IN2", fromMe: false }, message: { extendedTextMessage: { text: "oi", contextInfo: { expiration: 86400 } } } } as WAMessage);
  await chat.sendSoundSticker(GROUP, pkg.animation.path, pkg.audio!.path, { seconds: 3 });
  const m = sock.relayed[0]!.message;
  assert.equal(m.ephemeralMessage?.message?.stickerMessage?.contextInfo?.expiration ?? m.stickerMessage?.contextInfo?.expiration, 86400);
  assert.ok(looksLikeAudioMessage(decodeStickerAudio(sock.relayed[0]!.bytes).analysis));
  assert.ok(hasSoundStickerEnvelope(sock.relayed[0]!.bytes));
});

test("sendSoundSticker: grupo não autorizado é bloqueado antes de qualquer upload", async () => {
  const sock = new SoundSocket();
  const chat = new BaileysChat(sock, { allowedChats: new Set([GROUP]) });
  await assert.rejects(chat.sendSoundSticker(OTHER_GROUP, pkg.animation.path, pkg.audio!.path, { seconds: 3 }), DestinationNotAllowedError);
  assert.equal(sock.uploads, 0);
  assert.equal(sock.relayed.length + sock.sent.length, 0);
});

test("sendSoundSticker: sem relay/upload no socket falha sem enviar nada", async () => {
  const sock = new SoundSocket();
  (sock as { relayMessage?: unknown }).relayMessage = undefined;
  const chat = new BaileysChat(sock, { allowedChats: new Set([GROUP]) });
  await assert.rejects(chat.sendSoundSticker(GROUP, pkg.animation.path, pkg.audio!.path, { seconds: 3 }), /indisponível/);
  assert.equal(sock.sent.length, 0);
});

// ---------------- provider ----------------

function fakeChat(fail = false) {
  const calls: string[] = [];
  return {
    calls,
    chat: {
      sendSticker: async () => (calls.push("sticker"), "S1"),
      sendSoundSticker: async () => {
        calls.push("soundSticker");
        if (fail) throw new Error("relay falhou");
        return "SS1";
      },
      sendVoiceNote: async () => (calls.push("voiceNote"), "V1"),
    },
  };
}

test("provider: vídeo com áudio → uma única figurinha sonora", async () => {
  const { chat, calls } = fakeChat();
  const r = await new BaileysSoundStickerProvider(chat).deliver(pkg, GROUP, { replyTo: "IN1" });
  assert.deepEqual(calls, ["soundSticker"]);
  assert.deepEqual(r, { providerId: "baileys/sound-sticker", mode: "native_sound_sticker", messages: [{ kind: "native_sound_sticker", messageId: "SS1" }] });
});

test("provider: sem áudio ou silencioso → figurinha convencional, sem áudio", async () => {
  for (const audio of [null, { ...pkg.audio!, silent: true }]) {
    const { chat, calls } = fakeChat();
    const r = await new BaileysSoundStickerProvider(chat).deliver({ ...pkg, audio }, GROUP);
    assert.deepEqual(calls, ["sticker"]);
    assert.equal(r.mode, "sticker_only");
  }
});

test("provider: falha no envio sobe o erro, sem fallback para nota de voz", async () => {
  const { chat, calls } = fakeChat(true);
  await assert.rejects(new BaileysSoundStickerProvider(chat).deliver(pkg, GROUP), /relay falhou/);
  assert.deepEqual(calls, ["soundSticker"]);
  assert.equal(new BaileysSoundStickerProvider(chat).availability().supportsNativeSoundSticker, false, "só vira true quando tocar no celular de quem pediu");
});

// ---------------- composition root ----------------

test("app Baileys: BAILEYS_SOUND_STICKER liga só o provider de mensagem única", async () => {
  const d = await tempDir();
  const cfg = { ...loadConfig(), dataDir: join(d, "data") };
  const base: BaileysConfig = { groupJids: new Set([GROUP]), commandPrefix: ".sfig", allowFromMe: false, authDir: join(d, "auth") };
  assert.equal(buildBaileysApp(cfg, base, silentLogger, new SoundSocket()).delivery.pick().id, "baileys/sticker+voice-note");
  const on = buildBaileysApp(cfg, { ...base, soundSticker: true }, silentLogger, new SoundSocket());
  assert.equal(on.delivery.pick().id, "baileys/sound-sticker");
  assert.equal(on.delivery.nativeSoundStickersSupported, false);
});

// ---------------- ponta a ponta (sem conexão real) ----------------

async function runBot(clip: string, id: string) {
  const sock = new SoundSocket();
  const chat = new BaileysChat(sock, { allowedChats: new Set([GROUP]), download: async () => createReadStream(clip) });
  const bot = new StickerBot({
    api: chat,
    channel: "baileys",
    composer: new SoundStickerComposer(),
    delivery: new StickerDeliveryService([new BaileysSoundStickerProvider(chat)]),
    jobs: new FileJobRepository(join(dir, `data-${id}`)),
    commandPrefix: ".sfig",
    allowedChats: new Set([GROUP]),
  });
  const msg = {
    key: { remoteJid: GROUP, id, fromMe: false, participant: "1@lid", participantAlt: "5511@s.whatsapp.net" },
    message: { videoMessage: { caption: ".sfig", mimetype: "video/mp4", fileLength: 1000 } },
  } as WAMessage;
  const r = toInboundEvent(msg, "notify", { allowedGroups: new Set([GROUP]), allowFromMe: false });
  assert.ok(r.ok);
  chat.remember(msg);
  const job = await bot.handle(r.event);
  return { sock, job };
}

const mediaSends = (sock: SoundSocket) => sock.sent.filter((s) => "sticker" in s.content || "audio" in s.content);

test("ponta a ponta: vídeo com áudio → exatamente uma mensagem (figurinha com áudio), nenhum áudio separado", async () => {
  const { sock, job } = await runBot(clipWithAudio, "E2E1");
  assert.equal(job?.status, "delivered");
  assert.equal(job?.delivery?.mode, "native_sound_sticker");
  assert.equal(sock.relayed.length, 1);
  assert.equal(mediaSends(sock).length, 0);
  assert.ok(looksLikeAudioMessage(decodeStickerAudio(sock.relayed[0]!.bytes).analysis));
  assert.ok(hasSoundStickerEnvelope(sock.relayed[0]!.bytes));
});

test("ponta a ponta: vídeo sem áudio → figurinha convencional, sem campo 26", async () => {
  const { sock, job } = await runBot(clipNoAudio, "E2E2");
  assert.equal(job?.status, "delivered");
  assert.equal(job?.delivery?.mode, "sticker_only");
  assert.equal(sock.relayed.length, 0);
  const media = mediaSends(sock);
  assert.equal(media.length, 1);
  assert.ok("sticker" in media[0]!.content);
});
