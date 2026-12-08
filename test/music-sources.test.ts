import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { LocalLibrarySource, parseLibraryFileName } from "../src/music/sources/LocalLibrarySource.ts";
import { MusicError } from "../src/music/errors.ts";
import { tempDir } from "./helpers.ts";

test("biblioteca local: nome 'Artista - Título.ext', formatos aceitos", () => {
  assert.deepEqual(parseLibraryFileName("Blue Sky - Moonlight Drive.mp3"), { file: "Blue Sky - Moonlight Drive.mp3", artist: "Blue Sky", title: "Moonlight Drive" });
  assert.equal(parseLibraryFileName("sem-separador.mp3"), undefined);
  assert.equal(parseLibraryFileName("A - B.flac"), undefined);
});

test("biblioteca local: acha, copia, respeita o limite; pasta ausente = vazia", async () => {
  const dir = await tempDir();
  const lib = join(dir, "music");
  await mkdir(lib);
  await writeFile(join(lib, "Blue Sky - Moonlight Drive.mp3"), "mp3data");
  await writeFile(join(lib, "Outro - Nada a ver.ogg"), "x");
  const src = new LocalLibrarySource({ dir: lib, probeDuration: async () => 200 });
  const found = await src.find({ text: "blue sky moonlight drive", label: "texto" });
  assert.deepEqual(found.map((c) => [c.title, c.durationSec, c.downloadAllowed, (typeof c.license === "object" ? c.license.kind : c.license)]), [["Moonlight Drive", 200, true, "owner"]]);
  const out = join(dir, "out");
  await mkdir(out);
  const f = await src.fetch(found[0]!, out, 1024);
  assert.equal(await readFile(f.path, "utf8"), "mp3data");
  await assert.rejects(src.fetch(found[0]!, out, 3), (e: unknown) => e instanceof MusicError && e.code === "TOO_LARGE");
  assert.deepEqual(await new LocalLibrarySource({ dir: join(dir, "nao-existe") }).find({ text: "x", label: "texto" }), []);
});
