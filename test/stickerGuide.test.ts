import { test, before, afterEach } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { ffmpeg } from "../src/media/ffmpeg.ts";
import { stickerFrameFilter } from "../src/media/stickerFrame.ts";
import { AnimationProcessor, DEFAULT_RATE_POLICY, LONG_MOTION_RATE_POLICY, withMinFps } from "../src/media/AnimationProcessor.ts";
import { SoundStickerComposer } from "../src/media/SoundStickerComposer.ts";
import { parseLeadingBlack, leadingBlackSec } from "../src/media/firstFrame.ts";
import { formatJobReport } from "../src/bot/jobReport.ts";
import { loadConfig } from "../src/config.ts";
import { makeVideo, tempDir } from "./helpers.ts";

const sharp = createRequire(import.meta.url)("sharp") as (b: Buffer, o?: { pages?: number; page?: number }) => {
  ensureAlpha(): { raw(): { toBuffer(o: { resolveWithObject: true }): Promise<{ data: Buffer; info: { width: number; channels: number } }> } };
};
let dir: string;
let blackStart: string;
const seg = (d: number) => ({ startSec: 0, durationSec: d, sourceDurationSec: d, origin: "auto" as const });

before(async () => {
  dir = await tempDir();
  // 1 s de tela preta e depois 3 s de imagem colorida, com som.
  blackStart = join(dir, "black-start.mp4");
  await ffmpeg([
    "-f", "lavfi", "-i", "color=black:s=640x360:d=1:r=30",
    "-f", "lavfi", "-i", "testsrc2=s=640x360:d=3:r=30",
    "-f", "lavfi", "-i", "sine=f=440:d=4",
    "-filter_complex", "[0:v][1:v]concat=n=2:v=1:a=0[v]", "-map", "[v]", "-map", "2:a",
    "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", blackStart,
  ], 60_000);
});

/** RGBA do primeiro quadro do WebP. */
async function firstFrame(path: string) {
  const { data, info } = await sharp(await readFile(path), { page: 0 }).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  const px = (x: number, y: number) => {
    const o = (y * info.width + x) * info.channels;
    return { r: data[o]!, g: data[o + 1]!, b: data[o + 2]!, a: data[o + 3]! };
  };
  let lum = 0;
  for (let i = 0; i < data.length; i += 4) lum += (data[i]! + data[i + 1]! + data[i + 2]!) / 3;
  return { px, meanLum: lum / (data.length / 4) };
}

test("filtro: sem acabamento é igual ao de antes; com margem/contorno o quadro continua 512", () => {
  assert.equal(stickerFrameFilter("corte", {}), stickerFrameFilter("corte"));
  assert.equal(stickerFrameFilter("encaixe", { marginPx: 0, strokePx: 0 }), stickerFrameFilter("encaixe"));
  const f = stickerFrameFilter("corte", { marginPx: 16, strokePx: 8 });
  assert.match(f, /crop=464:464/); // 512 − 2×16 − 2×8
  assert.match(f, /pad=iw\+16:ih\+16:8:8:color=white/);
  assert.match(f, /pad=512:512:.*color=black@0$/);
});

test("corte + margem 16 + contorno 8 (codificação real): borda transparente, contorno branco, vídeo no miolo", async () => {
  const src = await makeVideo(dir, "deco", { width: 1280, height: 720, seconds: 2 });
  const out = join(dir, "deco.webp");
  const meta = await new AnimationProcessor({ fit: "corte", deco: { marginPx: 16, strokePx: 8 } }).process(src, seg(2), out);
  assert.equal(meta.width, 512);
  const f = await firstFrame(out);
  assert.equal(f.px(4, 4).a, 0, "margem transparente");
  assert.equal(f.px(256, 8).a, 0, "margem transparente (topo)");
  const stroke = f.px(256, 19); // dentro da faixa 16..24
  assert.ok(stroke.a > 240 && stroke.r > 220 && stroke.g > 220 && stroke.b > 220, `contorno branco: ${JSON.stringify(stroke)}`);
  assert.ok(f.px(256, 256).a > 240, "miolo opaco");
});

test("encaixe + margem/contorno: vídeo paisagem continua inteiro e cercado de branco", async () => {
  const src = await makeVideo(dir, "deco2", { width: 1280, height: 720, seconds: 2 });
  const out = join(dir, "deco2.webp");
  await new AnimationProcessor({ fit: "encaixe", deco: { marginPx: 16, strokePx: 8 } }).process(src, seg(2), out);
  const f = await firstFrame(out);
  assert.equal(f.px(256, 30).a, 0, "acima do vídeo paisagem fica transparente");
  assert.equal(f.px(4, 256).a, 0, "margem lateral transparente");
  const side = f.px(19, 256);
  assert.ok(side.a > 240 && side.r > 220, `contorno lateral branco: ${JSON.stringify(side)}`);
});

