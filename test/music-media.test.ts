/**
 * E2: validação (assinatura + ffprobe) e preparo/conversão do áudio, com
 * arquivos REAIS gerados pelo ffmpeg do projeto.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { ffmpeg, probe } from "../src/media/ffmpeg.ts";
import { MusicError, type MusicErrorCode } from "../src/music/errors.ts";
import { parseLicenseUrl } from "../src/music/licensePolicy.ts";
import { deliveryMimetype, MusicProcessor, type ConvertToMp3 } from "../src/music/MusicProcessor.ts";
import { MusicValidator, sniffAudioFormat, type ProbeFn, type ValidatedAudio } from "../src/music/MusicValidator.ts";
import { tempDir } from "./helpers.ts";

const CC_BY = parseLicenseUrl("http://creativecommons.org/licenses/by/4.0/")!;
const CC_BY_ND = parseLicenseUrl("http://creativecommons.org/licenses/by-nd/4.0/")!;
const rejectsWith = (p: Promise<unknown>, code: MusicErrorCode) => assert.rejects(p, (e: unknown) => e instanceof MusicError && e.code === code, code);

const realProbe: ProbeFn = async (p) => {
  const r = await probe(p);
  return { durationSec: r.durationSec, audio: r.audio, hasVideo: !!r.video };
};
const realConvert: ConvertToMp3 = async (i, o) => {
  await ffmpeg(["-i", i, "-map", "0:a:0", "-vn", "-c:a", "libmp3lame", "-b:a", "192k", "-ar", "44100", o], 60_000);
};

/** Gera um tom de `sec` segundos no formato pedido. */
async function tone(dir: string, name: string, sec: number, codecArgs: string[]): Promise<string> {
  const out = join(dir, name);
  await ffmpeg(["-f", "lavfi", "-i", `sine=frequency=440:duration=${sec}`, ...codecArgs, out], 60_000);
  return out;
}
const validator = (over: { maxBytes?: number; maxDurationSec?: number } = {}) =>
  new MusicValidator({ probe: realProbe, maxBytes: over.maxBytes ?? 16 * 1024 * 1024, maxDurationSec: over.maxDurationSec ?? 600 });

test("assinatura: reconhece os formatos de áudio e recusa o resto", () => {
  const b = (...x: number[]) => Uint8Array.from(x);
  const s = (t: string) => Uint8Array.from(Buffer.from(t, "latin1"));
  assert.equal(sniffAudioFormat(s("ID3\x04\x00")), "mp3");
  assert.equal(sniffAudioFormat(b(0xff, 0xfb, 0x90, 0x00)), "mp3");
  assert.equal(sniffAudioFormat(b(0xff, 0xf1, 0x50, 0x80)), "aac");
  assert.equal(sniffAudioFormat(s("OggS\x00\x02")), "ogg");
  assert.equal(sniffAudioFormat(s("fLaC\x00\x00")), "flac");
  assert.equal(sniffAudioFormat(s("RIFF\x24\x00\x00\x00WAVEfmt ")), "wav");
  assert.equal(sniffAudioFormat(s("\x00\x00\x00\x20ftypM4A ")), "m4a");
  assert.equal(sniffAudioFormat(s("<!DOCTYPE html><html>")), undefined);
  assert.equal(sniffAudioFormat(s("{\"error\":1}")), undefined);
  assert.equal(sniffAudioFormat(b()), undefined);
});

test("validador: MP3 real aprovado com duração e codec medidos", async () => {
  const dir = await tempDir();
  const v = await validator().validate(await tone(dir, "a.mp3", 2, ["-c:a", "libmp3lame"]));
  assert.equal(v.format, "mp3");
  assert.equal(v.codec, "mp3");
  assert.ok(Math.abs(v.durationSec - 2) < 0.2, String(v.durationSec));
  assert.ok(v.bytes > 0);
});

test("validador: página HTML, arquivo vazio, lixo com cabeçalho de MP3 e vídeo → INVALID_AUDIO", async () => {
  const dir = await tempDir();
  const html = join(dir, "html.mp3");
  await writeFile(html, "<!DOCTYPE html><html><body>404 Not Found</body></html>");
  await rejectsWith(validator().validate(html), "INVALID_AUDIO");
  const empty = join(dir, "vazio.mp3");
  await writeFile(empty, "");
  await rejectsWith(validator().validate(empty), "INVALID_AUDIO");
  const junk = join(dir, "lixo.mp3");
  await writeFile(junk, Buffer.concat([Buffer.from("ID3\x04\x00\x00\x00\x00\x00\x00", "latin1"), Buffer.alloc(2000, 7)]));
  await rejectsWith(validator().validate(junk), "INVALID_AUDIO");
  await rejectsWith(validator().validate(join(dir, "nao-existe.mp3")), "INVALID_AUDIO");
  const video = join(dir, "video.m4a");
  await ffmpeg(["-f", "lavfi", "-i", "testsrc=size=64x64:rate=10:duration=1", "-f", "lavfi", "-i", "sine=duration=1", "-c:v", "libx264", "-c:a", "aac", "-shortest", "-f", "mp4", video], 60_000);
  await rejectsWith(validator().validate(video), "INVALID_AUDIO");
});

