import { test, before } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { readFile, readdir } from "node:fs/promises";
import { AnimationProcessor, AnimationTooLargeError, DEFAULT_RATE_POLICY } from "../src/media/AnimationProcessor.ts";
import { STICKER_LIMITS } from "../src/media/StickerValidator.ts";
import { createRequire } from "node:module";
import { makeVideo, tempDir } from "./helpers.ts";

/** Quadros (ANMF) de um WebP animado: retângulo e se o quadro carrega transparência. */
function frames(buf: Buffer): Array<{ x: number; y: number; w: number; h: number; alpha: boolean }> {
  const out: Array<{ x: number; y: number; w: number; h: number; alpha: boolean }> = [];
  const u24 = (o: number) => buf[o]! | (buf[o + 1]! << 8) | (buf[o + 2]! << 16);
  for (let pos = 12; pos + 8 <= buf.length; ) {
    const fourcc = buf.toString("ascii", pos, pos + 4);
    const size = buf.readUInt32LE(pos + 4);
    const body = pos + 8;
    if (fourcc === "ANMF") {
      let alpha = false;
      for (let sub = body + 16; sub + 8 <= body + size; ) {
        const subType = buf.toString("ascii", sub, sub + 4);
        const subSize = buf.readUInt32LE(sub + 4);
        if (subType === "ALPH") alpha = true;
        // VP8L: bit "alpha_is_used" no cabeçalho (byte 4 do bitstream, bit 4).
        if (subType === "VP8L" && (buf[sub + 8 + 4]! & 0x10) !== 0) alpha = true;
        sub += 8 + subSize + (subSize & 1);
      }
      out.push({ x: u24(body) * 2, y: u24(body + 3) * 2, w: u24(body + 6) + 1, h: u24(body + 9) + 1, alpha });
    }
    pos = body + size + (size & 1);
  }
  return out;
}

const S = STICKER_LIMITS.size;
const sharp = createRequire(import.meta.url)("sharp") as (b: Buffer, o: { pages: number }) => {
  ensureAlpha(): { raw(): { toBuffer(o: { resolveWithObject: true }): Promise<{ data: Buffer }> } };
};
let dir: string;
const seg = (durationSec: number) => ({ startSec: 0, durationSec, sourceDurationSec: durationSec, origin: "auto" as const });

before(async () => {
  dir = await tempDir();
});

test("política: fps do mais fluido ao mais econômico, piso de qualidade, sem reduzir a resolução", () => {
  const p = DEFAULT_RATE_POLICY;
  for (let i = 1; i < p.fpsCandidates.length; i++) assert.ok(p.fpsCandidates[i]! < p.fpsCandidates[i - 1]!);
  assert.ok(p.fpsCandidates.includes(p.startFps));
  assert.ok(p.qualityFloor >= 20, "abaixo de 20 os artefatos superam o ganho de fluidez (medido)");
  assert.ok(p.maxEncodes <= 6, "teto de CPU por figurinha");
  // Quadro sempre 512x512; "encaixe" (padrão) completa com transparência, "corte" preenche.
  assert.match(AnimationProcessor.filters(15), /force_original_aspect_ratio=decrease.*pad=512:512/);
  assert.match(AnimationProcessor.filters(15, "corte"), /force_original_aspect_ratio=increase.*crop=512:512/);
  assert.ok(!AnimationProcessor.filters(15, "corte").includes("pad="));
});

test("não cabe nem no piso: AnimationTooLargeError com custo por segundo; sem arquivos temporários", async () => {
  const src = await makeVideo(dir, "toolarge", { width: 1280, height: 720, seconds: 3, pattern: "noise" });
  const out = join(dir, "toolarge.webp");
  await assert.rejects(
    new AnimationProcessor({ maxBytes: 20 * 1024 }).process(src, seg(3), out),
    (e: unknown) => e instanceof AnimationTooLargeError && e.code === "ANIMATION_TOO_LARGE" && e.bytesPerSecondAtFloor > 20 * 1024 / 3 && e.attempts.length > 0,
  );
  const left = (await readdir(dir)).filter((f) => f.startsWith("toolarge.webp"));
  assert.deepEqual(left, [], "tentativas descartadas devem ser apagadas");
});

