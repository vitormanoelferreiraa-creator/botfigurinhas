/**
 * Internet Archive como fonte de pesquisa e nomes digitados com erro. API
 * falsa (sem rede): a busca devolve itens e /metadata devolve os arquivos.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { MusicError, type MusicErrorCode } from "../src/music/errors.ts";
import { loadMusicConfig } from "../src/music/config.ts";
import { MUSIC_MESSAGES } from "../src/music/messages.ts";
import { MusicService } from "../src/music/MusicService.ts";
import { parseQuery } from "../src/music/queryParser.ts";
import { SafeDownloader } from "../src/music/SafeDownloader.ts";
import { SourceGuard } from "../src/music/SourceGuard.ts";
import { iaQuery, iaTerms, InternetArchiveSource, parseLength } from "../src/music/sources/InternetArchiveSource.ts";
import { phonetic, rankCandidates, sameToken } from "../src/music/TrackMatcher.ts";
import type { AudioCandidate, AudioPreparer } from "../src/music/types.ts";
import { tempDir } from "./helpers.ts";

const rejectsWith = (p: Promise<unknown>, code: MusicErrorCode) => assert.rejects(p, (e: unknown) => e instanceof MusicError && e.code === code, code);
const CC_BY = "https://creativecommons.org/licenses/by/4.0/";

// ---------------- nomes digitados com erro ----------------

test("interpretação: erros comuns de digitação contam como a mesma palavra; palavras curtas e diferentes não", () => {
  for (const [a, b] of [["lenon", "lennon"], ["jon", "john"], ["imajine", "imagine"], ["chororo", "xororo"], ["evidensias", "evidencias"], ["bohemiam", "bohemian"], ["rapsody", "rhapsody"], ["tarsisio", "tarcisio"], ["acordeom", "acordeon"], ["wesley", "uesley"], ["queen", "quen"], ["moonligt", "moonlight"], ["spining", "spinning"]]) {
    assert.equal(sameToken(a!, b!), true, `${a} = ${b}`);
  }
  for (const [a, b] of [["love", "live"], ["amor", "amar"], ["tela", "tele"], ["drive", "dive"], ["imagine", "imaginary"], ["beatles", "bitles"]]) {
    assert.equal(sameToken(a!, b!), false, `${a} ≠ ${b}`);
  }
  assert.equal(phonetic("chitaozinho"), phonetic("xitaozinho"));
});

const cand = (title: string, artist: string, over: Partial<AudioCandidate> = {}): AudioCandidate => ({
  sourceId: "archive",
  key: `${artist}/${title}`,
  title,
  artist,
  durationSec: 180,
  downloadAllowed: true,
  license: { kind: "cc", code: "by", url: CC_BY, nonCommercial: false, noDerivatives: false, shareAlike: false },
  ...over,
});
const pick = (q: string, c: AudioCandidate[]) => rankCandidates(parseQuery(q), c).accepted[0]?.candidate;

test("interpretação: pedidos com nome e cantor escritos errado acham a faixa certa — e nunca a de outro cantor", () => {
  const lennon = cand("Imagine", "John Lennon");
  const other = cand("Imagine", "Ariana Grande");
  assert.equal(pick("Imajine - Jon Lenon", [other, lennon]), lennon);
  assert.equal(pick("Jon Lenon - Imagine", [other, lennon]), lennon);
  assert.equal(pick("Bohemiam Rapsody - Quen", [cand("Bohemian Rhapsody", "Panic! at the Disco"), cand("Bohemian Rhapsody", "Queen")])?.artist, "Queen");
  assert.equal(pick("Monkeys Spining Monkeys - Kevin McLeod", [cand("Monkeys Spinning Monkeys", "Kevin MacLeod")])?.artist, "Kevin MacLeod");
  assert.equal(pick("imajine jon lenon", [lennon]), lennon, "texto livre, sem traço");
  assert.ok(pick("Evidencias - Chitaozinho e Xororo", [cand("Evidências", "Chitãozinho & Xororó")]));
  assert.ok(pick("Evidências - Chitão zinho e Xororó", [cand("Evidências", "Chitãozinho & Xororó")]), "palavra separada");
  assert.equal(pick("Imajine - Ariana Grande", [lennon]), undefined, "cantor diferente continua reprovado");
  assert.equal(pick("Imaginary - John Lennon", [lennon]), undefined, "título diferente não vira 'erro de digitação'");
});

// ---------------- consulta ----------------

test("consulta do Internet Archive: aproximada (~), só áudio com licença CC, sem operadores vindos do usuário", () => {
  assert.equal(iaTerms("Jon Lenon", " AND "), "(jon AND lenon~)");
  assert.equal(iaTerms("a OR b) AND creator:(*", " AND "), "(a AND or AND b AND and AND creator~)", "operadores viram palavras comuns (minúsculas)");
  const q = iaQuery({ text: "x", artist: "Kevin McLeod", title: "Monkeys Spining", label: "artista+título" })!;
  assert.equal(q, "mediatype:audio AND licenseurl:*creativecommons* AND creator:(kevin~ AND mcleod~) AND (title:(monkeys~ AND spining~) OR description:(monkeys~ AND spining~))");
  assert.match(iaQuery({ text: "imagine lennon", label: "texto" })!, /\(title:\(imagine~ lennon~\) OR creator:\(imagine~ lennon~\)\)$/);
  assert.equal(iaQuery({ text: "!!!", label: "texto" }), undefined);
  assert.deepEqual([parseLength("125.07"), parseLength("03:20"), parseLength("1:02:03"), parseLength("x"), parseLength(undefined)], [125.07, 200, 3723, undefined, undefined]);
});

// ---------------- fonte ----------------

const item = (over: Record<string, unknown> = {}, files?: unknown[]) => ({
  metadata: { identifier: "album-x", title: "Soriano - Moonlight", creator: "Soriano", licenseurl: CC_BY, subject: ["electronic", "live"], ...over },
  files: files ?? [
    { name: "01 - Soriano - Intro Moonlight.flac", format: "Flac", title: "Intro Moonlight", artist: "Soriano", length: "199.63" },
    { name: "01 - Soriano - Intro Moonlight.mp3", format: "VBR MP3", title: "Intro Moonlight", artist: "Soriano", length: "03:20" },
    { name: "01 - Soriano - Intro Moonlight.ogg", format: "Ogg Vorbis", title: "Intro Moonlight", artist: "Soriano" },
    { name: "02 - Soriano - Pour Toi.ogg", format: "Ogg Vorbis", length: "207" },
    { name: "cover.jpg", format: "JPEG" },
    { name: "album-x_spectrogram.png", format: "PNG" },
  ],
});

function fakeApi(items: Record<string, unknown>, docs = Object.keys(items)) {
  const urls: string[] = [];
  const fn = async (url: string) => {
    urls.push(url);
    const u = new URL(url);
    if (u.pathname === "/advancedsearch.php") return Response.json({ response: { docs: docs.map((identifier) => ({ identifier })) } });
    const id = decodeURIComponent(u.pathname.replace("/metadata/", ""));
    return items[id] ? Response.json(items[id]) : new Response("{}", { status: 404 });
  };
  return { fn, urls };
}
const safe = new SafeDownloader({ resolve: async () => [{ address: "93.184.216.34", family: 4 }] });
const source = (fetchFn: (u: string) => Promise<Response>, downloader: Pick<SafeDownloader, "check" | "download"> = safe) =>
  new InternetArchiveSource({
    downloadDomains: ["archive.org"],
    guard: new SourceGuard({ timeoutMs: 5000, cooldownMs: 60_000 }),
    downloadGuard: new SourceGuard({ timeoutMs: 5000, cooldownMs: 0 }),
    downloader,
    fetch: fetchFn,
  });

test("fonte: item vira uma faixa por arquivo, no melhor formato (MP3 > Ogg), com título, artista, duração e licença", async () => {
  const api = fakeApi({ "album-x": item() });
  const c = await source(api.fn).find({ text: "Moonlight Soriano", artist: "Soriano", title: "Moonlight", label: "artista+título" });
  assert.deepEqual(c.map((x) => [x.title, x.artist, x.durationSec]), [["Intro Moonlight", "Soriano", 200], ["Pour Toi", "Soriano", 207]]);
  assert.equal(c[0]!.fileUrl, "https://archive.org/download/album-x/01%20-%20Soriano%20-%20Intro%20Moonlight.mp3");
  assert.equal(c[1]!.fileUrl, "https://archive.org/download/album-x/02%20-%20Soriano%20-%20Pour%20Toi.ogg");
  assert.equal(c[0]!.shareUrl, "https://archive.org/details/album-x");
  const l0 = c[0]!.license;
  assert.equal(typeof l0 === "object" && l0.kind === "cc" && l0.code, "by");
  assert.ok(c.every((x) => x.downloadAllowed));
  const search = new URL(api.urls[0]!).searchParams;
  assert.match(search.get("q")!, /^mediatype:audio AND licenseurl:\*creativecommons\* AND creator:\(soriano~\)/);
  assert.equal(search.get("output"), "json");
});

test("fonte: sem licença aceita, item restrito ou sem artista → não liberado; metadados ficam em cache", async () => {
  const items = {
    nolicense: item({ identifier: "nolicense", licenseurl: "http://example.com/minha-licenca" }),
    restricted: item({ identifier: "restricted", "access-restricted-item": "true" }),
    noartist: item({ identifier: "noartist", creator: undefined }, [{ name: "faixa.mp3", format: "VBR MP3", title: "Faixa" }]),
  };
  const api = fakeApi(items);
  const src = source(api.fn);
  const c = await src.find({ text: "x", label: "texto" });
  assert.ok(c.length > 0);
  assert.ok(c.every((x) => !x.downloadAllowed));
  assert.equal(c.find((x) => x.key.startsWith("nolicense"))?.license, undefined);
  const before = api.urls.length;
  await src.find({ text: "x", label: "texto" });
  assert.equal(api.urls.length, before + 1, "segunda vez: só a busca (metadados do cache)");
});

test("fonte: identificador estranho é ignorado; item com erro não derruba os outros; busca fora do ar vira falha da fonte", async () => {
  const api = fakeApi({ "album-x": item() }, ["../etc/passwd", "sumiu", "album-x"]);
  const c = await source(api.fn).find({ text: "moonlight", label: "texto" });
  assert.ok(c.length > 0);
  assert.ok(!api.urls.some((u) => u.includes("passwd")));
  const down = source(async () => new Response("", { status: 503 }));
  await assert.rejects(down.find({ text: "x", label: "texto" }));
});

test("fonte: download pelo SafeDownloader, só nos domínios do archive.org", async () => {
  const calls: Array<[string, readonly string[]]> = [];
  const dl: Pick<SafeDownloader, "check" | "download"> = {
    check: (raw, domains) => safe.check(raw, domains),
    download: async (url, path, _max, domains) => {
      calls.push([url, domains]);
      await writeFile(path, "ID3");
      return { bytes: 3, domain: "archive.org", contentType: "audio/mpeg" };
    },
  };
  const src = source(fakeApi({ "album-x": item() }).fn, dl);
  const [c] = await src.find({ text: "moonlight", label: "texto" });
  const f = await src.fetch(c!, await tempDir(), 1e6);
  assert.deepEqual(calls, [[c!.fileUrl, ["archive.org"]]]);
  assert.equal(f.mimetype, "audio/mpeg");
});

// ---------------- serviço com várias fontes ----------------

test("serviço: Openverse sem resultado → Internet Archive acha a faixa com o nome escrito errado e baixa", async () => {
  const openverseEmpty = { id: "openverse", multiAttempt: true, available: () => true, find: async () => [], fetch: async () => { throw new Error("não usado"); } };
  const api = fakeApi({
    "monkeys": item({ identifier: "monkeys", title: "Monkeys Spinning Monkeys", creator: "Kevin MacLeod" }, [{ name: "Monkeys Spinning Monkeys.mp3", format: "VBR MP3", title: "Monkeys Spinning Monkeys", artist: "Kevin MacLeod", length: "125.07" }]),
    "outro": item({ identifier: "outro", creator: "Outro Artista" }, [{ name: "Monkeys Spinning Monkeys (Cover).mp3", format: "VBR MP3", title: "Monkeys Spinning Monkeys (Cover)", artist: "Outro Artista" }]),
  }, ["outro", "monkeys"]);
  const downloaded: string[] = [];
  const dl: Pick<SafeDownloader, "check" | "download"> = {
    check: (raw, domains) => safe.check(raw, domains),
    download: async (url, path) => {
      downloaded.push(url);
      await writeFile(path, "ID3");
      return { bytes: 3, domain: "archive.org", contentType: "audio/mpeg" };
    },
  };
  const pass: AudioPreparer = { prepare: async (f) => ({ ...f, durationSec: 125, converted: false }) };
  const svc = new MusicService({ sources: [openverseEmpty, source(api.fn, dl)], preparer: pass, maxBytes: 1e6, maxDurationSec: 600 });
  const got = await svc.obtain("Monkeys Spining Monkeys - Kevin McLeod", await tempDir());
  assert.deepEqual([got.candidate.sourceId, got.candidate.title, got.candidate.artist], ["archive", "Monkeys Spinning Monkeys", "Kevin MacLeod"]);
  assert.deepEqual(downloaded, ["https://archive.org/download/monkeys/Monkeys%20Spinning%20Monkeys.mp3"]);
  assert.match(MUSIC_MESSAGES.credits(got), /Fonte: Internet Archive · https:\/\/archive\.org\/details\/monkeys/);

  const none = new MusicService({ sources: [openverseEmpty, source(fakeApi({}, []).fn)], preparer: pass, maxBytes: 1e6, maxDurationSec: 600 });
  await rejectsWith(none.obtain("Proteção de Tela - Tarcísio do Acordeon", await tempDir()), "NOT_FOUND");
});

test("config: Internet Archive ligado por padrão (sem chave), pode ser desligado; domínios validados", () => {
  const c = loadMusicConfig("/d", {});
  assert.deepEqual([c.archiveEnabled, c.archiveDownloadDomains], [true, ["archive.org"]]);
  assert.equal(loadMusicConfig("/d", { MUSIC_ARCHIVE_ENABLED: "0" }).archiveEnabled, false);
  assert.throws(() => loadMusicConfig("/d", { MUSIC_ARCHIVE_DOWNLOAD_DOMAINS: "10.0.0.1" }), /MUSIC_ARCHIVE_DOWNLOAD_DOMAINS/);
});
