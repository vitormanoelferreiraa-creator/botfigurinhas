/**
 * Openverse: única fonte externa de catálogo do .msc. A API é falsa (fetch
 * injetado) e os arquivos vêm de um servidor local. Nenhum teste acessa a
 * internet.
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { createServer, request as httpRequest, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { ffmpeg } from "../src/media/ffmpeg.ts";
import { HttpError, MusicError, type MusicErrorCode } from "../src/music/errors.ts";
import { isBlockedAddress, SafeDownloader } from "../src/music/SafeDownloader.ts";
import { SourceGuard } from "../src/music/SourceGuard.ts";
import { OpenverseSource, openverseLicense } from "../src/music/sources/OpenverseSource.ts";
import { MusicService } from "../src/music/MusicService.ts";
import { buildMusicModule } from "../src/music/index.ts";
import { loadMusicConfig } from "../src/music/config.ts";
import { MUSIC_MESSAGES } from "../src/music/messages.ts";
import type { FetchLike } from "../src/music/http.ts";
import type { AudioPreparer, MusicChatPort } from "../src/music/types.ts";
import type { InboundEvent } from "../src/bot/events.ts";
import { silentLogger } from "../src/util/logger.ts";
import { tempDir } from "./helpers.ts";

const rejectsWith = (p: Promise<unknown>, code: MusicErrorCode) => assert.rejects(p, (e: unknown) => e instanceof MusicError && e.code === code, code);
const GROUP = "120363000000000001@g.us";

// ---------- servidor de arquivos local ----------
const files = new Map<string, { type: string; body: Buffer }>();
const server = createServer((req: IncomingMessage, res: ServerResponse) => {
  const f = files.get(req.url ?? "");
  if (!f) return void res.writeHead(404).end();
  res.writeHead(200, { "content-type": f.type, "content-length": f.body.length }).end(f.body);
});
await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
const PORT = (server.address() as AddressInfo).port;
after(() => server.close());
const fileUrl = (host: string, path: string) => `http://${host}:${PORT}${path}`;
const localDownloader = () =>
  new SafeDownloader({
    resolve: async () => [{ address: "127.0.0.1", family: 4 }],
    isBlocked: (ip) => ip !== "127.0.0.1" && isBlockedAddress(ip),
    request: (u, o, cb) => httpRequest(u, o, cb),
    protocols: ["http:"],
    ports: [String(PORT)],
  });

/** Resultado do Openverse com os campos que o bot usa. */
const ov = (over: Record<string, unknown> = {}) => ({
  id: "ov-1",
  title: "Moonlight Drive",
  creator: "Blue Sky",
  duration: 200_000,
  source: "jamendo",
  license: "by",
  license_url: "https://creativecommons.org/licenses/by/4.0/",
  url: fileUrl("prod-1.storage.jamendo.com", "/1.mp3"),
  foreign_landing_url: "https://www.jamendo.com/track/1",
  ...over,
});

/** API falsa: devolve `results` e registra as URLs consultadas. */
function fakeApi(results: unknown[] | (() => Response)) {
  const urls: string[] = [];
  const fn: FetchLike = async (url) => {
    urls.push(url);
    return typeof results === "function" ? results() : Response.json({ result_count: results.length, results });
  };
  return { fn, urls };
}

const source = (fn: FetchLike, over: { domains?: string[]; sources?: string[]; cooldownMs?: number } = {}) =>
  new OpenverseSource({
    sources: over.sources ?? ["jamendo", "wikimedia_audio"],
    downloadDomains: over.domains ?? ["jamendo.com", "wikimedia.org"],
    guard: new SourceGuard({ timeoutMs: 2000, cooldownMs: over.cooldownMs ?? 60_000 }),
    downloadGuard: new SourceGuard({ timeoutMs: 5000, cooldownMs: 0 }),
    downloader: localDownloader(),
    fetch: fn,
  });

