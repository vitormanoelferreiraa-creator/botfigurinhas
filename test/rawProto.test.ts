import { test } from "node:test";
import assert from "node:assert/strict";
import { proto } from "baileys";
import { analyzeRawSticker, describeRawFields, findRawStickers, looksLikeAudioMessage, parseRawFields } from "../src/baileys/rawProto.ts";

const sha = Buffer.alloc(32, 7);

function audioBytes(): Uint8Array {
  return proto.Message.AudioMessage.encode({
    url: "https://mmg.whatsapp.net/v/t62/abc",
    mimetype: "audio/ogg; codecs=opus",
    fileSha256: Buffer.alloc(32, 1),
    fileLength: 12345,
    seconds: 4,
    ptt: true,
    mediaKey: Buffer.alloc(32, 2),
    fileEncSha256: Buffer.alloc(32, 3),
    directPath: "/v/t62/abc",
    mediaKeyTimestamp: 1_700_000_000,
  }).finish();
}

/** StickerMessage do schema + campo 26 acrescentado à mão (tag 210 = (26<<3)|2), como o app faria. */
function rawSticker(withAudio: boolean): Buffer {
  const base = proto.Message.StickerMessage.encode({
    url: "https://mmg.whatsapp.net/v/t62/sticker",
    fileSha256: sha,
    mediaKey: Buffer.alloc(32, 9),
    mimetype: "image/webp",
    directPath: "/v/t62/sticker",
    isAnimated: true,
  }).finish();
  if (!withAudio) return Buffer.from(base);
  const audio = audioBytes();
  return Buffer.concat([base, Buffer.from([210, 1]), varint(audio.length), audio]);
}
function varint(n: number): Buffer {
  const out: number[] = [];
  while (n > 0x7f) {
    out.push((n & 0x7f) | 0x80);
    n >>>= 7;
  }
  out.push(n);
  return Buffer.from(out);
}
function wrapMessage(sticker: Buffer): Buffer {
  return Buffer.concat([Buffer.from([210, 1]), varint(sticker.length), sticker]); // Message.stickerMessage = 26
}

test("rawProto: figurinha com AudioMessage no campo 26 é reconhecida", () => {
  const a = analyzeRawSticker(rawSticker(true));
  assert.equal(a.hasField26, true);
  assert.equal(a.stickerSha256, sha.toString("base64"));
  assert.deepEqual(a.unknownStickerFields.map((f) => f.field), [26]);
  assert.equal(looksLikeAudioMessage(a), true);
  assert.equal(a.audio?.mimetype, "audio/ogg; codecs=opus");
  assert.equal(a.audio?.seconds, 4);
  assert.equal(a.audio?.ptt, true);
  assert.deepEqual(a.audio?.unknownFields, []);
  // O schema oficial de AudioMessage decodifica os bytes do campo 26.
  const decoded = proto.Message.AudioMessage.decode(a.audioBytes!);
  assert.equal(decoded.directPath, "/v/t62/abc");
});

test("rawProto: figurinha comum não tem campo 26", () => {
  const a = analyzeRawSticker(rawSticker(false));
  assert.equal(a.hasField26, false);
  assert.equal(looksLikeAudioMessage(a), false);
  assert.deepEqual(a.unknownStickerFields, []);
});

test("rawProto: o Baileys descarta o campo 26 ao decodificar (por isso o gancho bruto)", () => {
  const decoded = proto.Message.StickerMessage.decode(rawSticker(true));
  const reencoded = proto.Message.StickerMessage.encode(decoded).finish();
  assert.equal(analyzeRawSticker(reencoded).hasField26, false);
});

test("rawProto: campo 26 que não é AudioMessage falha na validação", () => {
  const junk = Buffer.concat([rawSticker(false), Buffer.from([210, 1, 3]), Buffer.from("abc")]);
  const a = analyzeRawSticker(junk);
  assert.equal(a.hasField26, true);
  assert.equal(looksLikeAudioMessage(a), false);
});

test("rawProto: acha a figurinha direto e dentro de envelopes (temporária, deviceSent)", () => {
  const msg = wrapMessage(rawSticker(true));
  assert.equal(findRawStickers(msg).length, 1);
  // ephemeralMessage (40) -> FutureProofMessage.message (1)
  const fp = Buffer.concat([Buffer.from([0x0a]), varint(msg.length), msg]);
  const ephemeral = Buffer.concat([Buffer.from([0xc2, 0x02]), varint(fp.length), fp]);
  assert.equal(findRawStickers(ephemeral).length, 1);
  // deviceSentMessage (31) -> DeviceSentMessage.message (2)
  const ds = Buffer.concat([Buffer.from([0x12]), varint(msg.length), msg]);
  const deviceSent = Buffer.concat([Buffer.from([0xfa, 0x01]), varint(ds.length), ds]);
  assert.equal(findRawStickers(deviceSent).length, 1);
  // Texto comum: nenhuma figurinha
  assert.equal(findRawStickers(proto.Message.encode({ conversation: "oi" }).finish()).length, 0);
});

test("rawProto: relatório oculta URLs, caminhos de mídia e chaves", () => {
  const out = describeRawFields(rawSticker(true));
  assert.match(out, /#26 message/);
  assert.match(out, /"audio\/ogg; codecs=opus"/);
  assert.doesNotMatch(out, /mmg\.whatsapp\.net|\/v\/t62/);
  assert.match(out, /<url oculta>/);
  assert.match(out, /bytes\(32\) <oculto>/);
});

test("rawProto: buffers inválidos lançam erro e o achador não quebra", () => {
  assert.throws(() => parseRawFields(Buffer.from([0x0a, 0x05, 0x01])), /fim inesperado/);
  assert.throws(() => parseRawFields(Buffer.from([0x00])), /campo 0/);
  assert.deepEqual(findRawStickers(Buffer.from([0xff, 0xff])), []);
});

test("rawProto: caminho de mídia em qualquer formato fica oculto (ex.: /o1/v/t24/…)", () => {
  const raw = proto.Message.StickerMessage.encode({
    directPath: "/o1/v/t24/f2/m233/AQN8zHVmk-abc?ccb=9-4&oh=01_x&oe=6B3309D8&_nc_sid=e6ed6c",
    mimetype: "image/webp",
  }).finish();
  const text = describeRawFields(raw);
  assert.doesNotMatch(text, /o1\/v\/t24|oh=|_nc_sid/);
  assert.match(text, /<url oculta>/);
  assert.match(text, /"image\/webp"/);
});
