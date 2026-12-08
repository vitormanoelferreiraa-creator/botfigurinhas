/**
 * E3: links diretos com proteção anti-SSRF (SafeDownloader + DirectUrlSource).
 * Tudo local: um servidor HTTP em 127.0.0.1 e um "DNS" falso. Nenhum teste
 * acessa a internet.
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { createServer, request as httpRequest, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { existsSync } from "node:fs";
import { mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { ffmpeg } from "../src/media/ffmpeg.ts";
import { HttpError, MusicError, type MusicErrorCode } from "../src/music/errors.ts";
import { isBlockedAddress, matchDomain, normalizeDomain, SafeDownloader, type Resolver } from "../src/music/SafeDownloader.ts";
import { DirectUrlSource, titleFromUrl } from "../src/music/sources/DirectUrlSource.ts";
import { SourceGuard } from "../src/music/SourceGuard.ts";
import { MusicService } from "../src/music/MusicService.ts";
import { MusicBot } from "../src/music/MusicBot.ts";
import { parseMusicCommand, directUrlOf } from "../src/music/command.ts";
import { loadMusicConfig, describeMusicConfig } from "../src/music/config.ts";
import { buildMusicModule } from "../src/music/index.ts";
import { MUSIC_MESSAGES } from "../src/music/messages.ts";
import type { AudioPreparer, MusicChatPort } from "../src/music/types.ts";
import type { InboundEvent } from "../src/bot/events.ts";
import { silentLogger } from "../src/util/logger.ts";
import { tempDir } from "./helpers.ts";

const rejectsWith = (p: Promise<unknown>, code: MusicErrorCode) => assert.rejects(p, (e: unknown) => e instanceof MusicError && e.code === code, code);
const MP3_HEAD = Buffer.from("ID3\x04\x00\x00\x00\x00\x00\x00\x00\x00", "latin1");
const DOMAINS = ["musica.exemplo.com"];

// ---------- servidor local ----------
type Route = (req: IncomingMessage, res: ServerResponse) => void;
const routes = new Map<string, Route>();
const hits: string[] = [];
const server = createServer((req, res) => {
  hits.push(`${req.headers.host?.split(":")[0]}${req.url}`);
  const r = routes.get(req.url ?? "");
  if (r) r(req, res);
  else res.writeHead(404).end();
});
await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
const PORT = (server.address() as AddressInfo).port;
after(() => server.close());
const at = (host: string, path: string) => `http://${host}:${PORT}${path}`;

/** "DNS": interno.exemplo.com → rede privada; o resto → o servidor de teste. */
const resolve: Resolver = async (host) => (host === "interno.exemplo.com" ? [{ address: "10.0.0.5", family: 4 }] : [{ address: "127.0.0.1", family: 4 }]);
/** O servidor de teste (127.0.0.1) faz o papel de um site público; o resto das regras vale. */
const isBlocked = (ip: string) => ip !== "127.0.0.1" && isBlockedAddress(ip);
const localDownloader = () => new SafeDownloader({ resolve, isBlocked, request: (u, o, cb) => httpRequest(u, o, cb), protocols: ["http:"], ports: [String(PORT)] });

// ---------- regras de endereço e domínio ----------
test("anti-SSRF: endereços privados, locais, reservados e IPv4 dentro de IPv6 são bloqueados", () => {
  for (const ip of ["127.0.0.1", "10.1.2.3", "172.16.0.1", "172.31.255.255", "192.168.1.1", "169.254.169.254", "100.64.0.1", "0.0.0.0", "224.0.0.1", "255.255.255.255", "198.18.0.1",
    "::1", "::", "fe80::1", "fc00::1", "fd12:3456::1", "::ffff:127.0.0.1", "::ffff:7f00:1", "::ffff:10.0.0.1", "64:ff9b::7f00:1", "2002:7f00:1::1", "ff02::1", "não-é-ip"]) {
    assert.equal(isBlockedAddress(ip), true, ip);
  }
  for (const ip of ["8.8.8.8", "1.1.1.1", "200.160.2.3", "2606:4700:4700::1111", "2a00:1450:4001:80b::200e"]) assert.equal(isBlockedAddress(ip), false, ip);
});

