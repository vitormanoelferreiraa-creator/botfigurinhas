import { test, before } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { readFile, readdir } from "node:fs/promises";
import { SoundStickerComposer } from "../src/media/SoundStickerComposer.ts";
import { QualityMeter } from "../src/media/QualityMeter.ts";
import { StickerValidator, STICKER_LIMITS, parseOggOpus } from "../src/media/StickerValidator.ts";
import { makeVideo, tempDir, type VideoSpec } from "./helpers.ts";

/**
 * Matriz de aceitação: duração, qualidade (SSIM/PSNR contra o original),
 * fluidez, sincronia, tamanho e compatibilidade com o formato do WhatsApp.
 * Sem `maxSegmentSeconds`: usa o padrão de produção (10 s).
 */
let dir: string;
const composer = new SoundStickerComposer({ qualityMeter: new QualityMeter() });
const validator = new StickerValidator();

before(async () => {
  dir = await tempDir("sticker-quality-");
});

interface Case {
  name: string;
  spec: VideoSpec;
  /** SSIM mínimo nos mesmos instantes (qualidade de imagem). */
  minSsim: number;
}

const CASES: Case[] = [
  { name: "10 s, paisagem 1280x720, com áudio", spec: { width: 1280, height: 720, seconds: 10 }, minSsim: 0.9 },
  { name: "15 s, pouco movimento, com áudio", spec: { width: 720, height: 1280, seconds: 15, pattern: "still" }, minSsim: 0.95 },
  { name: "30 s, muito movimento, com áudio", spec: { width: 720, height: 1280, seconds: 30, pattern: "motion" }, minSsim: 0.8 },
  { name: "baixa resolução 320x240", spec: { width: 320, height: 240, seconds: 10 }, minSsim: 0.9 },
  { name: "alta resolução 1920x1080", spec: { width: 1920, height: 1080, seconds: 12 }, minSsim: 0.9 },
  { name: "sem áudio", spec: { width: 640, height: 360, seconds: 10, audio: "none" }, minSsim: 0.9 },
];

for (const [i, c] of CASES.entries()) {
  test(`qualidade: ${c.name}`, { timeout: 300_000 }, async () => {
    const src = await makeVideo(dir, `q${i}`, c.spec);
    const work = join(dir, `q${i}`);
    const t0 = Date.now();
    const pkg = await composer.compose(`q${i}`, src, work);
    const ms = Date.now() - t0;
    const a = pkg.animation;

    // Duração: 10 s (máximo do WhatsApp) para vídeos ≥ 10 s; se reduzir, tem que vir marcado.
    if (pkg.segment.limitedBy) {
      assert.equal(pkg.segment.limitedBy.requestedDurationSec, 10);
      assert.ok(pkg.segment.durationSec < 10);
    } else {
      assert.equal(pkg.segment.durationSec, 10, "trecho de 10 s");
      assert.ok(Math.abs(a.durationMs - 10_000) <= 100, `animação com ${a.durationMs} ms`);
    }
    assert.ok(a.durationMs <= STICKER_LIMITS.animatedMaxDurationMs);

    // Compatibilidade: WebP animado 512x512, ≤ 500 KB, loop infinito, quadros ≥ 8 ms.
    const report = validator.validateAnimation(await readFile(a.path), { maxDurationMs: pkg.segment.durationSec * 1000 });
    assert.deepEqual(report.errors, []);
    assert.equal(report.info?.loopCount, 0);
    assert.ok(a.sizeBytes <= STICKER_LIMITS.animatedMaxBytes);

    // Fluidez: sem acelerar e sem duplicar quadros — quadros = fps x duração.
    assert.ok(a.fps >= 8);
    assert.ok(Math.abs(a.frameCount - a.fps * pkg.segment.durationSec) <= 1, `${a.frameCount} quadros a ${a.fps} fps`);

    // Qualidade objetiva contra o original (mesmo trecho, enquadramento e escala).
    assert.ok(a.metrics, "métricas medidas");
    assert.ok(a.metrics.ssim >= c.minSsim, `SSIM ${a.metrics.ssim}`);
    assert.ok(a.metrics.psnr > 20, `PSNR ${a.metrics.psnr}`);

    // Sincronia com o áudio (quando há trilha).
    if (c.spec.audio === "none") {
      assert.equal(pkg.audio, null);
    } else {
      assert.ok(pkg.audio);
      const ogg = parseOggOpus(await readFile(pkg.audio.path));
      assert.ok(Math.abs(ogg.durationMs - a.durationMs) <= 150, `áudio ${ogg.durationMs} ms x animação ${a.durationMs} ms`);
    }

    // Estabilidade: custo limitado e nenhum temporário esquecido.
    assert.ok((a.encoder?.attempts.length ?? 99) <= 6);
    const leftovers = (await readdir(work)).filter((f) => f.endsWith(".tmp") || f.startsWith("qm.") || f.endsWith(".wav"));
    assert.deepEqual(leftovers, []);

    console.log(JSON.stringify({
      caso: c.name, duracaoOrigem: pkg.segment.sourceDurationSec, duracaoFinal: a.durationMs / 1000,
      fpsOrigem: a.encoder?.source?.fps, fps: a.fps, resOrigem: `${c.spec.width}x${c.spec.height}`, res: `${a.width}x${a.height}`,
      kb: Math.round(a.sizeBytes / 1024), qualidade: a.quality, ssim: a.metrics.ssim, psnr: a.metrics.psnr,
      ssimTemporal: a.metrics.ssimTemporal, encodes: a.encoder?.attempts.length, ms, limitado: !!pkg.segment.limitedBy,
    }));
  });
}