test("relatório de codificação: parâmetros e tentativas registrados; a escolhida não é recodificada", async () => {
  const src = await makeVideo(dir, "report", { width: 640, height: 360, seconds: 4 });
  const out = join(dir, "report.webp");
  const meta = await new AnimationProcessor().process(src, seg(4), out, { width: 640, height: 360, fps: 30 });
  assert.ok(meta.encoder);
  assert.equal(meta.encoder.codec, "libwebp_anim");
  assert.equal(meta.encoder.filters, AnimationProcessor.filters(meta.fps));
  assert.deepEqual(meta.encoder.source, { width: 640, height: 360, fps: 30 });
  const chosen = meta.encoder.attempts.find((a) => a.fps === meta.fps && a.quality === meta.quality);
  assert.ok(chosen, "a escolhida é uma das tentativas medidas");
  assert.equal(chosen.sizeBytes, meta.sizeBytes, "arquivo final = tentativa medida (sem recodificar)");
  assert.ok(meta.encoder.attempts.length <= DEFAULT_RATE_POLICY.maxEncodes);
  const left = (await readdir(dir)).filter((f) => f.startsWith("report.webp") && f !== "report.webp");
  assert.deepEqual(left, []);
});

for (const [name, width, height] of [["paisagem", 1280, 720], ["retrato", 360, 640], ["quadrado", 400, 400]] as const) {
  test(`corte (backup): vídeo ${name} ocupa 100% do quadro 512x512, sem transparência`, async () => {
    const src = await makeVideo(dir, name, { width, height, seconds: 3 });
    const meta = await new AnimationProcessor({ fit: "corte" }).process(src, seg(3), join(dir, `${name}.webp`));
    assert.equal(meta.width, S);
    assert.equal(meta.height, S);
    assert.ok(meta.sizeBytes <= STICKER_LIMITS.animatedMaxBytes);
    const f = frames(await readFile(meta.path));
    assert.equal(f.length, meta.frameCount);
    // O 1º quadro é a imagem completa; os seguintes só guardam o que mudou (e usam
    // transparência para "igual ao anterior"). Sem borda, o 1º quadro é opaco.
    assert.deepEqual(f[0], { x: 0, y: 0, w: S, h: S, alpha: false }, "1º quadro deve cobrir o quadro inteiro, sem transparência");
  });
}

test("limite apertado: reduz qualidade/fps mas a imagem continua 512 e cheia", async () => {
  const src = await makeVideo(dir, "pesado", { width: 1280, height: 720, seconds: 3 });
  const full = await new AnimationProcessor({ fit: "corte" }).process(src, seg(3), join(dir, "pesado-1.webp"));
  const maxBytes = Math.floor(full.sizeBytes * 0.5);
  const meta = await new AnimationProcessor({ maxBytes, fit: "corte" }).process(src, seg(3), join(dir, "pesado-2.webp"));
  assert.ok(meta.sizeBytes <= maxBytes);
  assert.ok(meta.quality < full.quality || meta.fps < full.fps, "deveria ter reduzido qualidade ou fps");
  assert.equal(meta.width, S);
  assert.deepEqual(frames(await readFile(meta.path))[0], { x: 0, y: 0, w: S, h: S, alpha: false });
});

for (const [name, width, height] of [["paisagem", 1280, 720], ["retrato", 360, 640], ["quadrado", 400, 400]] as const) {
  test(`encaixe (padrão): vídeo ${name} aparece inteiro, centralizado no quadro 512x512`, async () => {
    const src = await makeVideo(dir, `enc-${name}`, { width, height, seconds: 3 });
    const meta = await new AnimationProcessor().process(src, seg(3), join(dir, `enc-${name}.webp`));
    assert.equal(meta.width, S);
    assert.equal(meta.height, S);
    assert.ok(meta.sizeBytes <= STICKER_LIMITS.animatedMaxBytes);
    // Pixels do 1º quadro: o lado maior do vídeo ocupa 512; o resto é transparente.
    const { data } = await sharp(await readFile(meta.path), { pages: 1 }).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
    const alphaAt = (x: number, y: number) => data[(y * S + x) * 4 + 3]!;
    assert.equal(alphaAt(S / 2, S / 2), 255, "centro opaco");
    const square = width === height;
    const landscape = width > height;
    const edge = landscape ? alphaAt(S / 2, 2) : alphaAt(2, S / 2);
    if (square) assert.equal(edge, 255, "quadrado preenche o quadro");
    else assert.equal(edge, 0, "borda transparente fora do vídeo");
    // Proporção preservada: área opaca ≈ 512 x (512 · lado menor / lado maior).
    let opaque = 0;
    for (let i = 3; i < data.length; i += 4) if (data[i]! > 0) opaque++;
    const expected = S * Math.round((S * Math.min(width, height)) / Math.max(width, height));
    assert.ok(Math.abs(opaque - expected) / expected < 0.03, `área opaca ${opaque} vs ${expected}`);
  });
}