test("lista de domínios: o próprio domínio e subdomínios; nada de parecido", () => {
  assert.equal(normalizeDomain(" Exemplo.COM. "), "exemplo.com");
  assert.equal(normalizeDomain("http://x.com"), undefined);
  assert.equal(normalizeDomain("localhost"), undefined);
  assert.equal(normalizeDomain("127.0.0.1"), undefined);
  assert.equal(matchDomain("exemplo.com", ["exemplo.com"]), "exemplo.com");
  assert.equal(matchDomain("cdn.EXEMPLO.com", ["exemplo.com"]), "exemplo.com");
  assert.equal(matchDomain("exemplo.com.evil.org", ["exemplo.com"]), undefined);
  assert.equal(matchDomain("evilexemplo.com", ["exemplo.com"]), undefined);
});

test("link recusado antes de qualquer conexão: http, porta, usuário/senha, IP direto, fora da lista", () => {
  const d = new SafeDownloader();
  const no = (u: string) => assert.throws(() => d.check(u, ["exemplo.com"]), (e: unknown) => e instanceof MusicError && e.code === "URL_NOT_ALLOWED", u);
  for (const u of ["http://exemplo.com/a.mp3", "https://exemplo.com:8443/a.mp3", "https://user:senha@exemplo.com/a.mp3", "https://127.0.0.1/a.mp3", "https://[::1]/a.mp3",
    "https://2130706433/a.mp3", "https://0x7f.1/a.mp3", "https://outro.com/a.mp3", "ftp://exemplo.com/a.mp3", "file:///etc/passwd", "nada"]) no(u);
  assert.deepEqual(d.check("https://cdn.exemplo.com/a.mp3", ["exemplo.com"]).domain, "exemplo.com");
});

test("DNS apontando para rede interna: a conexão nem abre", async () => {
  const dir = await tempDir();
  hits.length = 0;
  // Regras reais (127.0.0.1 também bloqueado): nada pode chegar no servidor.
  const strict = new SafeDownloader({ resolve: async () => [{ address: "127.0.0.1", family: 4 }], request: (u, o, cb) => httpRequest(u, o, cb), protocols: ["http:"], ports: [String(PORT)] });
  routes.set("/a.mp3", (_q, r) => r.writeHead(200, { "content-type": "audio/mpeg" }).end(MP3_HEAD));
  await rejectsWith(strict.download(at("musica.exemplo.com", "/a.mp3"), join(dir, "a"), 1e6, DOMAINS), "URL_NOT_ALLOWED");
  // Um endereço público e um privado juntos (rebinding): também recusa.
  const mixed = new SafeDownloader({ resolve: async () => [{ address: "8.8.8.8", family: 4 }, { address: "10.0.0.1", family: 4 }], request: (u, o, cb) => httpRequest(u, o, cb), protocols: ["http:"], ports: [String(PORT)] });
  await rejectsWith(mixed.download(at("musica.exemplo.com", "/a.mp3"), join(dir, "b"), 1e6, DOMAINS), "URL_NOT_ALLOWED");
  assert.deepEqual(hits, []);
});

// ---------- downloads no servidor local ----------
test("download aceito: grava o arquivo e devolve tamanho, domínio e tipo", async () => {
  const dir = await tempDir();
  const body = Buffer.concat([MP3_HEAD, Buffer.alloc(5000, 1)]);
  routes.set("/ok.mp3", (_q, r) => r.writeHead(200, { "content-type": "audio/mpeg; charset=binary", "content-length": body.length }).end(body));
  const r = await localDownloader().download(at("cdn.musica.exemplo.com", "/ok.mp3"), join(dir, "ok"), 1e6, DOMAINS);
  assert.deepEqual(r, { bytes: body.length, domain: "musica.exemplo.com", contentType: "audio/mpeg" });
  assert.deepEqual(await readFile(join(dir, "ok")), body);
});

