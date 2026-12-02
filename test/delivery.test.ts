import { test, before } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { writeFile } from "node:fs/promises";
import { SeparateStickerAndAudioProvider } from "../src/delivery/SeparateStickerAndAudioProvider.ts";
import { NativeSoundStickerProvider } from "../src/delivery/NativeSoundStickerProvider.ts";
import { StickerDeliveryService } from "../src/delivery/StickerDeliveryService.ts";
import { ProviderUnavailableError, type SoundStickerDeliveryProvider } from "../src/delivery/SoundStickerDeliveryProvider.ts";
import type { AudioMetadata, SoundStickerPackage } from "../src/domain/types.ts";
import { FakeApi, tempDir } from "./helpers.ts";

let pkg: SoundStickerPackage;

before(async () => {
  const dir = await tempDir();
  const webp = join(dir, "s.webp");
  const ogg = join(dir, "a.ogg");
  await writeFile(webp, "webp");
  await writeFile(ogg, "ogg");
  const audio: AudioMetadata = {
    path: ogg, mimeType: "audio/ogg", codec: "opus", channels: 1, sampleRate: 48000, bitrateKbps: 48,
    sizeBytes: 3, durationMs: 5000, peakDb: -3, silent: false, sha256: "b",
  };
  pkg = {
    jobId: "job",
    segment: { startSec: 0, durationSec: 5, sourceDurationSec: 5, origin: "auto" },
    animation: { path: webp, mimeType: "image/webp", sizeBytes: 4, width: 512, height: 512, animated: true, frameCount: 75, durationMs: 5000, fps: 15, quality: 75, sha256: "a" },
    audio,
  };
});

test("modo alternativo: figurinha, depois nota de voz respondendo à figurinha", async () => {
  const api = new FakeApi();
  const r = await new SeparateStickerAndAudioProvider(api).deliver(pkg, "5511999999999", { replyTo: "wamid.in" });

  assert.equal(r.mode, "sticker_plus_voice_note");
  assert.deepEqual(api.uploads.map((u) => u.mimeType).sort(), ["audio/ogg", "image/webp"]);
  const sends = api.calls.filter((c) => c.method.startsWith("send"));
  assert.deepEqual(sends.map((c) => c.method), ["sendSticker", "sendAudio"]);
  assert.deepEqual(sends[0]!.args[2], { replyTo: "wamid.in" });
  const audioOpts = sends[1]!.args[2] as { voice: boolean; replyTo: string };
  assert.equal(audioOpts.voice, true);
  assert.equal(audioOpts.replyTo, r.messages[0]!.messageId);
  assert.deepEqual(r.messages.map((m) => m.kind), ["sticker", "audio"]);
});

test("modo alternativo sem vínculo de resposta quando desligado", async () => {
  const api = new FakeApi();
  await new SeparateStickerAndAudioProvider(api, { linkAudioToSticker: false }).deliver(pkg, "55");
  const audio = api.calls.find((c) => c.method === "sendAudio")!;
  assert.equal((audio.args[2] as { replyTo?: string }).replyTo, undefined);
});

test("áudio silencioso ou ausente: só a figurinha", async () => {
  for (const audio of [null, { ...pkg.audio!, silent: true }]) {
    const api = new FakeApi();
    const r = await new SeparateStickerAndAudioProvider(api).deliver({ ...pkg, audio }, "55");
    assert.equal(r.mode, "sticker_only");
    assert.deepEqual(api.methods(), ["uploadMedia", "sendSticker"]);
  }
});

test("provider nativo se declara indisponível e nunca simula sucesso", async () => {
  const native = new NativeSoundStickerProvider();
  assert.equal(native.availability().available, false);
  assert.equal(native.availability().supportsNativeSoundSticker, false);
  await assert.rejects(native.deliver(pkg, "55"), ProviderUnavailableError);
});

test("serviço cai no modo alternativo e não declara suporte nativo", async () => {
  const api = new FakeApi();
  const svc = new StickerDeliveryService([new NativeSoundStickerProvider(), new SeparateStickerAndAudioProvider(api)]);
  assert.equal(svc.pick().id, "cloud-api/sticker+voice-note");
  assert.equal(svc.nativeSoundStickersSupported, false);
  const r = await svc.deliver(pkg, "55");
  assert.equal(r.mode, "sticker_plus_voice_note");
});

test("um provider nativo comprovado no futuro entra sem mudar o motor", async () => {
  const future: SoundStickerDeliveryProvider = {
    id: "future-native",
    availability: () => ({ available: true, supportsNativeSoundSticker: true }),
    deliver: async (p) => ({ providerId: "future-native", mode: "native_sound_sticker", messages: [{ kind: "native_sound_sticker", messageId: "w", mediaId: p.jobId }] }),
  };
  const svc = new StickerDeliveryService([future, new SeparateStickerAndAudioProvider(new FakeApi())]);
  assert.equal(svc.nativeSoundStickersSupported, true);
  assert.equal((await svc.deliver(pkg, "55")).mode, "native_sound_sticker");
});
