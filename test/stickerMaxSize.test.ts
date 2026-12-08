import { test, before, afterEach } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { loadConfig } from "../src/config.ts";
import { EncodeRatePlanner, type Measured } from "../src/media/EncodeRatePlanner.ts";
import { LONG_MOTION_RATE_POLICY } from "../src/media/AnimationProcessor.ts";
import { SoundStickerComposer } from "../src/media/SoundStickerComposer.ts";
import { StickerValidator, STICKER_LIMITS } from "../src/media/StickerValidator.ts";
import { formatJobReport } from "../src/bot/jobReport.ts";
import { makeVideo, tempDir } from "./helpers.ts";

const KB = 1024;
let dir: string;
const saved = process.env.STICKER_MAX_KB;

before(async () => {
  dir = await tempDir();
});
afterEach(() => {
  if (saved === undefined) delete process.env.STICKER_MAX_KB;
  else process.env.STICKER_MAX_KB = saved;
});

test("STICKER_MAX_KB: padrão 500 KB; aceita 100–1300; recusa fora disso", () => {
  delete process.env.STICKER_MAX_KB;
  assert.equal(loadConfig().stickerMaxBytes, 500 * KB);
  process.env.STICKER_MAX_KB = "950";
  assert.equal(loadConfig().stickerMaxBytes, 950 * KB);
  for (const bad of ["99", "1301", "abc"]) {
    process.env.STICKER_MAX_KB = bad;
    assert.throws(() => loadConfig(), /STICKER_MAX_KB|inválida/, bad);
  }
});

test("validador usa o limite configurado", () => {
  const v = new StickerValidator();
  // WebP animado mínimo com ~700 KB de enchimento num chunk desconhecido.
  const pad = Buffer.alloc(700 * KB);
  const vp8x = Buffer.alloc(18);
  vp8x.write("VP8X", 0, "ascii"); vp8x.writeUInt32LE(10, 4); vp8x[8] = 0x02;
  vp8x.writeUIntLE(511, 12, 3); vp8x.writeUIntLE(511, 15, 3);
  const anmf = (ms: number) => { const b = Buffer.alloc(24); b.write("ANMF", 0, "ascii"); b.writeUInt32LE(16, 4); b.writeUIntLE(ms, 8 + 12, 3); return b; };
  const junk = Buffer.concat([Buffer.from("JUNK", "ascii"), Buffer.alloc(4), pad]);
  junk.writeUInt32LE(pad.length, 4);
  const body = Buffer.concat([Buffer.from("WEBP", "ascii"), vp8x, anmf(100), anmf(100), junk]);
  const riff = Buffer.concat([Buffer.from("RIFF", "ascii"), Buffer.alloc(4), body]);
  riff.writeUInt32LE(body.length, 4);
  assert.match(v.validateAnimation(riff).errors.join(), /excede 512000/);
  assert.deepEqual(v.validateAnimation(riff, { maxBytes: 950 * KB }).errors, []);
});

test("planner (sequência real medida, movimento intenso a 500 KB): não para em q0 desperdiçando metade do limite", () => {
  // Big Buck Bunny 10 s, "corte": tamanhos reais do libwebp. Antes: escolhia 6 fps/q0 = 241 KB.
  const real: Record<string, number> = { "8-10": 880, "6-0": 241, "8-4": 633, "6-12": 783, "6-6": 584, "6-3": 475, "6-53": 2125, "6-16": 921, "8-2": 528, "8-0": 305 };
  const size = (fps: number, q: number) => {
    const known = real[`${fps}-${q}`];
    if (known) return known * KB;
    // Fora da tabela: interpola no mesmo fps (curva íngreme perto de q0).
    const pts = Object.entries(real).map(([k, v]) => [...k.split("-").map(Number), v] as [number, number, number]).filter(([f]) => f === fps).sort((a, b) => a[1] - b[1]);
    const lo = [...pts].reverse().find((p) => p[1] <= q) ?? pts[0]!;
    const hi = pts.find((p) => p[1] >= q) ?? pts[pts.length - 1]!;
    const t = hi[1] === lo[1] ? 0 : (q - lo[1]) / (hi[1] - lo[1]);
    return Math.round(Math.exp(Math.log(lo[2]) + t * (Math.log(hi[2]) - Math.log(lo[2]))) * KB);
  };
  const planner = new EncodeRatePlanner(LONG_MOTION_RATE_POLICY);
  const history: Measured[] = [];
  for (let i = 0; i < 20; i++) {
    const step = planner.next(history, 500 * KB, 10);
    if (step.kind === "encode") {
      history.push({ ...step.attempt, sizeBytes: size(step.attempt.fps, step.attempt.quality) });
      continue;
    }
    assert.equal(step.kind, "done");
    if (step.kind !== "done") return;
    assert.ok(step.best.sizeBytes <= 500 * KB);
    assert.ok(step.best.sizeBytes >= 0.75 * 500 * KB, `só ${Math.round(step.best.sizeBytes / KB)} KB em ${step.best.fps} fps/q${step.best.quality}`);
    assert.ok(history.length <= LONG_MOTION_RATE_POLICY.maxEncodes);
    return;
  }
  assert.fail("planner não terminou");
});

test("composer respeita o limite configurado e o relatório mostra esse limite", async () => {
  const src = await makeVideo(dir, "limit", { width: 720, height: 1280, seconds: 4, pattern: "motion" });
  const composer = new SoundStickerComposer({ maxSegmentSeconds: 4, maxBytes: 200 * KB });
  const pkg = await composer.compose("lim", src, join(dir, "lim"));
  assert.ok(pkg.animation.sizeBytes <= 200 * KB, `${pkg.animation.sizeBytes} bytes`);
  assert.equal(pkg.animation.encoder?.maxBytes, 200 * KB);
  assert.match(formatJobReport(pkg, 1000), /KB de 200 KB/);
  assert.ok(STICKER_LIMITS.animatedMaxBytesCeiling < 1400 * KB, "teto abaixo de 1,4 MB (figurinha não toca)");
});