// ---------- licença ----------
test("licença: URL aceita E igual ao campo license; o resto é recusado", () => {
  assert.equal(openverseLicense({ license: "by-sa", license_url: "https://creativecommons.org/licenses/by-sa/3.0/" })?.kind, "cc");
  assert.equal(openverseLicense({ license: "by-nc-nd", license_url: "https://creativecommons.org/licenses/by-nc-nd/3.0/" })?.kind, "cc");
  assert.equal(openverseLicense({ license: "cc0", license_url: "https://creativecommons.org/publicdomain/zero/1.0/" })?.kind, "cc0");
  assert.equal(openverseLicense({ license: "pdm", license_url: "https://creativecommons.org/publicdomain/mark/1.0/" })?.kind, "cc0");
  assert.equal(openverseLicense({ license: "by", license_url: "https://creativecommons.org/licenses/by-nd/4.0/" }), undefined, "campos divergentes");
  assert.equal(openverseLicense({ license: "sampling+", license_url: "https://creativecommons.org/licenses/sampling+/1.0/" }), undefined);
  assert.equal(openverseLicense({ license: "by", license_url: null }), undefined);
  assert.equal(openverseLicense({ license: "by", license_url: "https://exemplo.com/licenca" }), undefined);
});

// ---------- busca ----------
test("busca: consulta só os acervos configurados e lê título, autor, duração, licença, origem e página", async () => {
  const api = fakeApi([ov(), ov({ id: "fs-1", source: "freesound", title: "Moonlight Drive" })]);
  const found = await source(api.fn).find({ text: "blue sky moonlight drive", label: "texto" });
  const u = new URL(api.urls[0]!);
  assert.equal(u.origin + u.pathname, "https://api.openverse.org/v1/audio/");
  assert.deepEqual([u.searchParams.get("q"), u.searchParams.get("page_size"), u.searchParams.get("source")], ["blue sky moonlight drive", "20", "jamendo,wikimedia_audio"]);
  assert.equal(found.length, 1, "freesound fica de fora");
  const c = found[0]!;
  assert.deepEqual(
    [c.sourceId, c.key, c.title, c.artist, c.durationSec, c.downloadAllowed, c.origin, c.shareUrl, (typeof c.license === "object" ? c.license.kind : c.license), c.fileUrl],
    ["openverse", "ov-1", "Moonlight Drive", "Blue Sky", 200, true, "jamendo", "https://www.jamendo.com/track/1", "cc", fileUrl("prod-1.storage.jamendo.com", "/1.mp3")],
  );
});

test("busca: cada tentativa vira uma consulta — título/artista por campo, senão texto (q)", async () => {
  const api = fakeApi([ov()]);
  const src = source(api.fn);
  await src.find({ text: "Blue Sky Moonlight Drive", artist: "Blue Sky", title: "Moonlight Drive", label: "artista+título" });
  await src.find({ text: "Moonlight Drive", title: "Moonlight Drive", label: "título" });
  await src.find({ text: "Moonlight Drive", label: "texto" });
  const p = api.urls.map((u) => new URL(u).searchParams);
  assert.deepEqual([p[0]!.get("creator"), p[0]!.get("title"), p[0]!.get("q")], ["Blue Sky", "Moonlight Drive", null]);
  assert.deepEqual([p[1]!.get("creator"), p[1]!.get("title"), p[1]!.get("q")], [null, "Moonlight Drive", null]);
  assert.deepEqual([p[2]!.get("creator"), p[2]!.get("title"), p[2]!.get("q")], [null, null, "Moonlight Drive"]);
});

test("busca: arquivo fora dos domínios, endereço com IP, sem autor ou com licença divergente → não liberada", async () => {
  const api = fakeApi([
    ov({ id: "a", url: fileUrl("cdn.outro.com", "/a.mp3") }),
    ov({ id: "b", url: `http://127.0.0.1:${PORT}/b.mp3` }),
    ov({ id: "c", creator: "  " }),
    ov({ id: "d", url: null }),
    ov({ id: "e", license: "by", license_url: "https://creativecommons.org/licenses/by-nd/4.0/" }),
  ]);
  const found = await source(api.fn).find({ text: "x", label: "texto" });
  assert.deepEqual(found.map((c) => [c.key, c.downloadAllowed, !!c.fileUrl, (typeof c.license === "object" ? c.license.kind : c.license)]), [
    ["a", false, false, "cc"],
    ["b", false, false, "cc"],
    ["c", false, true, "cc"],
    ["d", false, false, "cc"],
    ["e", true, true, undefined],
  ]);
});

