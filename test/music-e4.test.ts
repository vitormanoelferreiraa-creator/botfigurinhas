/**
 * E4: cancelamento (prazo total do pedido), limite global, logs sem dados do
 * pedido e regressão com o app Baileys completo (.sfig e .msc juntos).
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { createServer, request as httpRequest } from "node:http";
import type { AddressInfo } from "node:net";
import { existsSync } from "node:fs";
import { mkdir, readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import type { AnyMessageContent, MiscMessageGenerationOptions, WAMessage, WAMessageKey } from "baileys";
import { ffmpeg } from "../src/media/ffmpeg.ts";
import { MusicError, type MusicErrorCode } from "../src/music/errors.ts";
import { MusicService } from "../src/music/MusicService.ts";
import { MusicBot } from "../src/music/MusicBot.ts";
import { MusicProcessor } from "../src/music/MusicProcessor.ts";
import { RateLimiter } from "../src/music/RateLimiter.ts";
import { SourceGuard } from "../src/music/SourceGuard.ts";
import { HttpError } from "../src/music/errors.ts";
import { SafeDownloader, isBlockedAddress } from "../src/music/SafeDownloader.ts";
import { MUSIC_MESSAGES } from "../src/music/messages.ts";
import { buildMusicModule } from "../src/music/index.ts";
import { loadMusicConfig } from "../src/music/config.ts";
import { parseLicenseUrl } from "../src/music/licensePolicy.ts";
import type { AudioCandidate, AudioPreparer, AuthorizedAudioSource, MusicChatPort, ObtainedAudio } from "../src/music/types.ts";
import type { InboundEvent } from "../src/bot/events.ts";
import { buildBaileysApp } from "../src/baileys/app.ts";
import type { BaileysSocketLike } from "../src/baileys/BaileysChat.ts";
import { loadConfig, type BaileysConfig } from "../src/config.ts";
import { silentLogger, type Logger } from "../src/util/logger.ts";
import { tempDir } from "./helpers.ts";

const GROUP = "120363000000000001@g.us";
const OTHER_GROUP = "120363999999999999@g.us";
const CC_BY = parseLicenseUrl("http://creativecommons.org/licenses/by/4.0/")!;
const track: AudioCandidate = { sourceId: "openverse", key: "1", title: "Moonlight Drive", artist: "Blue Sky", durationSec: 2, downloadAllowed: true, license: CC_BY };
const rejectsWith = (p: Promise<unknown>, code: MusicErrorCode) => assert.rejects(p, (e: unknown) => e instanceof MusicError && e.code === code, code);
const passThrough: AudioPreparer = { prepare: async (f) => ({ ...f, durationSec: 2, converted: false }) };
/** Resolve só quando o sinal for abortado (simula rede parada que respeita o cancelamento). */
const untilAborted = (signal: AbortSignal | undefined) =>
  new Promise<never>((_r, reject) => signal?.addEventListener("abort", () => reject(signal.reason), { once: true }));

let mp3Cache: Buffer | undefined;
async function realMp3(): Promise<Buffer> {
  if (mp3Cache) return mp3Cache;
  const dir = await tempDir();
  const p = join(dir, "a.mp3");
  await ffmpeg(["-f", "lavfi", "-i", "sine=frequency=440:duration=2", "-c:a", "libmp3lame", p], 60_000);
  return (mp3Cache = await readFile(p));
}

class FakeChat implements MusicChatPort {
  readonly calls: Array<[string, ...unknown[]]> = [];
  async sendText(_c: string, body: string) { this.calls.push(["text", body]); return "t"; }
  async sendReaction(_c: string, _id: string, emoji: string) { this.calls.push(["react", emoji]); }
  async markRead() {}
  async sendAudio(_c: string, _p: string, o: { mimetype: string }) { this.calls.push(["audio", o.mimetype]); return "a"; }
  texts() { return this.calls.filter((c) => c[0] === "text").map((c) => c[1] as string); }
  order() { return this.calls.map((c) => (c[0] === "react" ? `react:${c[1]}` : c[0])); }
}
let n = 0;
const ev = (body: string, from = "5511999999999@s.whatsapp.net"): InboundEvent => ({ kind: "text", from, chatId: GROUP, messageId: `E${++n}`, body });

function recorder() {
  const lines: Array<{ level: string; msg: string; f?: Record<string, unknown> }> = [];
  const logger: Logger = {
    debug: (msg, f) => void lines.push({ level: "debug", msg, f }),
    info: (msg, f) => void lines.push({ level: "info", msg, f }),
    warn: (msg, f) => void lines.push({ level: "warn", msg, f }),
    error: (msg, f) => void lines.push({ level: "error", msg, f }),
    child: () => logger,
  };
  return { lines, logger };
}

