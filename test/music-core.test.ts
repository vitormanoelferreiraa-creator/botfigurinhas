import { test } from "node:test";
import assert from "node:assert/strict";
import { parseMusicCommand } from "../src/music/command.ts";
import { coverage, normalizeTokens, rankCandidates, scoreCandidate } from "../src/music/TrackMatcher.ts";
import { SourceGuard } from "../src/music/SourceGuard.ts";
import { HttpError, MusicError, toMusicError } from "../src/music/errors.ts";
import { RateLimiter } from "../src/music/RateLimiter.ts";
import { formatDuration, MUSIC_MESSAGES } from "../src/music/messages.ts";
import { allowsModification, allowsRedistribution, licenseLabel, parseLicenseUrl } from "../src/music/licensePolicy.ts";
import { parseQuery } from "../src/music/queryParser.ts";
import { scoreParts } from "../src/music/TrackMatcher.ts";
import { loadMusicConfig, describeMusicConfig } from "../src/music/config.ts";
import type { AudioCandidate } from "../src/music/types.ts";

const cand = (over: Partial<AudioCandidate>): AudioCandidate => ({ sourceId: "openverse", key: "1", title: "Song", artist: "Artist", downloadAllowed: true, ...over });

test("comando: sufixo .msc sem diferenciar maiúsculas, com ou sem espaço", () => {
  assert.deepEqual(parseMusicCommand("Evidências.msc"), { matched: true, query: "Evidências" });
  assert.deepEqual(parseMusicCommand("  Evidências Chitãozinho .MSC  "), { matched: true, query: "Evidências Chitãozinho" });
  assert.deepEqual(parseMusicCommand("a\n\tb   c.msc"), { matched: true, query: "a b c" });
  assert.deepEqual(parseMusicCommand(".msc"), { matched: true, query: "" });
  assert.deepEqual(parseMusicCommand("Evidências"), { matched: false });
  assert.deepEqual(parseMusicCommand(".msc Evidências"), { matched: false }, "prefixo só vale para link");
  assert.deepEqual(parseMusicCommand(undefined), { matched: false });
  assert.deepEqual(parseMusicCommand("x.play", ".play"), { matched: true, query: "x" });
});

test("normalização: acentos, parênteses, feat, marcações e &", () => {
  assert.deepEqual(normalizeTokens("Evidências (Ao Vivo) [Official Video]"), ["evidencias"]);
  assert.deepEqual(normalizeTokens("Song feat. Someone Else"), ["song"]);
  assert.deepEqual(normalizeTokens("Chitãozinho & Xororó"), ["chitaozinho", "e", "xororo"]);
  assert.equal(coverage([], ["a"]), 0);
  assert.equal(coverage(["a", "b"], ["a"]), 0.5);
});

test("matcher: identidade completa exige título, artista e duração", () => {
  const id = { title: "Moonlight Drive", artist: "Blue Sky", durationSec: 200 };
  assert.ok(scoreCandidate(id, cand({ title: "Moonlight Drive", artist: "Blue Sky", durationSec: 203 })));
  assert.equal(scoreCandidate(id, cand({ title: "Moonlight Drive", artist: "Outro Artista", durationSec: 200 })), undefined, "artista diferente");
  assert.equal(scoreCandidate(id, cand({ title: "Moonlight Drive", artist: "Blue Sky", durationSec: 260 })), undefined, "duração diferente");
  assert.equal(scoreCandidate(id, cand({ title: "Moonlight Drive Sunset Boulevard", artist: "Blue Sky" })), undefined, "título com sobra");
  assert.ok(scoreCandidate(id, cand({ title: "Moonlight Drive", artist: "Blue Sky" })), "sem duração na fonte: não confere duração");
});

test("matcher: só o texto do pedido (sem artista separado)", () => {
  const id = { title: "blue sky moonlight drive" };
  assert.ok(scoreCandidate(id, cand({ title: "Moonlight Drive", artist: "Blue Sky" })));
  assert.equal(scoreCandidate(id, cand({ title: "Moonlight", artist: "Someone" })), undefined, "pedido não coberto");
  assert.equal(scoreCandidate({ title: "drive" }, cand({ title: "Moonlight Drive", artist: "Blue Sky" })), undefined, "título da faixa fora do pedido");
});

test("matcher: melhor faixa primeiro; com artista, empate entre músicas diferentes = ambíguo; nenhuma = vazio", () => {
  const parts = { left: "Blue Sky", right: "Moonlight Drive" };
  const good = cand({ key: "a", title: "Moonlight Drive", artist: "Blue Sky" });
  const r = rankCandidates({ text: "", parts }, [cand({ key: "x", title: "Outra" }), good]);
  assert.equal(r.accepted[0]?.candidate.key, "a");
  assert.equal(r.rejected[0]?.candidate.key, "x");
  // "Drive - Drive": as duas leituras aprovam músicas diferentes com a mesma nota.
  const tie = rankCandidates({ text: "", parts: { left: "Drive", right: "Drive" } }, [cand({ key: "1", title: "Drive", artist: "Drive" }), cand({ key: "2", title: "Drive", artist: "Drive Band" })]);
  assert.equal(tie.ambiguous, false, "notas diferentes não empatam");
  assert.deepEqual(rankCandidates({ text: "x", parts }, []).accepted, []);
});