test("primeiro quadro: blackdetect só conta preto que começa no 0", () => {
  assert.equal(parseLeadingBlack("[blackdetect @ 0x1] black_start:0 black_end:1.0 black_duration:1.0"), 1);
  assert.equal(parseLeadingBlack("[blackdetect @ 0x1] black_start:2.5 black_end:3 black_duration:0.5"), 0);
  assert.equal(parseLeadingBlack("nada"), 0);
});

test("primeiro quadro: vídeo que começa preto → trecho automático pula o preto; figurinha não começa preta; áudio sincronizado", async () => {
  const black = await leadingBlackSec(blackStart);
  assert.ok(black > 0.8 && black < 1.3, `preto detectado: ${black}`);
  const pkg = await new SoundStickerComposer().compose("bs", blackStart, join(dir, "bs"));
  assert.ok(pkg.segment.startSec > 0.8 && pkg.segment.startSec < 1.3, `início ${pkg.segment.startSec}`);
  assert.ok(Math.abs(pkg.segment.durationSec - (4 - pkg.segment.startSec)) < 0.05);
  const f = await firstFrame(pkg.animation.path);
  assert.ok(f.meanLum > 40, `primeiro quadro escuro demais: ${f.meanLum}`);
  assert.ok(pkg.audio && Math.abs(pkg.audio.durationMs - pkg.animation.durationMs) <= 150, "áudio sincronizado");
});

test("primeiro quadro: trecho pedido pelo usuário é respeitado (não pula)", async () => {
  const pkg = await new SoundStickerComposer().compose("bsu", blackStart, join(dir, "bsu"), { startSec: 0 });
  assert.equal(pkg.segment.startSec, 0);
  assert.equal(pkg.segment.origin, "user");
});

test("primeiro quadro: vídeo que não começa preto não muda", async () => {
  const src = await makeVideo(dir, "normal-start", { seconds: 3 });
  const pkg = await new SoundStickerComposer().compose("ns", src, join(dir, "ns"));
  assert.equal(pkg.segment.startSec, 0);
});

test("fps mínimo: withMinFps tira candidatos abaixo; política sem mudança é a mesma", () => {
  assert.equal(withMinFps(DEFAULT_RATE_POLICY, 6), DEFAULT_RATE_POLICY);
  assert.deepEqual(withMinFps(LONG_MOTION_RATE_POLICY, 8).fpsCandidates, [8]);
  const p = withMinFps(DEFAULT_RATE_POLICY, 12);
  assert.deepEqual(p.fpsCandidates, [15, 12]);
  assert.equal(p.startFps, 12);
  assert.deepEqual(withMinFps(LONG_MOTION_RATE_POLICY, 15).fpsCandidates, [15]);
});

test("fps mínimo 8: movimento intenso não cai para 6 fps e continua ≤ 500 KB", async () => {
  const src = await makeVideo(dir, "heavy-minfps", { width: 720, height: 1280, seconds: 10, pattern: "heavy" });
  const pkg = await new SoundStickerComposer({ minFps: 8 }).compose("mf", src, join(dir, "mf"));
  assert.ok(pkg.animation.fps >= 8, `fps ${pkg.animation.fps}`);
  assert.ok(pkg.animation.sizeBytes <= 500 * 1024);
});

const savedEnv = { ...process.env };
afterEach(() => {
  for (const k of ["STICKER_MARGIN_PX", "STICKER_STROKE_PX", "STICKER_MIN_FPS"]) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
});

test("config: padrões mantêm o comportamento atual; valores fora da faixa são recusados", () => {
  for (const k of ["STICKER_MARGIN_PX", "STICKER_STROKE_PX", "STICKER_MIN_FPS"]) delete process.env[k];
  const c = loadConfig();
  assert.deepEqual([c.stickerMarginPx, c.stickerStrokePx, c.stickerMinFps], [0, 0, 6]);
  process.env.STICKER_MARGIN_PX = "16";
  process.env.STICKER_STROKE_PX = "8";
  process.env.STICKER_MIN_FPS = "8";
  const g = loadConfig();
  assert.deepEqual([g.stickerMarginPx, g.stickerStrokePx, g.stickerMinFps], [16, 8, 8]);
  for (const [k, v] of [["STICKER_MARGIN_PX", "65"], ["STICKER_STROKE_PX", "-1"], ["STICKER_MIN_FPS", "5"], ["STICKER_MIN_FPS", "8.5"]] as const) {
    process.env[k] = v;
    assert.throws(() => loadConfig(), new RegExp(k));
    delete process.env[k];
  }
});

test("relatório de teste: corte com contorno continua dizendo corte", async () => {
  const src = await makeVideo(dir, "rep", { seconds: 2 });
  const pkg = await new SoundStickerComposer({ fit: "corte", deco: { marginPx: 16, strokePx: 8 }, maxSegmentSeconds: 2 }).compose("rep", src, join(dir, "rep"));
  const r = formatJobReport(pkg, 1000);
  assert.match(r, /corte \(preenche o quadro\) · com contorno branco/);
});
