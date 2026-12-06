/**
 * Identificação musical: pesquisa por artista, pontuação dos candidatos,
 * tentativas alternativas e separação entre erro de pesquisa e de download.
 * Os 16 cenários obrigatórios estão numerados nos nomes dos testes.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { HttpError, MusicError, stateOf, type MusicErrorCode } from "../src/music/errors.ts";
import { parseLicenseUrl } from "../src/music/licensePolicy.ts";
import { MusicService } from "../src/music/MusicService.ts";
import { MusicBot } from "../src/music/MusicBot.ts";
import { MUSIC_MESSAGES } from "../src/music/messages.ts";
import { parseQuery } from "../src/music/queryParser.ts";
import { buildSearchPlan } from "../src/music/searchPlan.ts";
import { detectVersions, rankCandidates } from "../src/music/TrackMatcher.ts";
import type { AudioCandidate, AudioPreparer, AuthorizedAudioSource, MusicChatPort, SearchAttempt } from "../src/music/types.ts";
import type { InboundEvent } from "../src/bot/events.ts";
import { silentLogger } from "../src/util/logger.ts";
import { tempDir } from "./helpers.ts";

const CC_BY = parseLicenseUrl("https://creativecommons.org/licenses/by/4.0/")!;
const rejectsWith = (p: Promise<unknown>, code: MusicErrorCode) => assert.rejects(p, (e: unknown) => e instanceof MusicError && e.code === code, code);
let k = 0;
const cand = (title: string, artist: string, over: Partial<AudioCandidate> = {}): AudioCandidate => ({
  sourceId: "openverse",
  key: `k${++k}`,
  title,
  artist,
  durationSec: 180,
  downloadAllowed: true,
  license: CC_BY,
  ...over,
});
/** Lê o pedido como o serviço lê e devolve a faixa escolhida (ou undefined). */
const pick = (request: string, candidates: AudioCandidate[]) => rankCandidates(parseQuery(request), candidates).accepted[0]?.candidate;

// ---------------- identificação ----------------

test("1. título e artista: escolhe o artista pedido entre faixas de mesmo título", () => {
  const other = cand("Imagine", "Ariana Grande");
  const lennon = cand("Imagine", "John Lennon");
  assert.equal(pick("Imagine - John Lennon", [other, lennon]), lennon);
});

test("2. artista antes do título: a ordem não é presumida", () => {
  const lennon = cand("Imagine", "John Lennon");
  assert.equal(pick("John Lennon - Imagine", [cand("Imagine", "Ariana Grande"), lennon]), lennon);
  const queen = cand("Bohemian Rhapsody", "Queen");
  assert.equal(pick("Bohemian Rhapsody - Queen", [cand("Bohemian Rhapsody", "Panic! at the Disco"), queen]), queen);
});

test("3. título isolado: aceita, prefere a versão original e respeita a relevância da fonte", () => {
  const live = cand("Imagine (Live)", "John Lennon");
  const a = cand("Imagine", "John Lennon");
  const b = cand("Imagine", "Ariana Grande");
  assert.equal(pick("Imagine", [live, a, b]), a, "original antes do ao vivo");
  assert.equal(pick("Imagine", [b, a]), b, "empate sem artista pedido: a mais relevante da fonte");
});

test("4. dois artistas com músicas de mesmo nome: artista diferente NUNCA é escolhido", () => {
  const r = rankCandidates(parseQuery("Evidências - Chitãozinho e Xororó"), [cand("Evidências", "Outro Cantor"), cand("Evidências", "Banda Cover Sertaneja")]);
  assert.deepEqual(r.accepted, []);
  assert.ok(r.rejected.every((x) => x.reason === "artista diferente" && x.titleMatched), "título bateu, artista não");
});

test("5. participação (feat.): no pedido, no título ou no artista da faixa", () => {
  const q = parseQuery("Despacito - Luis Fonsi feat. Daddy Yankee");
  assert.deepEqual([q.parts, q.featuring], [{ left: "Despacito", right: "Luis Fonsi" }, ["Daddy Yankee"]]);
  const inTitle = cand("Despacito (feat. Daddy Yankee)", "Luis Fonsi");
  const inArtist = cand("Despacito", "Luis Fonsi ft. Daddy Yankee");
  assert.ok(pick("Despacito - Luis Fonsi feat. Daddy Yankee", [inTitle]));
  assert.ok(pick("Despacito - Luis Fonsi", [inArtist]));
  assert.ok(pick("Despacito - Daddy Yankee", [inTitle]), "artista convidado também identifica a faixa");
  assert.equal(pick("Despacito - Luis Fonsi", [cand("Despacito", "Daddy Yankee")]), undefined, "o convidado sozinho não é o artista pedido");
});