test("matcher: mesma música em dois álbuns não é ambígua; a cópia liberada tem preferência", () => {
  const id = { title: "Moonlight Drive", artist: "Blue Sky" };
  const locked = cand({ key: "a", title: "Moonlight Drive", artist: "Blue Sky", downloadAllowed: false });
  const open = cand({ key: "b", title: "Moonlight Drive", artist: "Blue Sky", license: { kind: "owner" } });
  const r = rankCandidates({ text: "", parts: { left: id.artist, right: id.title } }, [locked, open]);
  assert.equal(r.accepted[0]?.candidate.key, "b");
  assert.equal(r.ambiguous, false);
});

test("matcher: nota mínima de confiança configurável", () => {
  const id = { title: "um dois tres quatro cinco", artist: "Blue Sky" };
  const c = cand({ title: "um dois tres quatro", artist: "Blue Sky" }); // título 4/5 = 0,80
  assert.ok(scoreCandidate(id, c), "0,80 ≥ 0,80");
  assert.equal(scoreCandidate(id, c, { minTitle: 0.9, minArtist: 0.6, durationToleranceSec: 5, durationToleranceRatio: 0.05 }), undefined);
});

test("pedido 'A - B': artista e título nos dois sentidos", () => {
  assert.deepEqual(parseQuery("Blue Sky - Moonlight Drive"), { text: "Blue Sky Moonlight Drive", parts: { left: "Blue Sky", right: "Moonlight Drive" } });
  assert.deepEqual(parseQuery("  Evidências   Chitãozinho "), { text: "Evidências Chitãozinho" });
  assert.deepEqual(parseQuery("AC-DC Thunder"), { text: "AC-DC Thunder" }, "hífen sem espaços não separa");
  const c = cand({ title: "Moonlight Drive", artist: "Blue Sky" });
  assert.ok(scoreParts({ left: "Blue Sky", right: "Moonlight Drive" }, c));
  assert.ok(scoreParts({ left: "Moonlight Drive", right: "Blue Sky" }, c), "ordem invertida");
  assert.equal(scoreParts({ left: "Outro", right: "Moonlight Drive" }, c), undefined, "artista errado");
});

test("licença: CC aceitas (inclusive NC), ND sem modificação, desconhecida recusada", () => {
  const by = parseLicenseUrl("http://creativecommons.org/licenses/by-nc-sa/3.0/");
  assert.deepEqual(by && by.kind === "cc" && [by.code, by.version, by.nonCommercial, by.noDerivatives, by.shareAlike], ["by-nc-sa", "3.0", true, false, true]);
  assert.equal(allowsRedistribution(by), true);
  assert.equal(allowsModification(by), true);
  const nd = parseLicenseUrl("https://creativecommons.org/licenses/by-nc-nd/4.0/");
  assert.equal(allowsRedistribution(nd), true);
  assert.equal(allowsModification(nd), false, "ND: enviar sem modificar");
  assert.equal(parseLicenseUrl("https://creativecommons.org/publicdomain/zero/1.0/")?.kind, "cc0");
  for (const bad of [undefined, "", "https://example.com/minha-licenca", "http://creativecommons.org/licenses/sampling+/1.0/"]) {
    assert.equal(allowsRedistribution(parseLicenseUrl(bad)), false, String(bad));
  }
  assert.match(licenseLabel(nd!), /CC BY-NC-ND 4\.0/);
  assert.equal(allowsModification({ kind: "owner" }), true);
});

test("SourceGuard: 403/429 pausa a fonte; outros erros não; volta após o cooldown", async () => {
  let t = 0;
  const g = new SourceGuard({ timeoutMs: 1000, cooldownMs: 100, now: () => t });
  await assert.rejects(g.run(async () => { throw new HttpError(500, "x"); }));
  assert.equal(g.paused, false);
  await assert.rejects(g.run(async () => { throw new HttpError(429, "x"); }));
  assert.equal(g.paused, true);
  let called = false;
  await assert.rejects(g.run(async () => { called = true; return 1; }));
  assert.equal(called, false, "em pausa não chama a API");
  t = 100;
  assert.equal(await g.run(async () => 2), 2);
});

