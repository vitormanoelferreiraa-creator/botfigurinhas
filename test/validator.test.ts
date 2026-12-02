import { test } from "node:test";
import assert from "node:assert/strict";
import { parseWebp, StickerValidator, STICKER_LIMITS } from "../src/media/StickerValidator.ts";

function chunk(fourcc: string, payload: Buffer): Buffer {
  const h = Buffer.alloc(8);
  h.write(fourcc, 0, "ascii");
  h.writeUInt32LE(payload.length, 4);
  return Buffer.concat([h, payload, payload.length & 1 ? Buffer.alloc(1) : Buffer.alloc(0)]);
}

function u24(n: number): Buffer {
  return Buffer.from([n & 0xff, (n >> 8) & 0xff, (n >> 16) & 0xff]);
}

/** Monta um WebP animado sintético (só cabeçalhos) para testar o parser. */
function fakeAnimatedWebp(w: number, h: number, frames: number, frameMs: number, padTo = 0): Buffer {
  const vp8x = Buffer.concat([Buffer.from([0x12, 0, 0, 0]), u24(w - 1), u24(h - 1)]);
  const anim = Buffer.alloc(6);
  const anmf = Buffer.concat([u24(0), u24(0), u24(w - 1), u24(h - 1), u24(frameMs), Buffer.from([0])]);
  const body = Buffer.concat([
    Buffer.from("WEBP"),
    chunk("VP8X", vp8x),
    chunk("ANIM", anim),
    ...Array.from({ length: frames }, () => chunk("ANMF", anmf)),
    ...(padTo ? [chunk("XPAD", Buffer.alloc(padTo))] : []),
  ]);
  const riff = Buffer.alloc(8);
  riff.write("RIFF", 0, "ascii");
  riff.writeUInt32LE(body.length, 4);
  return Buffer.concat([riff, body]);
}

test("parseWebp lê canvas, quadros e duração", () => {
  const info = parseWebp(fakeAnimatedWebp(512, 512, 10, 100));
  assert.equal(info.width, 512);
  assert.equal(info.height, 512);
  assert.equal(info.animated, true);
  assert.equal(info.hasAlpha, true);
  assert.equal(info.frameCount, 10);
  assert.equal(info.durationMs, 1000);
});

test("validador aceita figurinha correta", () => {
  const r = new StickerValidator().validateAnimation(fakeAnimatedWebp(512, 512, 50, 100), { maxDurationMs: 5000 });
  assert.deepEqual(r.errors, []);
  assert.equal(r.ok, true);
});

test("validador rejeita dimensão errada, excesso de tamanho e duração", () => {
  const v = new StickerValidator();
  assert.match(v.validateAnimation(fakeAnimatedWebp(320, 512, 5, 100)).errors.join(), /512x512/);
  assert.match(v.validateAnimation(fakeAnimatedWebp(512, 512, 5, 100, STICKER_LIMITS.animatedMaxBytes)).errors.join(), /excede/);
  assert.match(v.validateAnimation(fakeAnimatedWebp(512, 512, 80, 100), { maxDurationMs: 5000 }).errors.join(), /8000 ms/);
});

test("validador aplica os limites oficiais do WhatsApp: ≤ 10 s no total e quadros ≥ 8 ms", () => {
  const v = new StickerValidator();
  assert.deepEqual(v.validateAnimation(fakeAnimatedWebp(512, 512, 100, 100)).errors, [], "10 s exatos é permitido");
  assert.match(v.validateAnimation(fakeAnimatedWebp(512, 512, 101, 100)).errors.join(), /máximo do WhatsApp \(10000 ms\)/);
  assert.match(v.validateAnimation(fakeAnimatedWebp(512, 512, 20, 5)).errors.join(), /5 ms.*≥ 8 ms/);
  assert.equal(parseWebp(fakeAnimatedWebp(512, 512, 4, 70)).minFrameMs, 70);
});

test("validador rejeita lixo e arquivo truncado", () => {
  const v = new StickerValidator();
  assert.equal(v.validateAnimation(Buffer.from("not a webp at all, nope")).ok, false);
  assert.equal(v.validateAnimation(fakeAnimatedWebp(512, 512, 3, 100).subarray(0, 40)).ok, false);
  assert.equal(v.validateAudio(Buffer.alloc(100)).ok, false);
});

test("sincronia: tolerância de 250 ms", () => {
  const v = new StickerValidator();
  assert.equal(v.validateSync(5000, 4900).ok, true);
  assert.equal(v.validateSync(5000, 4500).ok, false);
});