test("6. acentos, '&'/'e', artigos e pequenas variações de escrita do artista", () => {
  const cx = cand("Evidencias", "Chitaozinho & Xororo");
  assert.equal(pick("Evidências - Chitãozinho e Xororó", [cx]), cx);
  assert.ok(pick("Evidências - Chitãosinho e Xororó", [cx]), "uma letra de diferença em nome longo");
  assert.ok(pick("Evidências - Chitãozinho e Chororó", [cx]), "mesmo som: Ch/X");
  assert.equal(pick("Evidências - Zezé di Camargo", [cx]), undefined, "cantor diferente: não");
  assert.ok(pick("Yesterday - Beatles", [cand("Yesterday", "The Beatles")]));
  assert.ok(pick("HELP! - the beatles", [cand("Help", "The Beatles")]), "maiúsculas e pontuação");
  assert.equal(pick("Yesterday - Bee Gees", [cand("Yesterday", "The Beatles")]), undefined);
});

test("7. cover com título idêntico: reprovado sem pedido; aceito quando pedido", () => {
  const cover = cand("Imagine (Cover)", "John Lennon");
  const tribute = cand("Imagine - John Lennon Tribute", "Banda X");
  assert.equal(pick("Imagine - John Lennon", [cover]), undefined);
  assert.equal(pick("Imagine - John Lennon", [tribute]), undefined, "artista do cover ≠ artista pedido");
  assert.equal(pick("Imagine", [cover]), undefined, "só o título: cover também não é a música");
  assert.equal(pick("Imagine (cover) - John Lennon", [cover]), cover);
  assert.deepEqual(detectVersions("Imagine (Karaoke Version)"), ["karaoke"]);
  assert.equal(pick("Imagine - John Lennon", [cand("Imagine (Instrumental)", "John Lennon")]), undefined);
});

test("8. versão ao vivo: original primeiro; só ao vivo → aceita com nota menor; pedido 'ao vivo' → prioriza", () => {
  const live = cand("Imagine (Ao Vivo)", "John Lennon");
  const studio = cand("Imagine", "John Lennon");
  assert.equal(pick("Imagine - John Lennon", [live, studio]), studio);
  const onlyLive = rankCandidates(parseQuery("Imagine - John Lennon"), [live]).accepted[0]!;
  assert.equal(onlyLive.candidate, live);
  assert.ok(onlyLive.score < 1 && /versão live/.test(onlyLive.note ?? ""));
  assert.equal(pick("Imagine (ao vivo) - John Lennon", [studio, live]), live);
  assert.ok(pick("Live Forever - Oasis", [cand("Live Forever", "Oasis")]), "'Live' que faz parte do nome não é versão");
  assert.equal(rankCandidates(parseQuery("Live Forever - Oasis"), [cand("Live Forever", "Oasis")]).accepted[0]!.score, 1);
});

test("9. remix: original primeiro; remix pedido → prioriza", () => {
  const remix = cand("Imagine (Club Remix)", "John Lennon");
  const studio = cand("Imagine", "John Lennon");
  assert.equal(pick("Imagine - John Lennon", [remix, studio]), studio);
  assert.equal(pick("Imagine remix - John Lennon", [studio, remix]), remix);
});

test("10. resultados sem metadados suficientes: sem artista ou sem título → reprovados", () => {
  const r = rankCandidates(parseQuery("Imagine - John Lennon"), [cand("Imagine", ""), cand("", "John Lennon"), cand("(Live)", "John Lennon")]);
  assert.deepEqual(r.accepted, []);
  assert.deepEqual(r.rejected.map((x) => x.reason), ["faixa sem artista identificado", "sem título comparável", "sem título comparável"]);
});

test("11. primeiro resultado incompatível e segundo correto: escolhe o segundo", () => {
  const wrong = cand("Imagine Dragons Medley", "Fulano");
  const right = cand("Imagine", "John Lennon");
  assert.equal(pick("Imagine - John Lennon", [wrong, right]), right);
});

// ---------------- plano de busca ----------------

test("plano de busca: 'A - B' por campo nos dois sentidos; texto livre por texto/título/artista; máx. 3", () => {
  assert.deepEqual(buildSearchPlan(parseQuery("Imagine - John Lennon")).map((a) => [a.artist, a.title]), [["Imagine", "John Lennon"], ["John Lennon", "Imagine"], [undefined, "Imagine John Lennon"]]);
  assert.deepEqual(buildSearchPlan(parseQuery("Imagine John Lennon")).map((a) => a.label), ["texto", "título", "artista"]);
  assert.deepEqual(buildSearchPlan(parseQuery("Imagine")).map((a) => a.label), ["texto", "título"]);
  assert.equal(buildSearchPlan(parseQuery("Imagine - John Lennon"), 2).length, 2);
});

