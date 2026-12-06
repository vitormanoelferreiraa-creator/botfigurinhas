import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, readdir, writeFile } from "node:fs/promises";
import { ffmpeg } from "../src/media/ffmpeg.ts";
import { join } from "node:path";
import { MusicService } from "../src/music/MusicService.ts";
import { MusicBot } from "../src/music/MusicBot.ts";
import { MessageRouter } from "../src/bot/MessageRouter.ts";
import { RateLimiter } from "../src/music/RateLimiter.ts";
import { HttpError, MusicError, type MusicErrorCode } from "../src/music/errors.ts";
import { MUSIC_MESSAGES } from "../src/music/messages.ts";
import { buildMusicModule } from "../src/music/index.ts";
import { loadMusicConfig } from "../src/music/config.ts";
import { parseLicenseUrl } from "../src/music/licensePolicy.ts";
import type { AudioCandidate, AudioPreparer, AuthorizedAudioSource, MusicChatPort, ObtainedAudio } from "../src/music/types.ts";
import type { InboundEvent } from "../src/bot/events.ts";
import { silentLogger } from "../src/util/logger.ts";
import { tempDir } from "./helpers.ts";

const GROUP = "120363000000000001@g.us";
const CC_BY = parseLicenseUrl("http://creativecommons.org/licenses/by/3.0/")!;
const track: AudioCandidate = { sourceId: "openverse", origin: "jamendo", key: "1", title: "Moonlight Drive", artist: "Blue Sky", durationSec: 200, downloadAllowed: true, license: CC_BY, shareUrl: "https://jamendo.com/track/1" };

function fakeSource(over: Partial<AuthorizedAudioSource> & { candidates?: AudioCandidate[] } = {}): AuthorizedAudioSource & { fetched: number } {
  const s = {
    id: "openverse",
    fetched: 0,
    available: () => true,
    find: async () => over.candidates ?? [track],
    fetch: async (_c: AudioCandidate, dir: string) => {
      s.fetched++;
      const path = join(dir, "a.mp3");
      await writeFile(path, "mp3");
      return { path, mimetype: "audio/mpeg", bytes: 3 };
    },
    ...over,
  };
  return s;
}
/** Preparador que aprova o arquivo como está (a validação real é testada em music-media.test.ts). */
const passThrough: AudioPreparer = { prepare: async (f) => ({ ...f, durationSec: 200, converted: false }) };
const service = (sources: AuthorizedAudioSource[], over: { maxDurationSec?: number; maxBytes?: number; preparer?: AudioPreparer } = {}) =>
  new MusicService({ sources, preparer: over.preparer ?? passThrough, maxBytes: over.maxBytes ?? 1e6, maxDurationSec: over.maxDurationSec ?? 600 });
const rejectsWith = (p: Promise<unknown>, code: MusicErrorCode) => assert.rejects(p, (e: unknown) => e instanceof MusicError && e.code === code, code);

test("serviço: faixa aprovada, liberada e com licença → baixa (texto livre e 'Artista - Música')", async () => {
  for (const q of ["blue sky moonlight drive", "Blue Sky - Moonlight Drive", "Moonlight Drive - Blue Sky"]) {
    const src = fakeSource();
    const a = await service([src]).obtain(q, await tempDir());
    assert.equal(a.candidate.key, "1", q);
    assert.equal(src.fetched, 1);
  }
});

test("serviço: música encontrada sem download liberado → DOWNLOAD_UNAVAILABLE; sem licença → NOT_AUTHORIZED; nada baixado", async () => {
  for (const [c, code] of [[{ ...track, downloadAllowed: false }, "DOWNLOAD_UNAVAILABLE"], [(({ license: _l, ...rest }) => rest)(track), "NOT_AUTHORIZED"]] as const) {
    const src = fakeSource({ candidates: [c as AudioCandidate] });
    await rejectsWith(service([src]).obtain("blue sky moonlight drive", await tempDir()), code);
    assert.equal(src.fetched, 0);
  }
});