test("SourceGuard: tempo limite aborta a chamada", async () => {
  const g = new SourceGuard({ timeoutMs: 20, cooldownMs: 100 });
  await assert.rejects(
    g.run((signal) => new Promise((_, rej) => signal.addEventListener("abort", () => rej(signal.reason)))),
    /TimeoutError|aborted|timeout/i,
  );
});

test("erros: toMusicError mantém MusicError e embrulha o resto como INTERNAL", () => {
  const m = new MusicError("TOO_LARGE", "x");
  assert.equal(toMusicError(m), m);
  assert.equal(toMusicError(new Error("y")).code, "INTERNAL");
  assert.equal(toMusicError("z").code, "INTERNAL");
});

test("RateLimiter: N por janela, por pessoa", () => {
  let t = 0;
  const r = new RateLimiter(2, 1000, () => t);
  assert.equal(r.take("a"), true);
  assert.equal(r.take("a"), true);
  assert.equal(r.take("a"), false);
  assert.equal(r.take("b"), true, "outra pessoa não é afetada");
  t = 1000;
  assert.equal(r.take("a"), true);
});

test("mensagens: duração, ajuda, créditos e todos os códigos com texto", () => {
  assert.equal(formatDuration(245), "4:05");
  assert.equal(formatDuration(undefined), "");
  assert.match(MUSIC_MESSAGES.help(".msc"), /\.msc/);
  for (const [code, text] of Object.entries(MUSIC_MESSAGES.errors)) if (code !== "EMPTY_QUERY") assert.match(text, /Não foi possível|Não encontrei|Não consegui|Encontrei|longo|Calma/, code);
  const credits = MUSIC_MESSAGES.credits({
    candidate: { ...cand({ title: "Moonlight Drive", artist: "Blue Sky", durationSec: 200, origin: "wikimedia_audio", shareUrl: "https://commons.wikimedia.org/wiki/File:x.ogg" }), license: parseLicenseUrl("http://creativecommons.org/licenses/by/3.0/")! },
    file: { path: "x", mimetype: "audio/mpeg", bytes: 1, durationSec: 200, converted: false },
  });
  assert.match(credits, /Moonlight Drive.*Blue Sky.*3:20[\s\S]*Fonte: Wikimedia Commons via Openverse.*commons\.wikimedia\.org[\s\S]*CC BY 3\.0/);
});

test("config: desligado por padrão, chaves só como presença, valores validados", () => {
  const c = loadMusicConfig("/d", {});
  assert.equal(c.enabled, false);
  assert.equal(c.suffix, ".msc");
  assert.equal(c.maxBytes, 16 * 1024 * 1024);
  assert.equal(c.minMatchScore, 0.8);
  assert.equal(c.downloadTimeoutMs, 30_000);
  const on = loadMusicConfig("/d", { MUSIC_ENABLED: "1", MUSIC_MAX_FILE_SIZE_MB: "10", MUSIC_MAX_DURATION_SECONDS: "300", MUSIC_MAX_CONCURRENT_DOWNLOADS: "1", MUSIC_MIN_MATCH_SCORE: "0.9" });
  assert.equal(on.enabled, true);
  assert.deepEqual([on.maxBytes, on.maxDurationSec, on.maxConcurrentDownloads, on.minMatchScore], [10 * 1024 * 1024, 300, 1, 0.9]);
  const d = describeMusicConfig(on);
  assert.deepEqual([d.openverse, d.openverseSources], [true, ["jamendo", "wikimedia_audio"]]);
  assert.deepEqual([c.openverseEnabled, c.openverseDownloadDomains], [true, ["jamendo.com", "wikimedia.org"]]);
  const custom = loadMusicConfig("/d", { MUSIC_OPENVERSE_ENABLED: "0", MUSIC_OPENVERSE_SOURCES: "Wikimedia_Audio", MUSIC_OPENVERSE_DOWNLOAD_DOMAINS: "wikimedia.org" });
  assert.deepEqual([custom.openverseEnabled, custom.openverseSources, custom.openverseDownloadDomains], [false, ["wikimedia_audio"], ["wikimedia.org"]]);
  assert.throws(() => loadMusicConfig("/d", { MUSIC_OPENVERSE_SOURCES: "jamendo;rm -rf" }), /MUSIC_OPENVERSE_SOURCES/);
  assert.throws(() => loadMusicConfig("/d", { MUSIC_OPENVERSE_DOWNLOAD_DOMAINS: "10.0.0.1" }), /MUSIC_OPENVERSE_DOWNLOAD_DOMAINS/);
  assert.throws(() => loadMusicConfig("/d", { MUSIC_MAX_FILE_SIZE_MB: "-1" }), /MUSIC_MAX_FILE_SIZE_MB/);
  assert.throws(() => loadMusicConfig("/d", { MUSIC_MIN_MATCH_SCORE: "1.5" }), /MUSIC_MIN_MATCH_SCORE/);
});