/** Fonte falsa que responde por tentativa e registra o que foi pedido. */
function source(byAttempt: (a: SearchAttempt) => AudioCandidate[], over: Partial<AuthorizedAudioSource> = {}) {
  const asked: string[] = [];
  const fetched: string[] = [];
  const s: AuthorizedAudioSource = {
    id: "openverse",
    multiAttempt: true,
    available: () => true,
    find: async (a) => (asked.push(a.label), byAttempt(a)),
    fetch: async (c, dir) => {
      fetched.push(c.key);
      const path = join(dir, `${c.key}.mp3`);
      await writeFile(path, "x");
      return { path, mimetype: "audio/mpeg", bytes: 1 };
    },
    ...over,
  };
  return { s, asked, fetched };
}
const pass: AudioPreparer = { prepare: async (f) => ({ ...f, durationSec: 180, converted: false }) };
const service = (sources: AuthorizedAudioSource[]) => new MusicService({ sources, preparer: pass, maxBytes: 1e6, maxDurationSec: 600 });

test("tentativas: para na primeira consulta que acha a música; senão tenta as próximas (máx. 3)", async () => {
  const lennon = cand("Imagine", "John Lennon");
  const first = source(() => [lennon]);
  await service([first.s]).obtain("Imagine - John Lennon", await tempDir());
  assert.deepEqual(first.asked, ["artista+título"]);

  // Só a busca invertida acha (pedido "Título - Artista").
  const second = source((a) => (a.artist === "John Lennon" ? [lennon] : []));
  const got = await service([second.s]).obtain("Imagine - John Lennon", await tempDir());
  assert.equal(got.candidate.key, lennon.key);
  assert.deepEqual(second.asked, ["artista+título", "artista+título invertidos"]);

  // Texto livre com artista: a busca comum não acha; a busca por título acha.
  const free = source((a) => (a.label === "título" ? [cand("Imagine", "Ariana Grande"), lennon] : []));
  assert.equal((await service([free.s]).obtain("Imagine John Lennon", await tempDir())).candidate.key, lennon.key);
  assert.deepEqual(free.asked, ["texto", "título"]);

  const none = source(() => []);
  await rejectsWith(service([none.s]).obtain("Imagine - John Lennon", await tempDir()), "NOT_FOUND");
  assert.equal(none.asked.length, 3, "desiste só depois das 3 tentativas");

  const local = source(() => [], { multiAttempt: false });
  await rejectsWith(service([local.s]).obtain("Imagine - John Lennon", await tempDir()), "NOT_FOUND");
  assert.equal(local.asked.length, 1, "fonte que não busca por campo: uma consulta");
});

// ---------------- obtenção e estados ----------------

test("12. falha no download do primeiro candidato e sucesso no próximo candidato aprovado", async () => {
  const a = cand("Imagine", "John Lennon", { key: "primeiro" });
  const b = cand("Imagine", "John Lennon", { key: "segundo" });
  const wrong = cand("Imagine", "Outro Artista", { key: "errado" });
  const src = source(() => [a, wrong, b], {
    fetch: async (c, dir) => {
      if (c.key === "primeiro") throw new HttpError(503, "instável");
      const path = join(dir, "ok.mp3");
      await writeFile(path, "x");
      return { path, mimetype: "audio/mpeg", bytes: 1 };
    },
  });
  const got = await service([src.s]).obtain("Imagine - John Lennon", await tempDir());
  assert.equal(got.candidate.key, "segundo", "nunca o candidato de outro artista");
});

test("13. música encontrada, mas sem download disponível → DOWNLOAD_UNAVAILABLE (não 'não encontrei')", async () => {
  const locked = source(() => [cand("Imagine", "John Lennon", { downloadAllowed: false })]);
  await rejectsWith(service([locked.s]).obtain("Imagine - John Lennon", await tempDir()), "DOWNLOAD_UNAVAILABLE");
  assert.deepEqual(locked.fetched, []);
  const gone = source(() => [cand("Imagine", "John Lennon")], { fetch: async () => { throw new HttpError(404, "removido"); } });
  await rejectsWith(service([gone.s]).obtain("Imagine - John Lennon", await tempDir()), "DOWNLOAD_UNAVAILABLE");
  assert.equal(MUSIC_MESSAGES.errors.DOWNLOAD_UNAVAILABLE, "❌ Encontrei a música, mas não consegui obter o áudio dessa fonte.");
  assert.equal(stateOf("DOWNLOAD_UNAVAILABLE"), "DOWNLOAD_UNAVAILABLE");
});

