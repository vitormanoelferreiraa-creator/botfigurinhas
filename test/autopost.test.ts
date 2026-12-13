import { test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { readFile } from "node:fs/promises";
import { proto, type AnyMessageContent, type MiscMessageGenerationOptions, type WAMessage, type WAMessageKey } from "baileys";
import { BaileysChat, DestinationNotAllowedError, type BaileysSocketLike } from "../src/baileys/BaileysChat.ts";
import { analyzeRawSticker, findRawStickers, hasSoundStickerEnvelope, parseRawFields, stripRawFields } from "../src/baileys/rawProto.ts";
import { createStickerCollector, installStickerCaptureHook, rawStickersFrom, toStickerRef } from "../src/baileys/stickerCapture.ts";
import { buildBaileysApp } from "../src/baileys/app.ts";
import { loadConfig, type BaileysConfig } from "../src/config.ts";
import { StickerLibrary } from "../src/autopost/StickerLibrary.ts";
import { AutoPostScheduler, announceMessage, isQuietHour, nextSlot } from "../src/autopost/AutoPostScheduler.ts";
import { DEFAULT_ANNOUNCE, loadAutoPostConfig } from "../src/autopost/config.ts";
import type { StickerPayload, StickerRef } from "../src/autopost/types.ts";
import { GroupLibrarySource } from "../src/autopost/sources/GroupLibrarySource.ts";
import { silentLogger } from "../src/util/logger.ts";
import { tempDir } from "./helpers.ts";

const GROUP = "120363000000000001@g.us";
const OTHER_GROUP = "120363999999999999@g.us";
const DAY = 24 * 3600_000;

// ---------------- protobuf de apoio ----------------

function varint(n: number): Buffer {
  const out: number[] = [];
  while (n > 0x7f) {
    out.push((n & 0x7f) | 0x80);
    n >>>= 7;
  }
  out.push(n);
  return Buffer.from(out);
}
const lenField = (field: number, payload: Uint8Array) => Buffer.concat([varint((field << 3) | 2), varint(payload.length), Buffer.from(payload)]);

function stickerFields(seed: number, extra: proto.Message.IStickerMessage = {}): proto.Message.IStickerMessage {
  return {
    url: `https://mmg.example/s/${seed}`,
    fileSha256: Buffer.alloc(32, seed),
    fileEncSha256: Buffer.alloc(32, seed + 100),
    mediaKey: Buffer.alloc(32, seed + 50),
    mimetype: "image/webp",
    directPath: `/v/t62/sticker-${seed}`,
    fileLength: 4096,
    mediaKeyTimestamp: 1_700_000_000,
    isAnimated: true,
    ...extra,
  };
}

const AUDIO = proto.Message.AudioMessage.encode({
  url: "https://mmg.example/a/1",
  mimetype: "audio/ogg; codecs=opus",
  seconds: 5,
  mediaKey: Buffer.alloc(32, 9),
  directPath: "/v/t62/audio-1",
  fileLength: 2048,
}).finish();

/** StickerMessage bruto; com `audio`, acrescenta o AudioMessage no campo 26 (como o app). */
function rawSticker(seed: number, opts: { audio?: boolean; extra?: proto.Message.IStickerMessage } = {}): Buffer {
  const base = Buffer.from(proto.Message.StickerMessage.encode(stickerFields(seed, opts.extra)).finish());
  return opts.audio ? Buffer.concat([base, lenField(26, AUDIO)]) : base;
}

/** Message bruta de figurinha sonora como o app envia: #134 → #1 Message → #26 StickerMessage. */
function soundStickerMessageBytes(seed: number): Buffer {
  const inner = lenField(26, rawSticker(seed, { audio: true, extra: { pngThumbnail: Buffer.alloc(500, 1), contextInfo: { stanzaId: "X" } } }));
  return Buffer.concat([lenField(35, Buffer.alloc(0)), lenField(134, lenField(1, inner))]);
}

// ---------------- rawProto / captura ----------------

test("stripRawFields: remove só os campos pedidos e mantém o resto byte a byte", () => {
  const raw = rawSticker(1, { audio: true, extra: { pngThumbnail: Buffer.alloc(100, 2) } });
  const out = stripRawFields(raw, new Set([16]));
  const fields = parseRawFields(out).map((f) => f.field);
  assert.ok(!fields.includes(16));
  assert.ok(fields.includes(26), "o áudio (campo fora do schema) continua");
  assert.deepEqual(stripRawFields(raw, new Set()), raw);
});

test("toStickerRef: sonora mantém o áudio, perde miniatura e contexto; lottie e sem chave são recusadas", () => {
  const ref = toStickerRef(rawSticker(2, { audio: true, extra: { pngThumbnail: Buffer.alloc(300, 1), contextInfo: { stanzaId: "Q" } } }))!;
  assert.equal(ref.sound, true);
  assert.equal(ref.animated, true);
  assert.equal(ref.id, Buffer.alloc(32, 2).toString("base64"));
  const fields = parseRawFields(ref.raw).map((f) => f.field);
  assert.ok(fields.includes(26) && !fields.includes(16) && !fields.includes(17));
  assert.equal(toStickerRef(rawSticker(3))!.sound, false);
  assert.equal(toStickerRef(rawSticker(4, { extra: { isLottie: true } })), undefined);
  assert.equal(toStickerRef(rawSticker(5, { extra: { mediaKey: Buffer.alloc(0) } })), undefined);
});

test("gancho de decode: a figurinha sonora (que o Baileys descarta) é recuperada dos bytes brutos", () => {
  installStickerCaptureHook();
  installStickerCaptureHook(); // idempotente
  const decoded = proto.Message.decode(soundStickerMessageBytes(6));
  assert.equal(decoded.stickerMessage ?? undefined, undefined, "o schema do Baileys não conhece o envelope #134");
  const raws = rawStickersFrom({ key: { id: "A" }, message: decoded } as WAMessage);
  assert.equal(raws.length, 1);
  const ref = toStickerRef(raws[0]!)!;
  assert.equal(ref.sound, true);
  // Decodificação normal continua igual.
  const plain = proto.Message.encode({ conversation: "oi" }).finish();
  assert.equal(proto.Message.decode(plain).conversation, "oi");
});

function upsertMsg(opts: { chat?: string; id?: string; fromMe?: boolean; message: proto.IMessage; ts?: number }): WAMessage {
  return {
    key: { remoteJid: opts.chat ?? GROUP, id: opts.id ?? "M1", fromMe: opts.fromMe ?? false, participant: "5511999990000@s.whatsapp.net" },
    message: opts.message,
    messageTimestamp: opts.ts ?? Math.floor(Date.now() / 1000),
  } as WAMessage;
}

test("coletor: guarda figurinhas só das conversas autorizadas, sem ecos e sem append antigo", () => {
  const lib = new StickerLibrary({ maxItems: 100, maxAgeDays: 60 });
  const collect = createStickerCollector({ sink: lib, allowedChats: new Set([GROUP]), isOwnEcho: (id) => id === "ECO" });
  installStickerCaptureHook();
  const sound = proto.Message.decode(soundStickerMessageBytes(7));
  collect({ type: "notify", messages: [upsertMsg({ id: "S1", message: sound })] });
  collect({ type: "notify", messages: [upsertMsg({ id: "P1", message: { stickerMessage: stickerFields(8) } })] });
  collect({ type: "notify", messages: [upsertMsg({ chat: OTHER_GROUP, id: "X", message: { stickerMessage: stickerFields(9) } })] });
  collect({ type: "notify", messages: [upsertMsg({ id: "ECO", fromMe: true, message: { stickerMessage: stickerFields(10) } })] });
  collect({ type: "append", messages: [upsertMsg({ id: "OLD", message: { stickerMessage: stickerFields(11) }, ts: Math.floor(Date.now() / 1000) - 3600 })] });
  collect({ type: "notify", messages: [upsertMsg({ id: "T", message: { conversation: "texto" } })] });
  assert.deepEqual(lib.counts(), { total: 2, sound: 1, mute: 1 });
});

// ---------------- acervo ----------------

const ref = (seed: number, sound: boolean): StickerRef => ({ id: `id${seed}`, sound, animated: true, raw: rawSticker(seed, { audio: sound }) });

test("acervo: sem duplicatas, proporção com/sem som, regra de repetição e limite de itens", () => {
  let now = 1_000 * DAY;
  const lib = new StickerLibrary({ maxItems: 50, maxAgeDays: 60, now: () => now });
  for (let i = 0; i < 20; i++) lib.add(ref(i, i < 10), GROUP);
  lib.add(ref(0, true), GROUP);
  assert.equal(lib.size, 20);

  const picked = lib.pick({ count: 10, soundShare: 0.5, repeatDays: 30, rng: () => 0.3 });
  assert.equal(picked.length, 10);
  assert.equal(picked.filter((p) => p.sound).length, 5);
  for (const p of picked) lib.markPosted(p.id);
  assert.equal(lib.pick({ count: 30, soundShare: 0.5, repeatDays: 30 }).length, 10, "as enviadas esperam 30 dias");
  now += 31 * DAY;
  assert.equal(lib.pick({ count: 30, soundShare: 0.5, repeatDays: 30 }).length, 20);

  // Falta de um tipo é completada com o outro.
  assert.equal(lib.pick({ count: 15, soundShare: 1, repeatDays: 0 }).length, 15);

  const small = new StickerLibrary({ maxItems: 3, maxAgeDays: 60 });
  for (let i = 0; i < 5; i++) small.add(ref(i, false), GROUP);
  assert.equal(small.size, 3);
  assert.ok(small.has("id4") && !small.has("id0"), "sai a mais antiga");
});

test("acervo: referências velhas saem, falhas seguidas descartam, recaptura renova", () => {
  let now = 1_000 * DAY;
  const lib = new StickerLibrary({ maxItems: 50, maxAgeDays: 10, now: () => now });
  lib.add(ref(1, false), GROUP);
  lib.add(ref(2, false), GROUP);
  now += 8 * DAY;
  lib.add(ref(1, false), GROUP); // vista de novo: renovada
  now += 3 * DAY;
  assert.equal(lib.prune(), 1);
  assert.ok(lib.has("id1") && !lib.has("id2"));
  lib.markFailed("id1");
  assert.ok(lib.has("id1"));
  lib.markFailed("id1");
  assert.ok(!lib.has("id1"));
});

test("acervo: grava em disco e recarrega (só referências)", async () => {
  const d = await tempDir();
  const path = join(d, "autopost", "acervo.json");
  const a = new StickerLibrary({ path, maxItems: 50, maxAgeDays: 60 });
  await a.load();
  a.add(ref(1, true), GROUP);
  a.add(ref(2, false), GROUP);
  await a.flush();
  const b = new StickerLibrary({ path, maxItems: 50, maxAgeDays: 60 });
  await b.load();
  assert.deepEqual(b.counts(), { total: 2, sound: 1, mute: 1 });
  assert.ok(b.pick({ count: 1, soundShare: 1, repeatDays: 0 })[0]!.raw.equals(ref(1, true).raw));
  assert.ok((await readFile(path, "utf8")).length < 5_000);
});

// ---------------- agendador ----------------

test("nextSlot: ciclos alinhados à meia-noite local (Brasília) a cada 4 h", () => {
  const tz = -180;
  const at = (iso: string) => Date.parse(iso);
  // 10:30 em Brasília = 13:30 UTC → próximo às 12:00 Brasília = 15:00 UTC.
  assert.equal(new Date(nextSlot(at("2026-12-12T13:30:00Z"), 240, tz)).toISOString(), "2026-12-12T15:00:00.000Z");
  // 22:10 em Brasília → meia-noite local (03:00 UTC do dia seguinte).
  assert.equal(new Date(nextSlot(at("2026-12-13T01:10:00Z"), 240, tz)).toISOString(), "2026-12-13T03:00:00.000Z");
  // Exatamente no horário → o próximo.
  assert.equal(new Date(nextSlot(at("2026-12-12T15:00:00Z"), 240, tz)).toISOString(), "2026-12-12T19:00:00.000Z");
  assert.equal(isQuietHour(at("2026-12-12T06:00:00Z"), 0, 7, tz), true); // 3h local
  assert.equal(isQuietHour(at("2026-12-12T11:00:00Z"), 0, 7, tz), false); // 8h local
  assert.equal(isQuietHour(at("2026-12-12T02:00:00Z"), 22, 6, tz), true); // 23h local, faixa que passa da meia-noite
  assert.equal(isQuietHour(at("2026-12-12T02:00:00Z"), 0, 0, tz), false);
});

function schedulerWith(
  lib: StickerLibrary,
  publish: (chat: string, s: StickerPayload) => Promise<string>,
  now = Date.parse("2026-12-12T15:00:00Z"),
  extra: { announce?: (chat: string, text: string) => Promise<string>; announceText?: string } = {},
) {
  const waits: number[] = [];
  const sched = new AutoPostScheduler({
    config: { intervalMin: 240, perCycle: 6, gapMinSec: 30, gapMaxSec: 60, soundShare: 0.5, repeatDays: 30, quietStartHour: 0, quietEndHour: 7, tzOffsetMin: -180, runOnStartSec: 0, announceText: extra.announceText },
    sources: [new GroupLibrarySource(lib)],
    publisher: extra.announce ? { publish, announce: extra.announce } : { publish },
    targets: () => [GROUP],
    now: () => now,
    rng: () => 0.5,
    // Espera instantânea; registra a duração pedida.
    setTimer: (fn, ms) => {
      waits.push(ms);
      queueMicrotask(fn);
      return setTimeout(() => {}, 0);
    },
    clearTimer: () => {},
  });
  return { sched, waits };
}

test("ciclo: envia um de cada vez, espalhado na janela, e marca como enviado", async () => {
  const lib = new StickerLibrary({ maxItems: 50, maxAgeDays: 60, now: () => Date.parse("2026-12-12T15:00:00Z") });
  for (let i = 0; i < 10; i++) lib.add(ref(i, i % 2 === 0), GROUP);
  const sent: string[] = [];
  let active = 0;
  const { sched, waits } = schedulerWith(lib, async (chat, s) => {
    assert.equal(++active, 1, "nunca dois envios ao mesmo tempo");
    assert.equal(s.type, "ref");
    sent.push(`${chat}:${s.type === "ref" ? s.ref.id : ""}`);
    await new Promise((r) => setImmediate(r));
    active--;
    return "ok";
  });
  const r = await sched.runCycle();
  assert.equal(r.status, "sent");
  assert.equal(r.sent, 6);
  assert.equal(sent.length, 6);
  assert.equal(waits.length, 5);
  assert.ok(waits.every((ms) => ms === 45_000), "intervalo sorteado entre 30 e 60 s (rng 0,5 → 45 s)");
  assert.equal(lib.pick({ count: 50, soundShare: 0.5, repeatDays: 30 }).length, 4);
});

test("ciclo: horário de silêncio, acervo vazio e falhas seguidas", async () => {
  const quietNow = Date.parse("2026-12-12T06:00:00Z"); // 3h em Brasília
  const lib = new StickerLibrary({ maxItems: 50, maxAgeDays: 60, now: () => quietNow });
  assert.equal((await schedulerWith(lib, async () => "ok").sched.runCycle()).status, "empty");
  for (let i = 0; i < 10; i++) lib.add(ref(i, false), GROUP);
  assert.equal((await schedulerWith(lib, async () => "ok", quietNow).sched.runCycle()).status, "quiet");
  assert.equal((await schedulerWith(lib, async () => "ok", quietNow).sched.runCycle({ ignoreQuiet: true })).status, "sent");

  const lib2 = new StickerLibrary({ maxItems: 50, maxAgeDays: 60, now: () => Date.parse("2026-12-12T15:00:00Z") });
  for (let i = 0; i < 10; i++) lib2.add(ref(i, false), GROUP);
  let calls = 0;
  const r = await schedulerWith(lib2, async () => {
    calls++;
    throw new Error("WhatsApp desconectado");
  }).sched.runCycle();
  assert.equal(r.status, "aborted");
  assert.equal(calls, 3);
});

test("aviso: sai uma vez antes da primeira figurinha de cada ciclo, com quantidade e minutos", async () => {
  const lib = new StickerLibrary({ maxItems: 50, maxAgeDays: 60, now: () => Date.parse("2026-12-12T15:00:00Z") });
  for (let i = 0; i < 10; i++) lib.add(ref(i, i % 2 === 0), GROUP);
  const events: string[] = [];
  const { sched, waits } = schedulerWith(lib, async () => (events.push("fig"), "ok"), undefined, {
    announceText: DEFAULT_ANNOUNCE,
    announce: async (chat, text) => (events.push(`aviso:${chat}:${text}`), "ok"),
  });
  const r = await sched.runCycle();
  assert.equal(r.sent, 6);
  assert.equal(events.length, 7);
  assert.equal(events[0], `aviso:${GROUP}:🎉 Hora das figurinhas automáticas! Vou mandar 6 figurinhas nos próximos ~4 minutos.`);
  assert.ok(events.slice(1).every((e) => e === "fig"), "o aviso é só o primeiro; depois só figurinhas");
  assert.deepEqual(waits, [10_000, 45_000, 45_000, 45_000, 45_000, 45_000], "10 s entre o aviso e a 1ª figurinha");
  assert.equal(announceMessage("{n}/{min}", 30, 30, 60), "30/22");
});

test("aviso: não sai no silêncio nem com acervo vazio; falha no aviso não para o ciclo; sem texto não avisa", async () => {
  const quietNow = Date.parse("2026-12-12T06:00:00Z");
  let avisos = 0;
  const announce = async () => (avisos++, "ok");
  const empty = new StickerLibrary({ maxItems: 50, maxAgeDays: 60 });
  assert.equal((await schedulerWith(empty, async () => "ok", undefined, { announceText: "x", announce }).sched.runCycle()).status, "empty");
  const lib = new StickerLibrary({ maxItems: 50, maxAgeDays: 60, now: () => quietNow });
  for (let i = 0; i < 10; i++) lib.add(ref(i, false), GROUP);
  assert.equal((await schedulerWith(lib, async () => "ok", quietNow, { announceText: "x", announce }).sched.runCycle()).status, "quiet");
  assert.equal(avisos, 0);

  const lib2 = new StickerLibrary({ maxItems: 50, maxAgeDays: 60, now: () => Date.parse("2026-12-12T15:00:00Z") });
  for (let i = 0; i < 10; i++) lib2.add(ref(i, false), GROUP);
  const r = await schedulerWith(lib2, async () => "ok", undefined, {
    announceText: "x",
    announce: async () => {
      throw new Error("falhou");
    },
  }).sched.runCycle();
  assert.equal(r.sent, 6);

  const lib3 = new StickerLibrary({ maxItems: 50, maxAgeDays: 60, now: () => Date.parse("2026-12-12T15:00:00Z") });
  for (let i = 0; i < 10; i++) lib3.add(ref(i, false), GROUP);
  const s3 = schedulerWith(lib3, async () => "ok", undefined, { announce });
  await s3.sched.runCycle();
  assert.equal(avisos, 0);
  assert.equal(s3.waits.length, 5);
});

test("config AUTOPOST_ANNOUNCE: padrão ligado, texto próprio, off desliga", () => {
  assert.equal(loadAutoPostConfig("/d", {}).announceText, DEFAULT_ANNOUNCE);
  assert.equal(loadAutoPostConfig("/d", { AUTOPOST_ANNOUNCE: "Lá vem {n}!\\nBora" }).announceText, "Lá vem {n}!\nBora");
  assert.equal(loadAutoPostConfig("/d", { AUTOPOST_ANNOUNCE: "off" }).announceText, undefined);
});

// ---------------- reenvio pelo Baileys ----------------

class RelaySocket implements BaileysSocketLike {
  relayed: Array<{ jid: string; bytes: Uint8Array }> = [];
  uploads = 0;
  user = { id: "5511000000000:7@s.whatsapp.net" };
  waUploadToServer = async () => {
    this.uploads++;
    return { mediaUrl: "https://x", directPath: "/x" };
  };
  async relayMessage(jid: string, message: proto.IMessage, opts: { messageId?: string }): Promise<string> {
    this.relayed.push({ jid, bytes: proto.Message.encode(message).finish() });
    return opts.messageId!;
  }
  async sendMessage(jid: string, _c: AnyMessageContent, _o?: MiscMessageGenerationOptions): Promise<WAMessage> {
    return { key: { remoteJid: jid, id: "S", fromMe: true } } as WAMessage;
  }
  async readMessages(_k: WAMessageKey[]): Promise<void> {}
  async updateMediaMessage(m: WAMessage): Promise<WAMessage> {
    return m;
  }
}

test("repostSticker: sonora sai no envelope #134 com o mesmo áudio; comum sai sem; nada é enviado de novo para o servidor", async () => {
  const sock = new RelaySocket();
  const chat = new BaileysChat(sock, { allowedChats: new Set([GROUP]), logger: silentLogger });
  const sound = toStickerRef(rawSticker(20, { audio: true }))!;
  const plain = toStickerRef(rawSticker(21))!;
  const id1 = await chat.repostSticker(GROUP, sound.raw);
  const id2 = await chat.repostSticker(GROUP, plain.raw);
  assert.equal(sock.uploads, 0);
  assert.ok(chat.sentByBot(id1) && chat.sentByBot(id2), "o eco dos reenvios não volta para o acervo");

  const [a, b] = sock.relayed;
  assert.ok(hasSoundStickerEnvelope(a!.bytes));
  const sa = analyzeRawSticker(findRawStickers(a!.bytes)[0]!);
  assert.ok(sa.audioBytes?.equals(Buffer.from(AUDIO)));
  assert.equal(sa.stickerSha256, Buffer.alloc(32, 20).toString("base64"));

  assert.ok(!hasSoundStickerEnvelope(b!.bytes));
  const sb = findRawStickers(b!.bytes);
  assert.equal(sb.length, 1);
  assert.equal(analyzeRawSticker(sb[0]!).hasField26, false);
  assert.equal(proto.Message.decode(b!.bytes).stickerMessage?.directPath, "/v/t62/sticker-21");

  await assert.rejects(chat.repostSticker(OTHER_GROUP, plain.raw), DestinationNotAllowedError);
  assert.equal(sock.relayed.length, 2);
});

// ---------------- configuração e composition root ----------------

test("config: desligado por padrão; valores padrão do pedido (4 h, 30, silêncio 0–7)", () => {
  const c = loadAutoPostConfig("/dados", {});
  assert.equal(c.mode, "off");
  assert.equal(c.intervalMin, 240);
  assert.equal(c.perCycle, 30);
  assert.equal(c.repeatDays, 30);
  assert.deepEqual([c.quietStartHour, c.quietEndHour], [0, 7]);
  assert.throws(() => loadAutoPostConfig("/d", { AUTOPOST_MODE: "sim" }));
  assert.throws(() => loadAutoPostConfig("/d", { AUTOPOST_PER_CYCLE: "0" }));
  assert.deepEqual(loadAutoPostConfig("/d", { AUTOPOST_QUIET_HOURS: "0" }).quietEndHour, 0);
});

test("app Baileys: sem AUTOPOST o fluxo é o de antes; com collect, as figurinhas do grupo entram no acervo", async () => {
  const d = await tempDir();
  const cfg = { ...loadConfig(), dataDir: join(d, "data") };
  const bcfg: BaileysConfig = { groupJids: new Set([GROUP]), commandPrefix: ".sfig", allowFromMe: false, authDir: join(d, "auth") };
  assert.equal(buildBaileysApp(cfg, bcfg, silentLogger, new RelaySocket()).autopost, undefined);
  assert.equal(buildBaileysApp(cfg, bcfg, silentLogger, new RelaySocket(), { autopost: loadAutoPostConfig(cfg.dataDir, {}) }).autopost, undefined);

  const app = buildBaileysApp(cfg, bcfg, silentLogger, new RelaySocket(), { autopost: loadAutoPostConfig(cfg.dataDir, { AUTOPOST_MODE: "collect" }) });
  assert.ok(app.autopost && !app.autopost.scheduler, "collect não agenda envios");
  await app.onUpsert({ type: "notify", messages: [upsertMsg({ id: "Z1", message: proto.Message.decode(soundStickerMessageBytes(30)) })] });
  await app.onUpsert({ type: "notify", messages: [upsertMsg({ id: "Z2", message: { stickerMessage: stickerFields(31) } })] });
  assert.deepEqual(app.autopost.library.counts(), { total: 2, sound: 1, mute: 1 });
  await app.autopost.library.flush();

  const on = buildBaileysApp(cfg, bcfg, silentLogger, new RelaySocket(), { autopost: loadAutoPostConfig(cfg.dataDir, { AUTOPOST_MODE: "on" }) });
  assert.ok(on.autopost?.scheduler);
});