test("redirecionamentos: até 3 no mesmo site; o 4º, outro site ou rede interna são recusados", async () => {
  const dir = await tempDir();
  routes.set("/fim.mp3", (_q, r) => r.writeHead(200, { "content-type": "audio/mpeg" }).end(MP3_HEAD));
  for (let i = 1; i <= 4; i++) routes.set(`/r${i}`, (_q, r) => r.writeHead(302, { location: i === 1 ? "/fim.mp3" : `/r${i - 1}` }).end());
  const d = localDownloader();
  assert.equal((await d.download(at("musica.exemplo.com", "/r3"), join(dir, "a"), 1e6, DOMAINS)).bytes, MP3_HEAD.length);
  await rejectsWith(d.download(at("musica.exemplo.com", "/r4"), join(dir, "b"), 1e6, DOMAINS), "URL_NOT_ALLOWED");

  hits.length = 0;
  routes.set("/fora", (_q, r) => r.writeHead(302, { location: at("evil.org", "/fim.mp3") }).end());
  await rejectsWith(d.download(at("musica.exemplo.com", "/fora"), join(dir, "c"), 1e6, DOMAINS), "URL_NOT_ALLOWED");
  routes.set("/interno", (_q, r) => r.writeHead(302, { location: at("interno.exemplo.com", "/fim.mp3") }).end());
  await rejectsWith(d.download(at("musica.exemplo.com", "/interno"), join(dir, "d"), 1e6, ["exemplo.com"]), "URL_NOT_ALLOWED");
  routes.set("/ip", (_q, r) => r.writeHead(302, { location: "http://169.254.169.254/latest/meta-data/" }).end());
  await rejectsWith(d.download(at("musica.exemplo.com", "/ip"), join(dir, "e"), 1e6, DOMAINS), "URL_NOT_ALLOWED");
  assert.deepEqual(hits, ["musica.exemplo.com/fora", "musica.exemplo.com/interno", "musica.exemplo.com/ip"], "nenhum salto recusado chegou a conectar");
});

test("Content-Type ou assinatura que não são de áudio → INVALID_AUDIO, arquivo apagado", async () => {
  const dir = await tempDir();
  routes.set("/pagina", (_q, r) => r.writeHead(200, { "content-type": "text/html" }).end("<html>"));
  routes.set("/mentira.mp3", (_q, r) => r.writeHead(200, { "content-type": "audio/mpeg" }).end(Buffer.concat([Buffer.from("<!DOCTYPE html><html>"), Buffer.alloc(100_000, 32)])));
  routes.set("/sem-tipo", (_q, r) => {
    r.removeHeader("content-type");
    r.writeHead(200).end(MP3_HEAD);
  });
  const d = localDownloader();
  for (const p of ["/pagina", "/mentira.mp3", "/sem-tipo"]) {
    const dest = join(dir, p.slice(1));
    await rejectsWith(d.download(at("musica.exemplo.com", p), dest, 1e6, DOMAINS), "INVALID_AUDIO");
    assert.equal(existsSync(dest), false, p);
  }
});

test("tamanho: Content-Length acima do limite e corpo sem tamanho que passa do limite → TOO_LARGE", async () => {
  const dir = await tempDir();
  const big = Buffer.concat([MP3_HEAD, Buffer.alloc(3000, 1)]);
  routes.set("/declarado", (_q, r) => r.writeHead(200, { "content-type": "audio/mpeg", "content-length": big.length }).end(big));
  routes.set("/chunked", (_q, r) => {
    r.writeHead(200, { "content-type": "audio/mpeg" });
    r.write(MP3_HEAD);
    r.end(Buffer.alloc(3000, 1));
  });
  const d = localDownloader();
  await rejectsWith(d.download(at("musica.exemplo.com", "/declarado"), join(dir, "a"), 1000, DOMAINS), "TOO_LARGE");
  await rejectsWith(d.download(at("musica.exemplo.com", "/chunked"), join(dir, "b"), 1000, DOMAINS), "TOO_LARGE");
  assert.equal(existsSync(join(dir, "b")), false);
});

test("404 vira HttpError; servidor que não responde é cortado pelo tempo limite", async () => {
  const dir = await tempDir();
  const d = localDownloader();
  await assert.rejects(d.download(at("musica.exemplo.com", "/nao-existe"), join(dir, "a"), 1e6, DOMAINS), (e: unknown) => e instanceof HttpError && e.status === 404);
  routes.set("/lento", () => {});
  const t0 = Date.now();
  await assert.rejects(d.download(at("musica.exemplo.com", "/lento"), join(dir, "b"), 1e6, DOMAINS, AbortSignal.timeout(150)));
  assert.ok(Date.now() - t0 < 2000);
});

// ---------- fonte, serviço, bot, módulo ----------
test("título pelo nome do arquivo", () => {
  assert.deepEqual(titleFromUrl(new URL("https://a.com/x/Blue_Sky_-_Moonlight_Drive.mp3")), { artist: "Blue Sky", title: "Moonlight Drive" });
  assert.deepEqual(titleFromUrl(new URL("https://a.com/m%C3%BAsica%20boa.ogg")), { title: "música boa" });
  assert.deepEqual(titleFromUrl(new URL("https://a.com/")), { title: "Áudio" });
});