// ---------------- cancelamento ----------------

test("cancelamento: SourceGuard soma o prazo do pedido; cancelar não põe a fonte em pausa", async () => {
  const g = new SourceGuard({ timeoutMs: 10_000, cooldownMs: 60_000 });
  const outer = new AbortController();
  const p = g.run((signal) => untilAborted(signal), outer.signal);
  outer.abort(new Error("prazo"));
  await assert.rejects(p);
  assert.equal(g.paused, false);
  await assert.rejects(g.run(async () => 1, outer.signal), "já cancelado: nem chama");
});

test("cancelamento: busca parada → TIMED_OUT na hora, sem consultar a próxima fonte", async () => {
  let second = 0;
  const stuck: AuthorizedAudioSource = { id: "a", available: () => true, find: (_q, s) => untilAborted(s), fetch: async () => { throw new Error("x"); } };
  const next: AuthorizedAudioSource = { id: "b", available: () => true, find: async () => (second++, [track]), fetch: async () => { throw new Error("x"); } };
  const svc = new MusicService({ sources: [stuck, next], preparer: passThrough, maxBytes: 1e6, maxDurationSec: 600 });
  await rejectsWith(svc.obtain("blue sky moonlight drive", await tempDir(), AbortSignal.timeout(50)), "TIMED_OUT");
  assert.equal(second, 0);
});

test("cancelamento: download parado → TIMED_OUT; preparo não começa", async () => {
  let prepared = 0;
  const src: AuthorizedAudioSource = { id: "a", available: () => true, find: async () => [track], fetch: (_c, _d, _m, s) => untilAborted(s) };
  const preparer: AudioPreparer = { prepare: async (f) => (prepared++, { ...f, durationSec: 2, converted: false }) };
  const svc = new MusicService({ sources: [src], preparer, maxBytes: 1e6, maxDurationSec: 600 });
  await rejectsWith(svc.obtain("blue sky moonlight drive", await tempDir(), AbortSignal.timeout(50)), "TIMED_OUT");
  assert.equal(prepared, 0);
});

test("cancelamento: pedido cancelado na fila da conversão não chega a converter", async () => {
  const dir = await tempDir();
  const converted: string[] = [];
  let release!: () => void;
  const p = new MusicProcessor({
    validator: { validate: async (path) => (path.endsWith(".mp3") ? { format: "mp3", codec: "mp3", durationSec: 1, bytes: 1 } : { format: "flac", codec: "flac", durationSec: 1, bytes: 1 }) },
    convert: async (i) => {
      converted.push(i);
      if (converted.length === 1) await new Promise<void>((r) => (release = r));
    },
  });
  const first = p.prepare({ path: join(dir, "1.flac"), mimetype: "x", bytes: 1 }, CC_BY, dir);
  const ctl = new AbortController();
  const second = p.prepare({ path: join(dir, "2.flac"), mimetype: "x", bytes: 1 }, CC_BY, dir, ctl.signal);
  await new Promise((r) => setTimeout(r, 10));
  ctl.abort();
  release();
  await first;
  await rejectsWith(second, "TIMED_OUT");
  assert.deepEqual(converted, [join(dir, "1.flac")]);
});

test("cancelamento no bot: prazo esgotado → mensagem + ❌, nada enviado, temporários apagados", async () => {
  const chat = new FakeChat();
  const workRoot = join(await tempDir(), "w");
  let late: ObtainedAudio | undefined;
  const bot = new MusicBot({
    chat,
    service: {
      // Ignora o cancelamento e devolve o áudio DEPOIS do prazo: mesmo assim não pode ser enviado.
      obtain: async (_q, dir) => {
        await new Promise((r) => setTimeout(r, 120));
        return (late = { candidate: { ...track, license: CC_BY }, file: { path: join(dir, "a.mp3"), mimetype: "audio/mpeg", bytes: 1, durationSec: 2, converted: false } });
      },
      obtainFromUrl: (_u, _d, s) => untilAborted(s),
    },
    allowedChats: new Set([GROUP]),
    workRoot,
    suffix: ".msc",
    requestTimeoutMs: 40,
    logger: silentLogger,
  });
  await bot.handle(ev("Blue Sky - Moonlight Drive.msc"));
  await bot.handle(ev(".msc https://a.com/x.mp3"));
  assert.ok(late);
  assert.ok(!chat.calls.some((c) => c[0] === "audio"));
  assert.deepEqual(chat.texts(), [MUSIC_MESSAGES.errors.TIMED_OUT, MUSIC_MESSAGES.errors.TIMED_OUT]);
  assert.deepEqual(chat.order(), ["react:⏳", "text", "react:❌", "react:⏳", "text", "react:❌"]);
  assert.deepEqual(await readdir(workRoot), []);
});