test("serviço: música encontrada mas arquivo indisponível (403/404/410, domínio não liberado) → DOWNLOAD_UNAVAILABLE, nunca 'não encontrei'", async () => {
  for (const status of [403, 404, 410]) {
    const src = fakeSource({ fetch: async () => { throw new HttpError(status, "x"); } });
    await rejectsWith(service([src]).obtain("blue sky moonlight drive", await tempDir()), "DOWNLOAD_UNAVAILABLE");
  }
  const blocked = fakeSource({ fetch: async () => { throw new MusicError("URL_NOT_ALLOWED", "redirecionou para fora"); } });
  await rejectsWith(service([blocked]).obtain("blue sky moonlight drive", await tempDir()), "DOWNLOAD_UNAVAILABLE");
  for (const e of [new HttpError(503, "x"), new TypeError("fetch failed")]) {
    const flaky = fakeSource({ fetch: async () => { throw e; } });
    await rejectsWith(service([flaky]).obtain("blue sky moonlight drive", await tempDir()), "DOWNLOAD_FAILED");
  }
  const html = fakeSource({ fetch: async () => { throw new MusicError("INVALID_AUDIO", "text/html"); } });
  await rejectsWith(service([html]).obtain("blue sky moonlight drive", await tempDir()), "INVALID_AUDIO");
});

test("serviço: sem correspondência confiável → NOT_FOUND (nunca escolhe por palavras parecidas)", async () => {
  await rejectsWith(service([fakeSource({ candidates: [] })]).obtain("x", await tempDir()), "NOT_FOUND");
  const similar = fakeSource({ candidates: [{ ...track, title: "Moonlight", artist: "Outro" }] });
  await rejectsWith(service([similar]).obtain("Blue Sky - Moonlight Drive", await tempDir()), "NOT_FOUND");
  assert.equal(similar.fetched, 0);
});

test("serviço: pedido só com o título e duas músicas de artistas diferentes → a mais relevante da fonte", async () => {
  const src = fakeSource({ candidates: [{ ...track, key: "1", title: "Drive", artist: "Banda A" }, { ...track, key: "2", title: "Drive", artist: "Banda B" }] });
  assert.equal((await service([src]).obtain("drive", await tempDir())).candidate.key, "1");
});

test("serviço: fonte fora do ar → SOURCE_UNAVAILABLE; outra fonte atende", async () => {
  const broken = fakeSource({ id: "a", find: async () => { throw new HttpError(503, "x"); } });
  await rejectsWith(service([broken]).obtain("x", await tempDir()), "SOURCE_UNAVAILABLE");
  const off = fakeSource({ id: "b", available: () => false });
  const ok = fakeSource({ id: "c" });
  const a = await service([broken, off, ok]).obtain("blue sky moonlight drive", await tempDir());
  assert.equal(a.candidate.sourceId, "openverse");
  assert.equal(off.fetched, 0);
});

test("serviço: faixa longa demais → TOO_LONG; arquivo grande demais → TOO_LARGE", async () => {
  await rejectsWith(service([fakeSource()], { maxDurationSec: 100 }).obtain("blue sky moonlight drive", await tempDir()), "TOO_LONG");
  const big = fakeSource({ fetch: async () => { throw new MusicError("TOO_LARGE", "x"); } });
  await rejectsWith(service([big]).obtain("blue sky moonlight drive", await tempDir()), "TOO_LARGE");
});

test("serviço: arquivo reprovado na validação → tenta a próxima fonte; sem outra → INVALID_AUDIO", async () => {
  const bad = fakeSource({ id: "local" });
  const good = fakeSource();
  const preparedFrom: string[] = [];
  const preparer: AudioPreparer = {
    prepare: async (f, _l, _d) => {
      if (preparedFrom.push(f.path) === 1) throw new MusicError("INVALID_AUDIO", "html");
      return { ...f, durationSec: 200, converted: false };
    },
  };
  const a = await service([bad, good], { preparer }).obtain("blue sky moonlight drive", await tempDir());
  assert.equal(a.candidate.sourceId, "openverse");
  assert.equal(preparedFrom.length, 2);
  const never: AudioPreparer = { prepare: async () => { throw new MusicError("INVALID_AUDIO", "x"); } };
  await rejectsWith(service([fakeSource()], { preparer: never }).obtain("blue sky moonlight drive", await tempDir()), "INVALID_AUDIO");
  const nd: AudioPreparer = { prepare: async () => { throw new MusicError("NOT_AUTHORIZED", "ND"); } };
  await rejectsWith(service([fakeSource()], { preparer: nd }).obtain("blue sky moonlight drive", await tempDir()), "NOT_AUTHORIZED");
});