test("fonte de links: desligada ou sem lista → URL_NOT_ALLOWED sem baixar", async () => {
  const dir = await tempDir();
  let called = 0;
  const downloader = { check: () => { called++; return { url: new URL("https://a.com"), domain: "a.com" }; }, download: async () => { called++; return { bytes: 1, domain: "a.com", contentType: "audio/mpeg" }; } };
  const guard = new SourceGuard({ timeoutMs: 1000, cooldownMs: 0 });
  await rejectsWith(new DirectUrlSource({ enabled: false, domains: ["a.com"], downloader, guard }).fetch("https://a.com/x.mp3", dir, 1e6), "URL_NOT_ALLOWED");
  await rejectsWith(new DirectUrlSource({ enabled: true, domains: [], downloader, guard }).fetch("https://a.com/x.mp3", dir, 1e6), "URL_NOT_ALLOWED");
  assert.equal(called, 0);
});

test("serviço com link: sem fonte → URL_NOT_ALLOWED; falha de rede → URL_UNREACHABLE; sucesso só depois de validar", async () => {
  const dir = await tempDir();
  const prepared: string[] = [];
  const preparer: AudioPreparer = { prepare: async (f, l) => (prepared.push(typeof l === "object" ? l.kind : String(l)), { ...f, durationSec: 3, converted: false }) };
  const base = { sources: [], preparer, maxBytes: 1e6, maxDurationSec: 600 };
  await rejectsWith(new MusicService(base).obtainFromUrl("https://a.com/x.mp3", dir), "URL_NOT_ALLOWED");
  const offline = { fetch: async () => Promise.reject(new HttpError(503, "x")) };
  await rejectsWith(new MusicService({ ...base, direct: offline }).obtainFromUrl("https://a.com/x.mp3", dir), "URL_UNREACHABLE");
  const ok = new DirectUrlSource({ enabled: true, domains: DOMAINS, downloader: localDownloader(), guard: new SourceGuard({ timeoutMs: 5000, cooldownMs: 0 }) });
  routes.set("/Artista_-_Faixa.mp3", (_q, r) => r.writeHead(200, { "content-type": "audio/mpeg" }).end(MP3_HEAD));
  const a = await new MusicService({ ...base, direct: ok }).obtainFromUrl(at("musica.exemplo.com", "/Artista_-_Faixa.mp3"), dir);
  assert.deepEqual([a.candidate.sourceId, a.candidate.artist, a.candidate.title, a.candidate.license], ["direct", "Artista", "Faixa", { kind: "site", domain: "musica.exemplo.com" }]);
  assert.deepEqual(prepared, ["site"]);
});

test("comando: link por prefixo (.msc https://...) ou sufixo; prefixo com texto comum não vale", () => {
  assert.deepEqual(parseMusicCommand(".msc https://a.com/x.mp3"), { matched: true, query: "https://a.com/x.mp3" });
  assert.deepEqual(parseMusicCommand(".MSC   https://a.com/x.mp3  "), { matched: true, query: "https://a.com/x.mp3" });
  assert.deepEqual(parseMusicCommand("https://a.com/x.mp3 .msc"), { matched: true, query: "https://a.com/x.mp3" });
  assert.deepEqual(parseMusicCommand(".msc Evidências"), { matched: false });
  assert.equal(directUrlOf("https://a.com/x.mp3"), "https://a.com/x.mp3");
  assert.equal(directUrlOf("Evidências https://a.com"), undefined);
});

class FakeChat implements MusicChatPort {
  readonly calls: Array<[string, ...unknown[]]> = [];
  async sendText(_c: string, body: string) { this.calls.push(["text", body]); return "t"; }
  async sendReaction(_c: string, _id: string, emoji: string) { this.calls.push(["react", emoji]); }
  async markRead() {}
  async sendAudio(_c: string, _p: string, o: { mimetype: string; seconds?: number }) { this.calls.push(["audio", o.mimetype, o.seconds]); return "a"; }
  texts() { return this.calls.filter((c) => c[0] === "text").map((c) => c[1] as string); }
  order() { return this.calls.map((c) => (c[0] === "react" ? `react:${c[1]}` : c[0])); }
}
const GROUP = "120363000000000001@g.us";
let n = 0;
const ev = (body: string): InboundEvent => ({ kind: "text", from: "5511999999999@s.whatsapp.net", chatId: GROUP, messageId: `D${++n}`, body });

