/**
 * Processa um vídeo local sem WhatsApp, para conferir o resultado no PC.
 *
 *   npm run cli -- caminho/do/video.mp4 [--start 2] [--end 6] [--out ./saida]
 *
 * Gera sticker.webp + audio.ogg + job.json na pasta de saída.
 */
import { resolve, join } from "node:path";
import { writeFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import { SoundStickerComposer } from "../src/media/SoundStickerComposer.ts";
import { createLogger } from "../src/util/logger.ts";

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: { start: { type: "string" }, end: { type: "string" }, out: { type: "string" }, max: { type: "string" } },
});

const input = positionals[0];
if (!input) {
  console.error("Uso: npm run cli -- <video> [--start s] [--end s] [--out dir] [--max s]");
  process.exit(1);
}
const out = resolve(values.out ?? "./saida");
const composer = new SoundStickerComposer({ logger: createLogger({ svc: "cli" }), ...(values.max ? { maxSegmentSeconds: Number(values.max) } : {}) });

const t0 = Date.now();
const pkg = await composer.compose("local", resolve(input), out, {
  startSec: values.start !== undefined ? Number(values.start) : undefined,
  endSec: values.end !== undefined ? Number(values.end) : undefined,
});
await writeFile(join(out, "job.json"), JSON.stringify(pkg, null, 2));

const kb = (n: number) => `${(n / 1024).toFixed(0)} KB`;
console.log(`\n✅ Pronto em ${((Date.now() - t0) / 1000).toFixed(1)} s`);
console.log(`Trecho:    ${pkg.segment.startSec}s → ${(pkg.segment.startSec + pkg.segment.durationSec).toFixed(2)}s (de ${pkg.segment.sourceDurationSec}s)`);
console.log(`Animação:  ${pkg.animation.path}  ${pkg.animation.width}x${pkg.animation.height}, ${pkg.animation.frameCount} quadros, ${pkg.animation.durationMs} ms, ${pkg.animation.fps} fps, q${pkg.animation.quality}, ${kb(pkg.animation.sizeBytes)}`);
if (pkg.audio) {
  console.log(`Áudio:     ${pkg.audio.path}  Opus mono 48 kHz, ${pkg.audio.durationMs} ms, ${kb(pkg.audio.sizeBytes)}${pkg.audio.silent ? " (silencioso — não será enviado)" : ""}`);
} else {
  console.log("Áudio:     (o vídeo não tem trilha de áudio)");
}
