import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { join } from "node:path";
import { readdir, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { proto, type AnyMessageContent, type MiscMessageGenerationOptions, type WAMessage, type WAMessageKey } from "baileys";
import { parseWebp } from "../src/media/StickerValidator.ts";
import { TelegramClient, TelegramError, parsePackName, type FetchLike } from "../src/autopost/telegram/TelegramClient.ts";
import { TelegramStickerSource } from "../src/autopost/telegram/TelegramStickerSource.ts";
import { normalizeStaticSticker, StickerFormatError } from "../src/autopost/telegram/normalizeStatic.ts";
import { convertVideoSticker } from "../src/autopost/telegram/convertVideo.ts";
import { ffmpeg } from "../src/media/ffmpeg.ts";
import { PostedLog } from "../src/autopost/PostedLog.ts";
import { StickerLibrary } from "../src/autopost/StickerLibrary.ts";
import { GroupLibrarySource } from "../src/autopost/sources/GroupLibrarySource.ts";
import { AutoPostScheduler } from "../src/autopost/AutoPostScheduler.ts";
import { buildAutoPostModule } from "../src/autopost/index.ts";
import { describeAutoPostConfig, loadAutoPostConfig } from "../src/autopost/config.ts";
import type { Candidate, CandidateSource, StickerPayload } from "../src/autopost/types.ts";
import { planCycle } from "../src/autopost/planCycle.ts";
import { BaileysChat, DestinationNotAllowedError, type BaileysSocketLike } from "../src/baileys/BaileysChat.ts";
import { silentLogger, type Logger } from "../src/util/logger.ts";
import { tempDir } from "./helpers.ts";

const TOKEN = "123456789:AAH_secret-token-ABCDEFGHIJKLMNOP";
const GROUP = "120363000000000001@g.us";
const DAY = 24 * 3600_000;

type SharpFn = (input: Buffer | { create: { width: number; height: number; channels: 4; background: { r: number; g: number; b: number; alpha: number } } }) => {
  webp(o: { quality: number }): { toBuffer(): Promise<Buffer> };
};
const sharp = createRequire(import.meta.url)("sharp") as SharpFn;
const webpOf = (width: number, height: number) => sharp({ create: { width, height, channels: 4, background: { r: 200, g: 30, b: 30, alpha: 1 } } }).webp({ quality: 80 }).toBuffer();

/** Logger que guarda tudo o que seria escrito (para provar que o token nunca aparece). */
function captureLogger(lines: string[]): Logger {
  const l: Logger = {
    info: (m, f) => void lines.push(`${m} ${JSON.stringify(f ?? {})}`),
    warn: (m, f) => void lines.push(`${m} ${JSON.stringify(f ?? {})}`),
    error: (m, f) => void lines.push(`${m} ${JSON.stringify(f ?? {})}`),
    debug: (m, f) => void lines.push(`${m} ${JSON.stringify(f ?? {})}`),
    child: () => l,
  } as Logger;
  return l;
}

/** Bot API falsa: pacotes, getFile e download. Registra as URLs pedidas. */
function fakeTelegram(opts: { packs: Record<string, Array<{ uid: string; animated?: boolean; video?: boolean }>>; files?: Record<string, Buffer>; failDownload?: Set<string> }) {
  const urls: string[] = [];
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  const fetchFn: FetchLike = async (url) => {
    urls.push(url);
    const u = new URL(url);
    if (u.pathname.endsWith("/getStickerSet")) {
      const name = u.searchParams.get("name")!;
      const pack = opts.packs[name];
      if (!pack) return json({ ok: false, error_code: 400, description: "Bad Request: STICKERSET_INVALID" }, 400);
      return json({
        ok: true,
        result: {
          name,
          title: name,
          stickers: pack.map((s) => ({ file_id: `F-${s.uid}`, file_unique_id: s.uid, width: 512, height: 512, is_animated: !!s.animated, is_video: !!s.video })),
        },
      });
    }
    if (u.pathname.endsWith("/getFile")) {
      const id = u.searchParams.get("file_id")!;
      return json({ ok: true, result: { file_id: id, file_path: `stickers/${id}.webp`, file_size: 1000 } });
    }
    const m = /\/file\/bot[^/]+\/stickers\/F-(.+)\.webp$/.exec(u.pathname);
    if (m) {
      if (opts.failDownload?.has(m[1]!)) return new Response("x", { status: 404 });
      return new Response(new Uint8Array(opts.files?.[m[1]!] ?? Buffer.from(`webp-${m[1]}`)), { status: 200 });
    }
    return new Response("?", { status: 404 });
  };
  return { fetchFn, urls };
}

// ---------------- cliente ----------------

test("parsePackName: aceita nome e link t.me/addstickers; recusa lixo", () => {
  assert.equal(parsePackName("Animals_by_bot"), "Animals_by_bot");
  assert.equal(parsePackName("https://t.me/addstickers/Animals_by_bot"), "Animals_by_bot");
  assert.equal(parsePackName("t.me/addstickers/Gatos/"), "Gatos");
  assert.equal(parsePackName("../etc/passwd"), undefined);
  assert.equal(parsePackName("https://evil.com/addstickers/x"), undefined);
});

test("TelegramClient: o token nunca aparece nas mensagens de erro", async () => {
  assert.throws(() => new TelegramClient({ token: "abc" }), TelegramError);
  const { fetchFn } = fakeTelegram({ packs: {} });
  const c = new TelegramClient({ token: TOKEN, fetch: fetchFn });
  const err = (await c.getStickerSet("NaoExiste").catch((e: Error) => e)) as Error;
  assert.ok(err instanceof TelegramError);
  assert.match(err.message, /STICKERSET_INVALID/);
  assert.ok(!err.message.includes(TOKEN));

  const offline = new TelegramClient({
    token: TOKEN,
    fetch: async (url) => {
      throw new TypeError(`fetch failed ${url}`);
    },
  });
  const e2 = (await offline.getStickerSet("X").catch((e: Error) => e)) as Error;
  assert.equal(e2.message, "Telegram getStickerSet: falha de rede");

  const echo = new TelegramClient({ token: TOKEN, fetch: async () => new Response(JSON.stringify({ ok: false, description: `token ${TOKEN} ruim` })) });
  const e3 = (await echo.getStickerSet("X").catch((e: Error) => e)) as Error;
  assert.ok(!e3.message.includes(TOKEN) && e3.message.includes("<token>"));
});

test("TelegramClient: download em memória com limite de tamanho", async () => {
  const { fetchFn } = fakeTelegram({ packs: {}, files: { big: Buffer.alloc(3000, 1), ok: Buffer.from("RIFF") } });
  const c = new TelegramClient({ token: TOKEN, fetch: fetchFn, maxFileBytes: 2000 });
  assert.deepEqual(await c.downloadFile("F-ok"), Buffer.from("RIFF"));
  await assert.rejects(c.downloadFile("F-big"), /grande demais/);
});

// ---------------- ajuste do formato ----------------

test("normalizeStaticSticker: 512x300 vira 512x512 ≤ 100 KB; já no formato volta igual; não-WebP é recusado", async () => {
  const wide = await webpOf(512, 300);
  const out = await normalizeStaticSticker(wide);
  const info = parseWebp(out);
  assert.equal(info.width, 512);
  assert.equal(info.height, 512);
  assert.equal(info.animated, false);
  assert.ok(out.length <= 100 * 1024);

  const square = await webpOf(512, 512);
  assert.equal(await normalizeStaticSticker(square), square);
  await assert.rejects(normalizeStaticSticker(Buffer.from("não é imagem")), StickerFormatError);
});

// ---------------- fonte ----------------

test("fonte Telegram: só estáticas, sem duplicatas entre pacotes, respeita a repetição; baixa só na hora do envio", async () => {
  let now = 1000 * DAY;
  const { fetchFn, urls } = fakeTelegram({
    packs: {
      A: [{ uid: "a1" }, { uid: "a2" }, { uid: "anim", animated: true }, { uid: "vid", video: true }],
      B: [{ uid: "a2" }, { uid: "b1" }],
    },
  });
  const posted = new PostedLog({ keepDays: 31, now: () => now });
  const normalized: string[] = [];
  const src = new TelegramStickerSource({
    client: new TelegramClient({ token: TOKEN, fetch: fetchFn }),
    packs: ["A", "B", "Sumiu"],
    posted,
    now: () => now,
    normalize: async (d) => {
      normalized.push(d.toString());
      return Buffer.from(`ok:${d}`);
    },
  });
  const list = await src.candidates(30);
  assert.deepEqual(list.map((c) => c.key).sort(), ["telegram:a1", "telegram:a2", "telegram:b1"]);
  assert.ok(list.every((c) => !c.sound));
  assert.ok(!urls.some((u) => u.includes("getFile")), "nada é baixado antes do envio");

  const a1 = list.find((c) => c.key === "telegram:a1")!;
  const payload = await a1.load();
  assert.deepEqual(payload, { type: "webp", data: Buffer.from("ok:webp-a1"), animated: false });
  a1.markPosted();
  assert.equal((await src.candidates(30)).length, 2, "enviada espera 30 dias");
  now += 31 * DAY;
  assert.equal((await src.candidates(30)).length, 3);

  // Lista do pacote fica em cache (só ids): não pede de novo antes de 6 h.
  // (O pacote que não existe é tentado de novo a cada ciclo.)
  const packCalls = () => urls.filter((u) => u.includes("getStickerSet") && !u.includes("Sumiu")).length;
  const before = packCalls();
  await src.candidates(30);
  assert.equal(packCalls(), before);
  now += 7 * 3600_000; // passou de 6 h: busca a lista de novo
  await src.candidates(30);
  assert.equal(packCalls(), before + 2);

  // Duas falhas: a figurinha é ignorada.
  const b1 = (await src.candidates(30)).find((c) => c.key === "telegram:b1")!;
  b1.markFailed();
  b1.markFailed();
  assert.ok(!(await src.candidates(30)).some((c) => c.key === "telegram:b1"));
});

// ---------------- figurinhas de vídeo ----------------

test("convertVideoSticker: WebM VP9 com transparência vira WebP animado 512x512 ≤ 500 KB; pasta temporária some", async () => {
  const d = await tempDir();
  const webm = join(d, "v.webm");
  // Igual às do Telegram: VP9 com canal alfa, um lado com 512 px, até 3 s.
  await ffmpeg(["-f", "lavfi", "-i", "testsrc2=size=512x300:rate=30:duration=2", "-vf", "format=yuva420p", "-c:v", "libvpx-vp9", "-b:v", "300k", "-auto-alt-ref", "0", "-an", webm], 60_000);
  const tmpBefore = (await readdir(tmpdir())).filter((n) => n.startsWith("autopost-tg-")).length;
  const out = await convertVideoSticker(await readFile(webm));
  const info = parseWebp(out.data);
  assert.equal(out.animated, true);
  assert.equal(info.animated, true);
  assert.equal(info.width, 512);
  assert.equal(info.height, 512);
  assert.ok(info.hasAlpha, "fundo transparente nas bordas");
  assert.ok(out.data.length <= 500 * 1024);
  assert.ok(info.durationMs > 1500 && info.durationMs <= 10_000);
  assert.ok((info.frameCount ?? 0) > 10);
  assert.equal((await readdir(tmpdir())).filter((n) => n.startsWith("autopost-tg-")).length, tmpBefore, "nada fica no disco");
  await assert.rejects(convertVideoSticker(Buffer.from("não é vídeo")), StickerFormatError);
});

test("fonte Telegram: vídeos entram marcados como pesados e são convertidos só no envio; .tgs fica de fora", async () => {
  const { fetchFn, urls } = fakeTelegram({
    packs: { V: [{ uid: "s1" }, { uid: "v1", video: true }, { uid: "v2", video: true }, { uid: "v3", video: true }, { uid: "v4", video: true }, { uid: "tgs", animated: true }] },
  });
  const converted: string[] = [];
  const src = new TelegramStickerSource({
    client: new TelegramClient({ token: TOKEN, fetch: fetchFn }),
    packs: ["V"],
    posted: new PostedLog({ keepDays: 31 }),
    video: true,
    normalize: async (b) => b,
    convertVideo: async (b) => {
      converted.push(b.toString());
      return { data: Buffer.from(`anim:${b}`), animated: true };
    },
  });
  const list = await src.candidates(30);
  const keys = list.map((c) => c.key);
  assert.equal(list.length, 5, "1 estática + 4 vídeos (o limite por ciclo é do agendador)");
  assert.ok(keys.includes("telegram:s1"));
  assert.ok(!keys.includes("telegram:tgs"));
  assert.deepEqual(list.filter((c) => c.heavy).map((c) => c.key).sort(), ["telegram:v1", "telegram:v2", "telegram:v3", "telegram:v4"]);
  assert.ok(!list.find((c) => c.key === "telegram:s1")!.heavy);
  assert.ok(list.every((c) => !c.sound));
  assert.equal(converted.length, 0, "nada convertido antes do envio");
  assert.ok(!urls.some((u) => u.includes("getFile")));

  const vid = list.find((c) => /telegram:v\d/.test(c.key))!;
  const p = await vid.load();
  assert.equal(p.type, "webp");
  assert.equal(p.type === "webp" && p.animated, true);
  assert.equal(converted.length, 1);
  const st = await list.find((c) => c.key === "telegram:s1")!.load();
  assert.equal(st.type === "webp" && st.animated, false, "estática continua estática");
  assert.equal(converted.length, 1, "estática não passa pelo ffmpeg");

  // Vídeo desligado: só as estáticas (igual a antes).
  const soEstaticas = new TelegramStickerSource({ client: new TelegramClient({ token: TOKEN, fetch: fetchFn }), packs: ["V"], posted: new PostedLog({ keepDays: 31 }), video: false });
  assert.deepEqual((await soEstaticas.candidates(30)).map((c) => c.key), ["telegram:s1"]);
});

test("config: AUTOPOST_TELEGRAM_PACKS aceita array JSON, vírgula ou um por linha (links ou nomes; repetidos saem)", async () => {
  const d = await tempDir();
  const esperado = ["A_by_x", "B", "C"];
  const formas = [
    '["https://t.me/addstickers/A_by_x", "B", "C", "B"]',
    "https://t.me/addstickers/A_by_x, B,C",
    "https://t.me/addstickers/A_by_x\nB\n https://t.me/addstickers/C\nhttps://t.me/addstickers/B",
    "A_by_x; B; C",
  ];
  for (const f of formas) assert.deepEqual(loadAutoPostConfig(d, { AUTOPOST_TELEGRAM_PACKS: f }).telegramPacks, esperado, f);
  assert.deepEqual(loadAutoPostConfig(d, {}).telegramPacks, []);
  assert.throws(() => loadAutoPostConfig(d, { AUTOPOST_TELEGRAM_PACKS: '["A", ' }), /array inválido/);
  assert.throws(() => loadAutoPostConfig(d, { AUTOPOST_TELEGRAM_PACKS: '["A", 3]' }), /só textos/);
  assert.throws(() => loadAutoPostConfig(d, { AUTOPOST_TELEGRAM_PACKS: "https://exemplo.com/x" }), /inválidos/);
});

test("config: vídeos do Telegram ligados por padrão (15 por ciclo); 0 desliga", async () => {
  const d = await tempDir();
  assert.equal(loadAutoPostConfig(d, {}).telegramVideoPerCycle, 15);
  assert.equal(loadAutoPostConfig(d, { AUTOPOST_TELEGRAM_VIDEO_MAX: "0" }).telegramVideoPerCycle, 0);
  assert.throws(() => loadAutoPostConfig(d, { AUTOPOST_TELEGRAM_VIDEO_MAX: "500" }), /AUTOPOST_TELEGRAM_VIDEO_MAX/);
});

test("registro de envios: grava só ids e datas, recarrega e esquece os antigos", async () => {
  const d = await tempDir();
  const path = join(d, "autopost", "telegram-enviadas.json");
  let now = 1000 * DAY;
  const a = new PostedLog({ path, keepDays: 31, now: () => now });
  await a.load();
  a.markPosted("x1");
  now += 40 * DAY;
  a.markPosted("x2");
  await a.flush();
  const text = await readFile(path, "utf8");
  assert.ok(!text.includes("x1") && text.includes("x2"));
  const b = new PostedLog({ path, keepDays: 31, now: () => now });
  await b.load();
  assert.equal(b.canPost("x2", 30), false);
  assert.equal(b.canPost("x1", 30), true);
});

// ---------------- ciclo com as duas fontes ----------------

function rawSticker(seed: number, audio: boolean): Buffer {
  const base = Buffer.from(
    proto.Message.StickerMessage.encode({
      fileSha256: Buffer.alloc(32, seed),
      fileEncSha256: Buffer.alloc(32, seed + 1),
      mediaKey: Buffer.alloc(32, seed + 2),
      directPath: `/v/s${seed}`,
      mimetype: "image/webp",
    }).finish(),
  );
  return audio ? Buffer.concat([base, Buffer.from([0xd2, 0x01, 0x00])]) : base;
}

function instantScheduler(sources: CandidateSource[], publish: (chat: string, p: StickerPayload) => Promise<string>, perCycle: number) {
  return new AutoPostScheduler({
    config: { intervalMin: 240, perCycle, gapMinSec: 30, gapMaxSec: 60, soundShare: 0.5, repeatDays: 30, quietStartHour: 0, quietEndHour: 0, tzOffsetMin: -180, runOnStartSec: 0 },
    sources,
    publisher: { publish },
    targets: () => [GROUP],
    rng: () => 0.5,
    setTimer: (fn) => {
      queueMicrotask(fn);
      return setTimeout(() => {}, 0);
    },
    clearTimer: () => {},
  });
}

test("planCycle: vídeos saem na proporção natural, mas nunca acima do limite por ciclo", () => {
  // Como os pacotes reais: ~36% estáticas e ~64% vídeos.
  const items: Array<{ id: string; sound: boolean; heavy?: boolean }> = [
    ...Array.from({ length: 455 }, (_, i) => ({ id: `s${i}`, sound: false })),
    ...Array.from({ length: 800 }, (_, i) => ({ id: `v${i}`, sound: false, heavy: true })),
  ];
  let seed = 7;
  const rng = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
  let heavyTotal = 0;
  for (let r = 0; r < 50; r++) {
    const semLimite = planCycle(items, 30, 0.5, rng);
    heavyTotal += semLimite.filter((x) => x.heavy).length;
    const comLimite = planCycle(items, 30, 0.5, rng, 15);
    assert.equal(comLimite.length, 30, "as trocadas são repostas com estáticas");
    assert.ok(comLimite.filter((x) => x.heavy).length <= 15);
    assert.ok(comLimite.filter((x) => x.heavy).length >= 10, "vídeos não somem do ciclo");
    assert.equal(new Set(comLimite.map((x) => x.id)).size, 30, "sem repetidas");
  }
  const media = heavyTotal / 50;
  assert.ok(media > 15 && media < 23, `sem limite, ~64% de vídeos (média ${media})`);
  // Só vídeos e limite 2: o ciclo fica menor em vez de passar do limite.
  assert.equal(planCycle(items.filter((x) => x.heavy), 30, 0.5, rng, 2).length, 2);
});

test("ciclo: intervalo de 30 a 60 s entre figurinhas, descontando o tempo de baixar/converter", async () => {
  let now = 1_000_000;
  const mk = (key: string, loadMs: number): Candidate => ({
    key, sound: false, source: "t",
    load: async () => { now += loadMs; return { type: "webp", data: Buffer.from(key), animated: false }; },
    markPosted: () => {}, markFailed: () => {},
  });
  const src: CandidateSource = { name: "t", candidates: async () => [mk("a", 0), mk("b", 10_000), mk("c", 10_000), mk("d", 0)] };
  const rolls = [0, 0, 1, 0.5, 0, 0.5];
  let r = 0;
  const waits: number[] = [];
  const s = new AutoPostScheduler({
    config: { intervalMin: 240, perCycle: 4, gapMinSec: 30, gapMaxSec: 60, soundShare: 0, repeatDays: 30, quietStartHour: 0, quietEndHour: 0, tzOffsetMin: -180, runOnStartSec: 0 },
    sources: [src],
    publisher: { publish: async () => "id" },
    targets: () => [GROUP],
    now: () => now,
    rng: () => rolls[r++ % rolls.length]!,
    setTimer: (fn, ms) => {
      waits.push(ms);
      now += ms;
      queueMicrotask(fn);
      return setTimeout(() => {}, 0);
    },
    clearTimer: () => {},
  });
  const sentAt: number[] = [];
  const s2 = s as unknown as { d: { publisher: { publish: () => Promise<string> } } };
  s2.d.publisher.publish = async () => (sentAt.push(now), "id");
  const rep = await s.runCycle();
  assert.equal(rep.sent, 4);
  const gaps = sentAt.slice(1).map((t, i) => (t - sentAt[i]!) / 1000);
  assert.ok(gaps.every((g) => g >= 30 && g <= 60), `intervalos entre envios: ${gaps.join(", ")} s`);
  assert.ok(waits.some((w) => w < 30_000), "o tempo de conversão foi descontado da espera");
});

test("config: intervalo entre figurinhas padrão 30–60 s; mínimo maior que o máximo é recusado", async () => {
  const d = await tempDir();
  const c = loadAutoPostConfig(d, {});
  assert.equal(c.gapMinSec, 30);
  assert.equal(c.gapMaxSec, 60);
  const c2 = loadAutoPostConfig(d, { AUTOPOST_GAP_MIN_S: "20", AUTOPOST_GAP_MAX_S: "40" });
  assert.deepEqual([c2.gapMinSec, c2.gapMaxSec], [20, 40]);
  assert.throws(() => loadAutoPostConfig(d, { AUTOPOST_GAP_MIN_S: "50", AUTOPOST_GAP_MAX_S: "40" }), /AUTOPOST_GAP_MAX_S/);
});

test("ciclo: limite de vídeos vale também para as substitutas", async () => {
  const mk = (key: string, heavy: boolean, fail = false): Candidate => ({
    key, sound: false, source: "t", heavy,
    load: async () => { if (fail) throw new Error("x"); return { type: "webp", data: Buffer.from(key), animated: heavy }; },
    markPosted: () => {}, markFailed: () => {},
  });
  const src: CandidateSource = { name: "t", candidates: async () => [mk("v1", true, true), mk("v2", true), mk("v3", true), mk("s1", false), mk("s2", false), mk("s3", false)] };
  const sent: string[] = [];
  const s = new AutoPostScheduler({
    config: { intervalMin: 240, perCycle: 4, gapMinSec: 30, gapMaxSec: 60, soundShare: 0, repeatDays: 30, quietStartHour: 0, quietEndHour: 0, tzOffsetMin: -180, runOnStartSec: 0, maxHeavyPerCycle: 1 },
    sources: [src],
    publisher: { publish: async (_c, p) => (sent.push(p.type === "webp" ? p.data.toString() : "ref"), "id") },
    targets: () => [GROUP],
  });
  const r = await s.runCycle();
  assert.ok(sent.filter((k) => k.startsWith("v")).length <= 1, `no máximo 1 vídeo: ${sent.join(",")}`);
  assert.ok(!sent.includes("v1"));
  assert.equal(r.sent, sent.length);
});

test("ciclo: metade com som (grupo) e metade sem som (Telegram); download que falha é trocado por outra", async () => {
  const lib = new StickerLibrary({ maxItems: 50, maxAgeDays: 60 });
  for (let i = 0; i < 5; i++) lib.add({ id: `s${i}`, sound: true, animated: true, raw: rawSticker(i, true) }, GROUP);
  const { fetchFn } = fakeTelegram({
    packs: { P: Array.from({ length: 8 }, (_, i) => ({ uid: `t${i}` })) },
    failDownload: new Set(["t0", "t1", "t2", "t3"]),
  });
  const tg = new TelegramStickerSource({ client: new TelegramClient({ token: TOKEN, fetch: fetchFn }), packs: ["P"], posted: new PostedLog({ keepDays: 31 }), normalize: async (d) => d });
  const sent: StickerPayload[] = [];
  const r = await instantScheduler([new GroupLibrarySource(lib), tg], async (_c, p) => {
    sent.push(p);
    return "id";
  }, 8).runCycle();
  assert.equal(r.status, "sent");
  assert.equal(sent.filter((p) => p.type === "ref").length, 4, "4 com som do grupo");
  assert.equal(sent.filter((p) => p.type === "webp").length, 4, "4 sem som do Telegram (as que falharam foram trocadas)");
  assert.equal(r.sent, 8);
});

test("ciclo: Telegram fora do ar não derruba o ciclo; o grupo continua", async () => {
  const lib = new StickerLibrary({ maxItems: 50, maxAgeDays: 60 });
  for (let i = 0; i < 3; i++) lib.add({ id: `m${i}`, sound: false, animated: false, raw: rawSticker(i, false) }, GROUP);
  const tg = new TelegramStickerSource({
    client: new TelegramClient({ token: TOKEN, fetch: async () => { throw new Error("offline"); } }),
    packs: ["P"],
    posted: new PostedLog({ keepDays: 31 }),
  });
  const r = await instantScheduler([new GroupLibrarySource(lib), tg], async () => "id", 30).runCycle();
  assert.equal(r.status, "sent");
  assert.equal(r.sent, 3);
});

// ---------------- configuração, módulo e envio ----------------

test("config/módulo: Telegram só liga com token + pacotes; o token nunca vai para o log", async () => {
  const d = await tempDir();
  const c = loadAutoPostConfig(d, { AUTOPOST_MODE: "on", TELEGRAM_BOT_TOKEN: TOKEN, AUTOPOST_TELEGRAM_PACKS: "A, https://t.me/addstickers/B, A" });
  assert.deepEqual(c.telegramPacks, ["A", "B"]);
  assert.ok(!JSON.stringify(describeAutoPostConfig(c)).includes(TOKEN));
  assert.throws(() => loadAutoPostConfig(d, { AUTOPOST_TELEGRAM_PACKS: "nome-com-hífen" }), /inválidos/);

  const lines: string[] = [];
  const { fetchFn } = fakeTelegram({ packs: { A: [{ uid: "x" }], B: [] } });
  const mod = buildAutoPostModule({ config: c, publisher: { publish: async () => "id" }, defaultTargets: () => [GROUP], logger: captureLogger(lines), fetch: fetchFn, normalize: async (b) => b });
  assert.deepEqual(mod!.sources.map((s) => s.name), ["grupo", "telegram"]);
  await mod!.sources[1]!.candidates(30);
  assert.ok(lines.length > 0 && lines.every((l) => !l.includes(TOKEN)), "nenhuma linha de log com o token");

  const semToken = buildAutoPostModule({ config: { ...c, telegramToken: undefined }, publisher: { publish: async () => "id" }, defaultTargets: () => [], logger: silentLogger });
  assert.deepEqual(semToken!.sources.map((s) => s.name), ["grupo"]);
});

class SendSocket implements BaileysSocketLike {
  sent: Array<{ jid: string; content: AnyMessageContent }> = [];
  user = { id: "5511000000000:7@s.whatsapp.net" };
  async sendMessage(jid: string, content: AnyMessageContent, _o?: MiscMessageGenerationOptions): Promise<WAMessage> {
    this.sent.push({ jid, content });
    return { key: { remoteJid: jid, id: `B${this.sent.length}`, fromMe: true } } as WAMessage;
  }
  async readMessages(_k: WAMessageKey[]): Promise<void> {}
  async updateMediaMessage(m: WAMessage): Promise<WAMessage> {
    return m;
  }
}

test("sendStickerData: envia os bytes da memória como figurinha estática, só para conversas autorizadas", async () => {
  const sock = new SendSocket();
  const chat = new BaileysChat(sock, { allowedChats: new Set([GROUP]), logger: silentLogger });
  const data = await webpOf(512, 512);
  const id = await chat.sendStickerData(GROUP, data);
  assert.ok(chat.sentByBot(id));
  const content = sock.sent[0]!.content as { sticker: Buffer; isAnimated: boolean };
  assert.equal(content.sticker, data);
  assert.equal(content.isAnimated, false);
  await assert.rejects(chat.sendStickerData("120363999999999999@g.us", data), DestinationNotAllowedError);
});