class FakeChat implements MusicChatPort {
  readonly calls: Array<[string, ...unknown[]]> = [];
  failAudio = false;
  async sendText(chat: string, body: string, opts?: { replyTo?: string }) { this.calls.push(["text", chat, body, opts?.replyTo]); return "t"; }
  async sendReaction(chat: string, id: string, emoji: string) { this.calls.push(["react", chat, id, emoji]); }
  async markRead(id: string) { this.calls.push(["read", id]); }
  async sendAudio(chat: string, path: string, opts: { mimetype: string; replyTo?: string; seconds?: number }) {
    if (this.failAudio) throw new Error("socket caiu");
    this.calls.push(["audio", chat, path, opts.mimetype, opts.replyTo, opts.seconds]);
    return "a";
  }
  texts() { return this.calls.filter((c) => c[0] === "text").map((c) => c[2] as string); }
  reactions() { return this.calls.filter((c) => c[0] === "react").map((c) => c[3]); }
  order() { return this.calls.filter((c) => c[0] !== "read").map((c) => (c[0] === "react" ? `react:${c[3]}` : c[0])); }
}

let n = 0;
const textEvent = (body: string, over: Partial<{ chatId: string; from: string; messageId: string }> = {}): InboundEvent => ({
  kind: "text",
  from: "5511999999999@s.whatsapp.net",
  chatId: GROUP,
  messageId: `M${++n}`,
  body,
  ...over,
});

const obtained = async (dir: string): Promise<ObtainedAudio> => {
  const path = join(dir, "a.mp3");
  await writeFile(path, "mp3");
  return { candidate: { ...track, license: CC_BY }, file: { path, mimetype: "audio/mpeg", bytes: 3, durationSec: 200, converted: false } };
};

async function makeBot(obtain: (q: string, dir: string) => Promise<ObtainedAudio>, extra: { rate?: RateLimiter } = {}) {
  const chat = new FakeChat();
  const workRoot = join(await tempDir(), "music-tmp");
  const urls: string[] = [];
  const bot = new MusicBot({
    chat,
    service: { obtain, obtainFromUrl: (u, dir) => (urls.push(u), obtain(u, dir)) },
    allowedChats: new Set([GROUP]),
    workRoot,
    suffix: ".msc",
    ...(extra.rate ? { rateLimiter: extra.rate } : {}),
    logger: silentLogger,
  });
  return { bot, chat, workRoot, urls };
}

test("bot: aceita só texto com sufixo em conversa autorizada", async () => {
  const { bot } = await makeBot(obtained);
  assert.equal(bot.accepts(textEvent("Moonlight.msc")), true);
  assert.equal(bot.accepts(textEvent("Moonlight")), false);
  assert.equal(bot.accepts(textEvent("Moonlight.msc", { chatId: "999@g.us" })), false);
  assert.equal(bot.accepts({ kind: "other", from: "x", chatId: GROUP, messageId: "o", type: "imageMessage" }), false);
});

test("bot: sucesso = ⏳ → áudio citando o pedido → créditos → ✅; temporários apagados", async () => {
  const { bot, chat, workRoot } = await makeBot((_q, dir) => obtained(dir));
  const e = textEvent("Blue Sky - Moonlight Drive.msc");
  await bot.handle(e);
  assert.deepEqual(chat.order(), ["react:⏳", "audio", "text", "react:✅"]);
  const audio = chat.calls.find((c) => c[0] === "audio")!;
  assert.deepEqual([audio[3], audio[4], audio[5]], ["audio/mpeg", e.messageId, 200]);
  assert.match(chat.texts()[0]!, /Moonlight Drive.*Blue Sky[\s\S]*Fonte: Jamendo via Openverse.*jamendo\.com\/track\/1[\s\S]*CC BY 3\.0/);
  assert.deepEqual(await readdir(workRoot), []);
});