test("cancelamento no meio do corpo do download: conexão cortada, arquivo parcial apagado", async () => {
  const server = createServer((_q, r) => {
    r.writeHead(200, { "content-type": "audio/mpeg" });
    r.write(Buffer.concat([Buffer.from("ID3\x04\x00\x00\x00\x00\x00\x00\x00\x00", "latin1"), Buffer.alloc(1000, 1)]));
    // ...e para de mandar.
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  after(() => server.closeAllConnections());
  after(() => server.close());
  const port = (server.address() as AddressInfo).port;
  const d = new SafeDownloader({
    resolve: async () => [{ address: "127.0.0.1", family: 4 }],
    isBlocked: (ip) => ip !== "127.0.0.1" && isBlockedAddress(ip),
    request: (u, o, cb) => httpRequest(u, o, cb),
    protocols: ["http:"],
    ports: [String(port)],
  });
  const dest = join(await tempDir(), "parcial");
  const t0 = Date.now();
  await assert.rejects(d.download(`http://musica.exemplo.com:${port}/a.mp3`, dest, 1e6, ["exemplo.com"], AbortSignal.timeout(150)));
  assert.ok(Date.now() - t0 < 3000);
  assert.equal(existsSync(dest), false);
});

// ---------------- limite global ----------------

test("limite global: passou do limite do bot → aviso, nada é buscado", async () => {
  const chat = new FakeChat();
  let obtained = 0;
  const bot = new MusicBot({
    chat,
    service: { obtain: async () => { obtained++; throw new MusicError("NOT_FOUND", "x"); }, obtainFromUrl: async () => { throw new Error("x"); } },
    allowedChats: new Set([GROUP]),
    workRoot: join(await tempDir(), "w"),
    suffix: ".msc",
    globalLimiter: new RateLimiter(2, 3_600_000),
    logger: silentLogger,
  });
  for (const who of ["a", "b", "c"]) await bot.handle(ev("x.msc", `55${who}@s.whatsapp.net`));
  assert.equal(obtained, 2);
  assert.equal(chat.texts().at(-1), MUSIC_MESSAGES.errors.GLOBAL_LIMIT);
  assert.equal(loadMusicConfig("/d", {}).maxDownloadsPerHour, 60);
  assert.equal(loadMusicConfig("/d", {}).requestTimeoutMs, 120_000);
});

// ---------------- logs ----------------

test("logs: diagnóstico com o pedido e os candidatos; nunca o número, o link do arquivo nem o caminho do link", async () => {
  const dir = await tempDir();
  const mp3 = await realMp3();
  // Servidor local fazendo o papel do servidor de arquivos de uma faixa do Openverse.
  const files = createServer((_q, r) => r.writeHead(200, { "content-type": "audio/mpeg", "content-length": mp3.length }).end(mp3));
  await new Promise<void>((r) => files.listen(0, "127.0.0.1", r));
  after(() => files.close());
  const port = (files.address() as AddressInfo).port;
  const downloader = new SafeDownloader({
    resolve: async () => [{ address: "127.0.0.1", family: 4 }],
    isBlocked: (ip) => ip !== "127.0.0.1" && isBlockedAddress(ip),
    request: (u, o, cb) => httpRequest(u, o, cb),
    protocols: ["http:"],
    ports: [String(port)],
  });
  const fetchFn = async (url: string) => {
    if (url.startsWith("https://api.openverse.org/v1/audio/")) {
      return Response.json({
        results: [{
          id: "ov-77", title: "Moonlight Drive", creator: "Blue Sky", duration: 2000, source: "jamendo", license: "by-sa", license_url: "https://creativecommons.org/licenses/by-sa/3.0/",
          url: `http://arquivos.exemplo.com:${port}/faixa-secreta.mp3`, foreign_landing_url: "https://www.jamendo.com/track/77",
        }],
      });
    }
    return new Response("", { status: 404 });
  };
  const { lines, logger } = recorder();
  const chat = new FakeChat();
  const config = loadMusicConfig(dir, { MUSIC_ENABLED: "1", MUSIC_ARCHIVE_ENABLED: "0", MUSIC_OPENVERSE_DOWNLOAD_DOMAINS: "exemplo.com", MUSIC_DIRECT_URLS_ENABLED: "1", MUSIC_DIRECT_URL_DOMAINS: "musica.exemplo.com" });
  const bot = buildMusicModule({ chat, allowedChats: new Set([GROUP]), logger, config, fetch: fetchFn, downloader })!;
  await bot.handle(ev("Blue Sky - Moonlight Drive.msc"));
  await bot.handle(ev("Canção Secreta Inexistente.msc", "5511888888888@s.whatsapp.net"));
  await bot.handle(ev(".msc https://outro-site.com/caminho/privado.mp3", "5511777777777@s.whatsapp.net"));
  assert.deepEqual(chat.order().filter((x) => x === "audio"), ["audio"]);

  const all = JSON.stringify(lines);
  for (const secret of ["faixa-secreta", "arquivos.exemplo.com", "outro-site", "caminho/privado", "5511"]) assert.doesNotMatch(all, new RegExp(secret), secret);
  // Diagnóstico pedido: texto recebido, partes, consultas, candidatos com nota e motivo.
  const start = lines.find((l) => l.msg === "música: pesquisa iniciada")!.f!;
  assert.deepEqual([start.state, start.request, start.partA, start.partB], ["SEARCHING", "Blue Sky - Moonlight Drive", "Blue Sky", "Moonlight Drive"]);
  assert.ok(lines.some((l) => l.msg === "música: consulta executada" && l.f?.source === "openverse" && l.f?.artistField === "Blue Sky"));
  const evaluated = lines.find((l) => l.msg === "música: candidatos avaliados" && l.f?.source === "openverse")!.f!;
  assert.deepEqual((evaluated.approved as Array<Record<string, unknown>>).map((c) => [c.artist, c.title]), [["Blue Sky", "Moonlight Drive"]]);
  const notFound = lines.filter((l) => l.msg === "música: candidatos avaliados" && l.f?.source === "openverse")[1]!.f!;
  assert.equal((notFound.rejected as Array<Record<string, unknown>>)[0]!.reason, "título da faixa fora do pedido");
  const done = lines.filter((l) => l.msg === "pedido de música concluído");
  assert.equal(done.length, 1);
  assert.deepEqual(
    { ...done[0]!.f, ms: 0 },
    { result: "sent", state: "COMPLETED", kind: "pesquisa", source: "openverse", license: "by-sa", bytes: mp3.length, durationSec: 2, converted: false, ms: 0 },
  );
  const failed = lines.filter((l) => l.msg === "pedido de música falhou").map((l) => [l.f?.code, l.f?.kind]);
  assert.deepEqual(failed, [["NOT_FOUND", "pesquisa"], ["URL_NOT_ALLOWED", "link"]]);
});

// ---------------- regressão com o app completo ----------------

class RecordingSocket implements BaileysSocketLike {
  sent: Array<{ jid: string; content: AnyMessageContent }> = [];
  async sendMessage(jid: string, content: AnyMessageContent, _o?: MiscMessageGenerationOptions): Promise<WAMessage> {
    this.sent.push({ jid, content });
    return { key: { remoteJid: jid, id: `S${this.sent.length}`, fromMe: true } } as WAMessage;
  }
  async readMessages(_k: WAMessageKey[]): Promise<void> {}
  async updateMediaMessage(m: WAMessage): Promise<WAMessage> {
    return m;
  }
}
const kindOf = (c: AnyMessageContent) => ("react" in c ? `react:${(c as { react: { text: string } }).react.text}` : "audio" in c ? "audio" : "text" in c ? "text" : "outro");

test("regressão (app Baileys completo): .sfig e .msc juntos; música só no grupo autorizado; .sfig igual a antes", async () => {
  const dir = await tempDir();
  const dataDir = join(dir, "data");
  await mkdir(join(dataDir, "music"), { recursive: true });
  const { writeFile } = await import("node:fs/promises");
  await writeFile(join(dataDir, "music", "Blue Sky - Moonlight Drive.mp3"), await realMp3());

  const cfg = { ...loadConfig(), dataDir };
  const bcfg: BaileysConfig = { groupJids: new Set([GROUP]), commandPrefix: ".sfig", allowFromMe: false, authDir: join(dir, "auth") };
  const msg = (remoteJid: string, id: string, text: string) => ({ key: { remoteJid, id, fromMe: false, participant: "1@lid" }, message: { conversation: text } }) as WAMessage;

  // Referência: o app SEM música responde ao .sfig.
  const plainSock = new RecordingSocket();
  const plain = buildBaileysApp(cfg, bcfg, silentLogger, plainSock);
  assert.equal(plain.music, undefined);
  await plain.onUpsert({ type: "notify", messages: [msg(GROUP, "p1", ".sfig")] });
  const sfigReply = plainSock.sent.map((s) => [s.jid, kindOf(s.content)]);
  assert.ok(sfigReply.length > 0);

  const sock = new RecordingSocket();
  const a = buildBaileysApp(cfg, bcfg, silentLogger, sock, { music: loadMusicConfig(dataDir, { MUSIC_ENABLED: "1", MUSIC_OPENVERSE_ENABLED: "0", MUSIC_ARCHIVE_ENABLED: "0" }) });
  assert.ok(a.music);
  await a.onUpsert({
    type: "notify",
    messages: [
      msg(GROUP, "g1", ".sfig"),
      msg(GROUP, "g2", "Blue Sky - Moonlight Drive.msc"),
      msg(OTHER_GROUP, "o1", "Blue Sky - Moonlight Drive.msc"),
      msg(GROUP, "g3", "oi pessoal"),
    ],
  });
  assert.ok(sock.sent.every((s) => s.jid === GROUP), "nada sai para outro grupo");
  const kinds = sock.sent.map((s) => kindOf(s.content));
  // A música: ⏳ → áudio → créditos → ✅, nessa ordem.
  for (const k of ["react:⏳", "audio", "react:✅"]) assert.equal(kinds.filter((x) => x === k).length, 1, k);
  assert.ok(kinds.indexOf("react:⏳") < kinds.indexOf("audio") && kinds.indexOf("audio") < kinds.indexOf("react:✅"));
  const audio = sock.sent.find((s) => "audio" in s.content)!.content as { audio: Buffer; mimetype: string; ptt: boolean; seconds: number };
  assert.deepEqual([audio.mimetype, audio.ptt, audio.seconds, audio.audio.length], ["audio/mpeg", false, 2, (await realMp3()).length]);
  // O .sfig recebeu a mesma resposta que no app sem música.
  const sfigText = plainSock.sent.find((s) => "text" in s.content)?.content as { text: string } | undefined;
  if (sfigText) assert.ok(sock.sent.some((s) => "text" in s.content && (s.content as { text: string }).text === sfigText.text), ".sfig responde igual");
  // Temporários do pedido apagados.
  assert.deepEqual(await readdir(join(dataDir, "music-tmp")), []);
});

test("regressão: erro de envio de uma música não afeta pedidos de figurinha", async () => {
  const dir = await tempDir();
  const cfg = { ...loadConfig(), dataDir: join(dir, "data") };
  const bcfg: BaileysConfig = { groupJids: new Set([GROUP]), commandPrefix: ".sfig", allowFromMe: false, authDir: join(dir, "auth") };
  class FlakySocket extends RecordingSocket {
    override async sendMessage(jid: string, content: AnyMessageContent, o?: MiscMessageGenerationOptions): Promise<WAMessage> {
      if ("audio" in content) throw new HttpError(500, "socket caiu");
      return super.sendMessage(jid, content, o);
    }
  }
  const sock = new FlakySocket();
  await mkdir(join(cfg.dataDir, "music"), { recursive: true });
  const { writeFile } = await import("node:fs/promises");
  await writeFile(join(cfg.dataDir, "music", "Blue Sky - Moonlight Drive.mp3"), await realMp3());
  const a = buildBaileysApp(cfg, bcfg, silentLogger, sock, { music: loadMusicConfig(cfg.dataDir, { MUSIC_ENABLED: "1", MUSIC_OPENVERSE_ENABLED: "0", MUSIC_ARCHIVE_ENABLED: "0" }) });
  const msg = (id: string, text: string) => ({ key: { remoteJid: GROUP, id, fromMe: false, participant: "1@lid" }, message: { conversation: text } }) as WAMessage;
  await a.onUpsert({ type: "notify", messages: [msg("m1", "Blue Sky - Moonlight Drive.msc"), msg("s1", ".sfig")] });
  const texts = sock.sent.filter((s) => "text" in s.content).map((s) => (s.content as { text: string }).text);
  assert.ok(texts.includes(MUSIC_MESSAGES.errors.SEND_FAILED));
  assert.ok(texts.some((t) => t !== MUSIC_MESSAGES.errors.SEND_FAILED), ".sfig respondeu");
  assert.ok(!sock.sent.some((s) => kindOf(s.content) === "react:✅"), "sem ✅ quando o áudio não foi entregue");
});