test("busca: 429 do Openverse pausa a fonte (sem novas consultas); erro de rede vira falha da fonte", async () => {
  const api = fakeApi(() => new Response("{}", { status: 429 }));
  const src = source(api.fn);
  await assert.rejects(src.find({ text: "x", label: "texto" }), (e: unknown) => e instanceof HttpError && e.status === 429);
  await assert.rejects(src.find({ text: "x", label: "texto" }));
  assert.equal(api.urls.length, 1, "em pausa: não chama a API");
  const down = source(async () => { throw new TypeError("fetch failed"); });
  await assert.rejects(down.find({ text: "x", label: "texto" }), TypeError);
});

// ---------- download ----------
test("download: baixa o arquivo da faixa pelo SafeDownloader; sem arquivo liberado → 404", async () => {
  const body = Buffer.concat([Buffer.from("ID3\x04\x00\x00\x00\x00\x00\x00\x00\x00", "latin1"), Buffer.alloc(500, 1)]);
  files.set("/1.mp3", { type: "audio/mpeg", body });
  const src = source(fakeApi([ov()]).fn);
  const [c] = await src.find({ text: "x", label: "texto" });
  const dir = await tempDir();
  const f = await src.fetch(c!, dir, 1e6);
  assert.deepEqual([f.bytes, f.mimetype], [body.length, "audio/mpeg"]);
  assert.deepEqual(await readFile(f.path), body);
  await assert.rejects(src.fetch({ ...c!, fileUrl: undefined } as typeof c & {}, dir, 1e6), (e: unknown) => e instanceof HttpError && e.status === 404);
});

test("serviço com Openverse: escolhe a faixa certa; arquivo removido ou fora dos domínios → DOWNLOAD_UNAVAILABLE; sem licença → NOT_AUTHORIZED", async () => {
  files.set("/certa.mp3", { type: "audio/mpeg", body: Buffer.concat([Buffer.from("ID3\x04\x00\x00\x00\x00\x00\x00\x00\x00", "latin1"), Buffer.alloc(100, 1)]) });
  const pass: AudioPreparer = { prepare: async (f) => ({ ...f, durationSec: 200, converted: false }) };
  const svc = (results: unknown[]) => new MusicService({ sources: [source(fakeApi(results).fn)], preparer: pass, maxBytes: 1e6, maxDurationSec: 600 });
  const results = [
    ov({ id: "outra", title: "Moonlight", creator: "Outro Artista", url: fileUrl("prod-1.storage.jamendo.com", "/x.mp3") }),
    ov({ id: "certa", url: fileUrl("prod-1.storage.jamendo.com", "/certa.mp3") }),
  ];
  const a = await svc(results).obtain("Blue Sky - Moonlight Drive", await tempDir());
  assert.equal(a.candidate.key, "certa");
  await rejectsWith(svc([ov({ url: fileUrl("prod-1.storage.jamendo.com", "/sumiu.mp3") })]).obtain("Blue Sky - Moonlight Drive", await tempDir()), "DOWNLOAD_UNAVAILABLE");
  await rejectsWith(svc([ov({ url: fileUrl("cdn.outro.com", "/a.mp3") })]).obtain("Blue Sky - Moonlight Drive", await tempDir()), "DOWNLOAD_UNAVAILABLE");
  await rejectsWith(svc([ov({ license_url: null })]).obtain("Blue Sky - Moonlight Drive", await tempDir()), "NOT_AUTHORIZED");
});