test("bot: nunca declara sucesso sem o áudio — envio falhou → mensagem de falha, sem créditos e sem ✅", async () => {
  const { bot, chat } = await makeBot((_q, dir) => obtained(dir));
  chat.failAudio = true;
  await bot.handle(textEvent("x.msc"));
  assert.deepEqual(chat.texts(), [MUSIC_MESSAGES.errors.SEND_FAILED]);
  assert.deepEqual(chat.reactions(), ["⏳", "❌"]);
});

test("bot: cada motivo de falha vira a mensagem certa + ❌ (sem links)", async () => {
  for (const code of ["NOT_FOUND", "LOW_CONFIDENCE", "NOT_AUTHORIZED", "DOWNLOAD_UNAVAILABLE", "DOWNLOAD_FAILED", "INVALID_AUDIO", "TOO_LONG", "TOO_LARGE", "SOURCE_UNAVAILABLE"] as const) {
    const { bot, chat } = await makeBot(async () => { throw new MusicError(code, "x"); });
    await bot.handle(textEvent("x.msc"));
    assert.deepEqual(chat.texts(), [MUSIC_MESSAGES.errors[code]], code);
    assert.doesNotMatch(chat.texts()[0]!, /https?:\/\//, "nenhum link como substituto");
    assert.deepEqual(chat.reactions(), ["⏳", "❌"]);
  }
});

test("bot: erro inesperado → mensagem genérica; temporários apagados", async () => {
  const { bot, chat, workRoot } = await makeBot(async () => { throw new TypeError("bug"); });
  await bot.handle(textEvent("x.msc"));
  assert.equal(chat.texts().at(-1), MUSIC_MESSAGES.errors.INTERNAL);
  assert.deepEqual(await readdir(workRoot), []);
});

test("bot: só o sufixo → ajuda; pedido longo → aviso; nada é buscado", async () => {
  let calls = 0;
  const { bot, chat } = await makeBot(async (_q, dir) => { calls++; return obtained(dir); });
  await bot.handle(textEvent(".msc"));
  await bot.handle(textEvent("a".repeat(101) + ".msc"));
  assert.equal(calls, 0);
  assert.match(chat.texts()[0]!, /termine com/);
  assert.equal(chat.texts()[1], MUSIC_MESSAGES.errors.QUERY_TOO_LONG);
});

test("bot: limite por pessoa e pedido repetido", async () => {
  let calls = 0;
  const { bot, chat } = await makeBot(async (_q, dir) => { calls++; return obtained(dir); }, { rate: new RateLimiter(1) });
  const e = textEvent("x.msc");
  await bot.handle(e);
  await bot.handle(e); // repetido: ignorado em silêncio
  await bot.handle(textEvent("y.msc"));
  assert.equal(calls, 1);
  assert.equal(chat.texts().at(-1), MUSIC_MESSAGES.errors.RATE_LIMITED);
});

test("bot: pedidos simultâneos respeitam o limite e uma falha não afeta os outros", async () => {
  let active = 0;
  let peak = 0;
  const chat = new FakeChat();
  const bot = new MusicBot({
    chat,
    service: {
      obtain: async (q, dir) => {
        active++;
        peak = Math.max(peak, active);
        await new Promise((r) => setTimeout(r, 15));
        active--;
        if (q === "falha") throw new MusicError("NOT_FOUND", "x");
        return obtained(dir);
      },
      obtainFromUrl: async () => Promise.reject(new Error("não usado")),
    },
    allowedChats: new Set([GROUP]),
    workRoot: join(await tempDir(), "music-tmp"),
    suffix: ".msc",
    maxConcurrent: 2,
    rateLimiter: new RateLimiter(100),
    logger: silentLogger,
  });
  await Promise.all(["a", "falha", "b", "c"].map((q, i) => bot.handle(textEvent(`${q}.msc`, { from: `p${i}` }))));
  assert.equal(peak, 2);
  assert.equal(chat.calls.filter((c) => c[0] === "audio").length, 3);
  assert.equal(chat.reactions().filter((r) => r === "❌").length, 1);
});

test("router: .msc vai para a música; .sfig e vídeos vão para o handler padrão", async () => {
  const { bot } = await makeBot(obtained);
  const fallback: InboundEvent[] = [];
  const router = new MessageRouter([bot], { handle: async (e) => void fallback.push(e) });
  await router.handle(textEvent("x.msc"));
  await router.handle(textEvent(".sfig"));
  await router.handle({ kind: "video", from: "x", chatId: GROUP, messageId: "v", mediaId: "v", mimeType: "video/mp4", caption: ".sfig" });
  assert.deepEqual(fallback.map((e) => e.kind), ["text", "video"]);
});

test("módulo: desligado não cria bot; ligado sem chave só usa a biblioteca local", async () => {
  const dir = await tempDir();
  const chat = new FakeChat();
  const base = { chat, allowedChats: new Set([GROUP]), logger: silentLogger };
  assert.equal(buildMusicModule({ ...base, config: loadMusicConfig(dir, {}) }), undefined);
  const bot = buildMusicModule({ ...base, config: loadMusicConfig(dir, { MUSIC_ENABLED: "1", MUSIC_OPENVERSE_ENABLED: "0", MUSIC_ARCHIVE_ENABLED: "0" }) });
  assert.ok(bot);
  await bot.handle(textEvent("nada aqui.msc"));
  assert.deepEqual(chat.texts(), [MUSIC_MESSAGES.errors.NOT_FOUND]);
});

test("ponta a ponta: MP3 real da biblioteca → ffprobe → áudio com duração medida → créditos → ✅", async () => {
  const dir = await tempDir();
  await mkdir(join(dir, "music"), { recursive: true });
  await ffmpeg(["-f", "lavfi", "-i", "sine=frequency=440:duration=2", "-c:a", "libmp3lame", join(dir, "music", "Blue Sky - Moonlight Drive.mp3")], 60_000);
  const chat = new FakeChat();
  const bot = buildMusicModule({ chat, allowedChats: new Set([GROUP]), logger: silentLogger, config: loadMusicConfig(dir, { MUSIC_ENABLED: "1", MUSIC_OPENVERSE_ENABLED: "0", MUSIC_ARCHIVE_ENABLED: "0" }) })!;
  await bot.handle(textEvent("Blue Sky - Moonlight Drive.msc"));
  assert.deepEqual(chat.order(), ["react:⏳", "audio", "text", "react:✅"]);
  const audio = chat.calls.find((c) => c[0] === "audio")!;
  assert.equal(audio[3], "audio/mpeg");
  assert.equal(audio[5], 2);
  assert.match(chat.texts()[0]!, /Moonlight Drive.*Blue Sky.*0:02/);

  // Arquivo corrompido na biblioteca: reprovado, nada é enviado.
  await writeFile(join(dir, "music", "Blue Sky - Moonlight Drive.mp3"), "<!DOCTYPE html>");
  const chat2 = new FakeChat();
  const bot2 = buildMusicModule({ chat: chat2, allowedChats: new Set([GROUP]), logger: silentLogger, config: loadMusicConfig(dir, { MUSIC_ENABLED: "1", MUSIC_OPENVERSE_ENABLED: "0", MUSIC_ARCHIVE_ENABLED: "0" }) })!;
  await bot2.handle(textEvent("Blue Sky - Moonlight Drive.msc"));
  assert.ok(!chat2.calls.some((c) => c[0] === "audio"));
  assert.deepEqual(chat2.texts(), [MUSIC_MESSAGES.errors.INVALID_AUDIO]);
  assert.deepEqual(chat2.reactions(), ["⏳", "❌"]);
});