test("validador: acima do tamanho → TOO_LARGE; acima da duração → TOO_LONG", async () => {
  const dir = await tempDir();
  const f = await tone(dir, "a.mp3", 3, ["-c:a", "libmp3lame"]);
  await rejectsWith(validator({ maxBytes: 100 }).validate(f), "TOO_LARGE");
  await rejectsWith(validator({ maxDurationSec: 1 }).validate(f), "TOO_LONG");
});

test("mimetype de entrega: só converte o que o WhatsApp não toca direto", () => {
  const v = (format: ValidatedAudio["format"], codec: string) => deliveryMimetype({ format, codec });
  assert.equal(v("mp3", "mp3"), "audio/mpeg");
  assert.equal(v("m4a", "aac"), "audio/mp4");
  assert.equal(v("ogg", "opus"), "audio/ogg; codecs=opus");
  for (const [f, c] of [["flac", "flac"], ["wav", "pcm_s16le"], ["ogg", "vorbis"], ["aac", "aac"], ["m4a", "alac"]] as const) assert.equal(v(f, c), undefined, `${f}/${c}`);
});

test("processador: MP3, M4A/AAC e OGG/Opus vão sem alteração (mesmo arquivo)", async () => {
  const dir = await tempDir();
  let converted = 0;
  const p = new MusicProcessor({ validator: validator(), convert: async () => void converted++ });
  for (const [name, args, mime] of [
    ["a.mp3", ["-c:a", "libmp3lame"], "audio/mpeg"],
    ["a.m4a", ["-c:a", "aac", "-f", "mp4"], "audio/mp4"],
    ["a.ogg", ["-c:a", "libopus"], "audio/ogg; codecs=opus"],
  ] as const) {
    const path = await tone(dir, name, 1, [...args]);
    const r = await p.prepare({ path, mimetype: "application/octet-stream", bytes: 0 }, CC_BY_ND, dir);
    assert.equal(r.path, path, name);
    assert.equal(r.mimetype, mime, name);
    assert.equal(r.converted, false);
    assert.ok(r.durationSec > 0.5);
  }
  assert.equal(converted, 0);
});

test("processador: FLAC/WAV são convertidos para MP3 válido; com licença ND, nunca", async () => {
  const dir = await tempDir();
  const p = new MusicProcessor({ validator: validator(), convert: realConvert });
  for (const [name, args] of [["a.flac", ["-c:a", "flac"]], ["a.wav", ["-c:a", "pcm_s16le"]]] as const) {
    const path = await tone(dir, name, 1, [...args]);
    const r = await p.prepare({ path, mimetype: "x", bytes: 0 }, CC_BY, dir);
    assert.equal(r.converted, true, name);
    assert.equal(r.mimetype, "audio/mpeg");
    assert.notEqual(r.path, path);
    assert.equal((await validator().validate(r.path)).format, "mp3");
  }
  let called = 0;
  const nd = new MusicProcessor({ validator: validator(), convert: async () => void called++ });
  const wav = await tone(dir, "nd.wav", 1, ["-c:a", "pcm_s16le"]);
  await rejectsWith(nd.prepare({ path: wav, mimetype: "x", bytes: 0 }, CC_BY_ND, dir), "NOT_AUTHORIZED");
  assert.equal(called, 0, "ND não chama o conversor");
});

test("processador: uma conversão por vez; falha na conversão → INVALID_AUDIO", async () => {
  const dir = await tempDir();
  let calls = 0;
  const fakeValidator = {
    validate: async (path: string): Promise<ValidatedAudio> =>
      path.endsWith(".mp3") ? { format: "mp3", codec: "mp3", durationSec: 1, bytes: 10 } : { format: "flac", codec: "flac", durationSec: 1, bytes: 10 },
  };
  let active = 0;
  let peak = 0;
  const p = new MusicProcessor({
    validator: fakeValidator,
    convert: async () => {
      calls++;
      active++;
      peak = Math.max(peak, active);
      await new Promise((r) => setTimeout(r, 20));
      active--;
    },
  });
  const rs = await Promise.all([1, 2, 3].map((i) => p.prepare({ path: join(dir, `${i}.flac`), mimetype: "x", bytes: 0 }, CC_BY, dir)));
  assert.equal(calls, 3);
  assert.equal(peak, 1);
  assert.ok(rs.every((r) => r.converted && r.path.endsWith("-convertido.mp3")));

  const broken = new MusicProcessor({ validator: fakeValidator, convert: async () => Promise.reject(new Error("ffmpeg saiu com código 1")) });
  await rejectsWith(broken.prepare({ path: join(dir, "x.flac"), mimetype: "x", bytes: 0 }, CC_BY, dir), "INVALID_AUDIO");
});