test("14. erro de conexão: na pesquisa → SOURCE_UNAVAILABLE; no download de música encontrada → DOWNLOAD_FAILED", async () => {
  const offline = source(() => { throw new TypeError("fetch failed"); });
  await rejectsWith(service([offline.s]).obtain("Imagine - John Lennon", await tempDir()), "SOURCE_UNAVAILABLE");
  assert.equal(offline.asked.length, 1, "fonte fora do ar: não insiste nas outras consultas");
  const flaky = source(() => [cand("Imagine", "John Lennon")], { fetch: async () => { throw new TypeError("fetch failed"); } });
  await rejectsWith(service([flaky.s]).obtain("Imagine - John Lennon", await tempDir()), "DOWNLOAD_FAILED");
  assert.equal(MUSIC_MESSAGES.errors.DOWNLOAD_FAILED.startsWith("❌ Não consegui processar essa música agora. Tente novamente mais tarde."), true);
  assert.deepEqual([stateOf("SOURCE_UNAVAILABLE"), stateOf("DOWNLOAD_FAILED"), stateOf("INVALID_AUDIO"), stateOf("SEND_FAILED")], ["SEARCH_FAILED", "DOWNLOAD_FAILED", "VALIDATION_FAILED", "DELIVERY_FAILED"]);
});

test("15. nenhum resultado compatível → NOT_FOUND; só de outro artista → LOW_CONFIDENCE; nada é baixado", async () => {
  const none = source(() => [cand("Outra Música", "Outro")]);
  await rejectsWith(service([none.s]).obtain("Imagine - John Lennon", await tempDir()), "NOT_FOUND");
  const others = source(() => [cand("Imagine", "Ariana Grande")]);
  await rejectsWith(service([others.s]).obtain("Imagine - John Lennon", await tempDir()), "LOW_CONFIDENCE");
  assert.deepEqual([...none.fetched, ...others.fetched], []);
  assert.equal(MUSIC_MESSAGES.errors.NOT_FOUND, "❌ Não encontrei essa música. Confira o nome e o cantor e tente novamente.");
  assert.deepEqual([stateOf("NOT_FOUND"), stateOf("LOW_CONFIDENCE")], ["NO_MATCH", "LOW_CONFIDENCE"]);
});

test("prioridade do motivo: falha de download de música encontrada vence 'não encontrei' de outra fonte", async () => {
  const empty = source(() => []);
  const found = source(() => [cand("Imagine", "John Lennon")], { fetch: async () => { throw new HttpError(500, "x"); } });
  await rejectsWith(service([empty.s, found.s]).obtain("Imagine - John Lennon", await tempDir()), "DOWNLOAD_FAILED");
});

class FakeChat implements MusicChatPort {
  readonly calls: Array<[string, ...unknown[]]> = [];
  async sendText(_c: string, body: string) { this.calls.push(["text", body]); return "t"; }
  async sendReaction(_c: string, _id: string, emoji: string) { this.calls.push(["react", emoji]); }
  async markRead() {}
  async sendAudio(_c: string, _p: string, o: { mimetype: string; replyTo?: string }) { this.calls.push(["audio", o.mimetype, o.replyTo]); return "a"; }
  order() { return this.calls.map((c) => (c[0] === "react" ? `react:${c[1]}` : c[0])); }
}

test("16. envio bem-sucedido pelo WhatsApp simulado: o artista certo, com créditos e ✅ só depois", async () => {
  const GROUP = "120363000000000001@g.us";
  const lennon = cand("Imagine", "John Lennon", { shareUrl: "https://exemplo.org/imagine" });
  const src = source(() => [cand("Imagine", "Ariana Grande"), lennon]);
  const chat = new FakeChat();
  const bot = new MusicBot({ chat, service: service([src.s]), allowedChats: new Set([GROUP]), workRoot: join(await tempDir(), "w"), suffix: ".msc", logger: silentLogger });
  const ev: InboundEvent = { kind: "text", from: "5511999999999@s.whatsapp.net", chatId: GROUP, messageId: "M16", body: "Imagine - John Lennon.msc" };
  await bot.handle(ev);
  assert.deepEqual(chat.order(), ["react:⏳", "audio", "text", "react:✅"]);
  assert.deepEqual(chat.calls.find((c) => c[0] === "audio"), ["audio", "audio/mpeg", "M16"]);
  assert.match(chat.calls.find((c) => c[0] === "text")![1] as string, /\*Imagine\* — John Lennon/);
  assert.deepEqual(src.fetched, [lennon.key]);
});