// ---------- ponta a ponta ----------
class FakeChat implements MusicChatPort {
  readonly calls: Array<[string, ...unknown[]]> = [];
  async sendText(_c: string, body: string) { this.calls.push(["text", body]); return "t"; }
  async sendReaction(_c: string, _id: string, emoji: string) { this.calls.push(["react", emoji]); }
  async markRead() {}
  async sendAudio(_c: string, path: string, o: { mimetype: string; seconds?: number }) { this.calls.push(["audio", o.mimetype, o.seconds, (await readFile(path)).subarray(0, 3).toString("latin1")]); return "a"; }
  texts() { return this.calls.filter((c) => c[0] === "text").map((c) => c[1] as string); }
  order() { return this.calls.map((c) => (c[0] === "react" ? `react:${c[1]}` : c[0])); }
}
let n = 0;
const ev = (body: string): InboundEvent => ({ kind: "text", from: "5511999999999@s.whatsapp.net", chatId: GROUP, messageId: `O${++n}`, body });

async function tone(args: string[], name: string): Promise<Buffer> {
  const p = join(await tempDir(), name);
  await ffmpeg(["-f", "lavfi", "-i", "sine=frequency=440:duration=2", ...args, p], 60_000);
  return readFile(p);
}

function moduleWith(results: unknown[], chat: MusicChatPort, dir: string) {
  return buildMusicModule({
    chat,
    allowedChats: new Set([GROUP]),
    logger: silentLogger,
    config: loadMusicConfig(dir, { MUSIC_ENABLED: "1", MUSIC_ARCHIVE_ENABLED: "0" }),
    fetch: fakeApi(results).fn,
    downloader: localDownloader(),
  })!;
}

test("ponta a ponta: pedido → Openverse → download seguro → ffprobe → áudio → créditos com atribuição → ✅", async () => {
  files.set("/moonlight.mp3", { type: "audio/mpeg", body: await tone(["-c:a", "libmp3lame"], "a.mp3") });
  const chat = new FakeChat();
  const bot = moduleWith([ov({ duration: 2000, license: "by-sa", license_url: "https://creativecommons.org/licenses/by-sa/3.0/", url: fileUrl("prod-1.storage.jamendo.com", "/moonlight.mp3") })], chat, await tempDir());
  await bot.handle(ev("Blue Sky - Moonlight Drive.msc"));
  assert.deepEqual(chat.order(), ["react:⏳", "audio", "text", "react:✅"]);
  assert.deepEqual(chat.calls.find((c) => c[0] === "audio"), ["audio", "audio/mpeg", 2, "ID3"]);
  assert.match(chat.texts()[0]!, /Moonlight Drive\* — Blue Sky \(0:02\)\nFonte: Jamendo via Openverse · https:\/\/www\.jamendo\.com\/track\/1\nLicença: CC BY-SA 3\.0/);
});

test("ponta a ponta: Wikimedia em OGG/Vorbis é convertido para MP3; com licença ND, nunca (recusa sem enviar)", async () => {
  files.set("/sonata.ogg", { type: "application/ogg", body: await tone(["-c:a", "libvorbis"], "a.ogg") });
  const wiki = (over: Record<string, unknown>) =>
    ov({ id: "wm-1", title: "Sonata", creator: "Orquestra Livre", duration: 2000, source: "wikimedia_audio", url: fileUrl("upload.wikimedia.org", "/sonata.ogg"), foreign_landing_url: "https://commons.wikimedia.org/wiki/File:Sonata.ogg", ...over });

  const chat = new FakeChat();
  await moduleWith([wiki({ license: "by-sa", license_url: "https://creativecommons.org/licenses/by-sa/4.0/" })], chat, await tempDir()).handle(ev("Orquestra Livre - Sonata.msc"));
  assert.deepEqual(chat.order(), ["react:⏳", "audio", "text", "react:✅"]);
  const audio = chat.calls.find((c) => c[0] === "audio")!;
  assert.equal(audio[1], "audio/mpeg", "convertido para MP3");
  assert.match(chat.texts()[0]!, /Fonte: Wikimedia Commons via Openverse/);

  const nd = new FakeChat();
  await moduleWith([wiki({ license: "by-nd", license_url: "https://creativecommons.org/licenses/by-nd/4.0/" })], nd, await tempDir()).handle(ev("Orquestra Livre - Sonata.msc"));
  assert.ok(!nd.calls.some((c) => c[0] === "audio"));
  assert.deepEqual(nd.texts(), [MUSIC_MESSAGES.errors.NOT_AUTHORIZED]);
});
