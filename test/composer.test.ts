import { test, before } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { readFile } from "node:fs/promises";
import { SoundStickerComposer } from "../src/media/SoundStickerComposer.ts";
import { parseOggOpus, parseWebp } from "../src/media/StickerValidator.ts";
import { StickerError } from "../src/domain/types.ts";
import { makeVideo, tempDir } from "./helpers.ts";

let dir: string;
const composer = new SoundStickerComposer({ maxSegmentSeconds: 5 });

before(async () => {
  dir = await tempDir();
});

test("vídeo paisagem com som: WebP 512x512 animado + Opus mono sincronizados", async () => {
  const src = await makeVideo(dir, "landscape", { width: 1280, height: 720, seconds: 8 });
  const pkg = await composer.compose("j1", src, join(dir, "j1"), { startSec: 2 });

  assert.deepEqual(pkg.segment, { startSec: 2, durationSec: 5, sourceDurationSec: 8, origin: "user" });
  const webp = parseWebp(await readFile(pkg.animation.path));
  assert.equal(webp.width, 512);
  assert.equal(webp.height, 512);
  assert.ok(webp.animated && webp.frameCount > 30);
  assert.ok(pkg.animation.sizeBytes <= 500 * 1024);

  assert.ok(pkg.audio);
  const ogg = parseOggOpus(await readFile(pkg.audio.path));
  assert.equal(ogg.channels, 1);
  assert.equal(pkg.audio.silent, false);
  assert.ok(Math.abs(ogg.durationMs - 5000) <= 100, `áudio ${ogg.durationMs} ms`);
  assert.ok(Math.abs(webp.durationMs - ogg.durationMs) <= 150, "animação e áudio devem ter a mesma duração");
  // Metadados separados, ligados ao mesmo job.
  assert.equal(pkg.jobId, "j1");
  assert.notEqual(pkg.animation.sha256, pkg.audio.sha256);
});

test("vídeo retrato pesado cabe em 500 KB via escada de qualidade", async () => {
  // Movimento intenso realista (antes: ruído de autômato celular, ver teste abaixo).
  const src = await makeVideo(dir, "heavy", { width: 720, height: 1280, seconds: 6, pattern: "motion" });
  const pkg = await composer.compose("j2", src, join(dir, "j2"));
  assert.ok(pkg.animation.sizeBytes <= 500 * 1024, `${pkg.animation.sizeBytes} bytes`);
  assert.ok(pkg.animation.fps < 15 || pkg.animation.quality < 75, "deveria ter reduzido fps/qualidade");
});

test("conteúdo incompressível (ruído puro): ainda devolve figurinha válida, sem encolher a imagem", async () => {
  const src = await makeVideo(dir, "noise", { width: 720, height: 1280, seconds: 6, pattern: "noise" });
  const pkg = await composer.compose("j2n", src, join(dir, "j2n"));
  assert.ok(pkg.animation.sizeBytes <= 500 * 1024);
  assert.equal(pkg.animation.width, 512);
  assert.ok(pkg.segment.durationSec >= 1.5);
  // Se precisou encurtar, a redução fica registrada no pacote.
  // (o composer deste arquivo usa no máximo 5 s)
  if (pkg.segment.durationSec < Math.min(5, pkg.segment.sourceDurationSec) - 0.05) assert.ok(pkg.segment.limitedBy, "redução registrada no pacote");
  console.log(JSON.stringify({ durationSec: pkg.segment.durationSec, fps: pkg.animation.fps, quality: pkg.animation.quality }));
});

test("muito movimento: mantém os 10 s com fps/qualidade menores (encurtar é último recurso)", async () => {
  const src = await makeVideo(dir, "heavy10", { width: 720, height: 1280, seconds: 12, pattern: "heavy" });
  const pkg = await new SoundStickerComposer().compose("j2h", src, join(dir, "j2h"));
  assert.equal(pkg.segment.durationSec, 10, `${pkg.segment.durationSec} s`);
  assert.equal(pkg.segment.limitedBy, undefined);
  assert.ok(pkg.animation.sizeBytes <= 500 * 1024);
  assert.ok(pkg.animation.fps >= 6);
  assert.ok(pkg.audio);
  assert.ok(Math.abs(pkg.audio.durationMs - pkg.animation.durationMs) <= 150, "áudio sincronizado");
});

test("vídeo sem trilha de áudio: só animação", async () => {
  const src = await makeVideo(dir, "mute", { seconds: 3, audio: "none" });
  const pkg = await composer.compose("j3", src, join(dir, "j3"));
  assert.equal(pkg.audio, null);
  assert.equal(pkg.segment.durationSec, 3);
});

test("trilha silenciosa é marcada como silent", async () => {
  const src = await makeVideo(dir, "silence", { seconds: 4, audio: "silence" });
  const pkg = await composer.compose("j4", src, join(dir, "j4"));
  assert.ok(pkg.audio);
  assert.equal(pkg.audio.silent, true);
});

test("áudio mais curto que o vídeo é completado com silêncio (mantém sincronia)", async () => {
  const src = await makeVideo(dir, "short", { seconds: 6, audio: "short" });
  const pkg = await composer.compose("j5", src, join(dir, "j5"));
  assert.ok(pkg.audio);
  assert.ok(Math.abs(pkg.audio.durationMs - pkg.animation.durationMs) <= 150, `${pkg.audio.durationMs} vs ${pkg.animation.durationMs}`);
});

test("arquivo que não é vídeo gera StickerError amigável", async () => {
  const fake = join(dir, "fake.mp4");
  await (await import("node:fs/promises")).writeFile(fake, "isso não é um vídeo");
  await assert.rejects(composer.compose("j6", fake, join(dir, "j6")), (e: unknown) => e instanceof StickerError && e.code === "PROBE_FAILED");
});