test("bot: link vai para obtainFromUrl (aceita link longo); pesquisa continua indo para obtain", async () => {
  const calls: string[] = [];
  const chat = new FakeChat();
  const fail = async () => { throw new MusicError("NOT_FOUND", "x"); };
  const bot = new MusicBot({
    chat,
    service: { obtain: (q) => (calls.push(`busca:${q}`), fail()), obtainFromUrl: (u) => (calls.push(`link:${u.length}`), fail()) },
    allowedChats: new Set([GROUP]),
    workRoot: join(await tempDir(), "w"),
    suffix: ".msc",
    logger: silentLogger,
  });
  const long = `https://a.com/${"x".repeat(300)}.mp3`;
  await bot.handle(ev(`.msc ${long}`));
  await bot.handle(ev("Moonlight.msc"));
  assert.deepEqual(calls, [`link:${long.length}`, "busca:Moonlight"]);
});

test("ponta a ponta: link liberado → download seguro → ffprobe → áudio → créditos → ✅; desligado → recusa", async () => {
  const dir = await tempDir();
  await mkdir(join(dir, "gen"), { recursive: true });
  const mp3 = join(dir, "gen", "a.mp3");
  await ffmpeg(["-f", "lavfi", "-i", "sine=frequency=440:duration=2", "-c:a", "libmp3lame", mp3], 60_000);
  const body = await readFile(mp3);
  routes.set("/Blue_Sky_-_Moonlight_Drive.mp3", (_q, r) => r.writeHead(200, { "content-type": "audio/mpeg", "content-length": body.length }).end(body));
  const link = at("musica.exemplo.com", "/Blue_Sky_-_Moonlight_Drive.mp3");

  const chat = new FakeChat();
  const env = { MUSIC_ENABLED: "1", MUSIC_OPENVERSE_ENABLED: "0", MUSIC_ARCHIVE_ENABLED: "0", MUSIC_DIRECT_URLS_ENABLED: "1", MUSIC_DIRECT_URL_DOMAINS: "musica.exemplo.com" };
  const bot = buildMusicModule({ chat, allowedChats: new Set([GROUP]), logger: silentLogger, config: loadMusicConfig(dir, env), downloader: localDownloader() })!;
  await bot.handle(ev(`.msc ${link}`));
  assert.deepEqual(chat.order(), ["react:⏳", "audio", "text", "react:✅"]);
  assert.deepEqual(chat.calls.find((c) => c[0] === "audio"), ["audio", "audio/mpeg", 2]);
  assert.match(chat.texts()[0]!, /Moonlight Drive.*Blue Sky[\s\S]*link direto[\s\S]*site liberado pelo administrador \(musica\.exemplo\.com\)/);

  const off = new FakeChat();
  const botOff = buildMusicModule({ chat: off, allowedChats: new Set([GROUP]), logger: silentLogger, config: loadMusicConfig(dir, { MUSIC_ENABLED: "1", MUSIC_OPENVERSE_ENABLED: "0", MUSIC_ARCHIVE_ENABLED: "0" }), downloader: localDownloader() })!;
  await botOff.handle(ev(`.msc ${link}`));
  assert.deepEqual(off.texts(), [MUSIC_MESSAGES.errors.URL_NOT_ALLOWED]);
  assert.ok(!off.calls.some((c) => c[0] === "audio"));
});

test("config: links desligados por padrão; domínios normalizados; domínio inválido impede a inicialização", () => {
  const c = loadMusicConfig("/d", {});
  assert.equal(c.directUrlsEnabled, false);
  assert.deepEqual(c.directUrlDomains, []);
  const on = loadMusicConfig("/d", { MUSIC_DIRECT_URLS_ENABLED: "1", MUSIC_DIRECT_URL_DOMAINS: " Exemplo.com, cdn.outro.org " });
  assert.deepEqual(on.directUrlDomains, ["exemplo.com", "cdn.outro.org"]);
  assert.deepEqual([describeMusicConfig(on).directUrls, describeMusicConfig(on).directUrlDomains], [true, 2]);
  assert.throws(() => loadMusicConfig("/d", { MUSIC_DIRECT_URL_DOMAINS: "127.0.0.1" }), /MUSIC_DIRECT_URL_DOMAINS/);
  assert.throws(() => loadMusicConfig("/d", { MUSIC_DIRECT_URL_DOMAINS: "https://x.com" }), /MUSIC_DIRECT_URL_DOMAINS/);
});
