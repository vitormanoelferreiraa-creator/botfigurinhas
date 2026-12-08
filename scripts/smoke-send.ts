/**
 * TESTE REAL de envio pela WhatsApp Cloud API (sem mocks).
 *
 *   npm run smoke:send -- caminho/do/video.mp4 [--to 5511999999999]
 *
 * Pré-requisitos (.env): WHATSAPP_ACCESS_TOKEN, WHATSAPP_PHONE_NUMBER_ID e
 * TEST_RECIPIENT (ou --to). O destinatário precisa ter mandado mensagem para o
 * número do bot nas últimas 24 h (janela de atendimento), senão a Meta recusa
 * mensagens livres.
 *
 * O que este teste COMPROVA: que a API aceitou figurinha + nota de voz.
 * A entrega/reprodução deve ser conferida no aparelho (checklist impresso no fim)
 * e pelos webhooks de status registrados no job pelo servidor.
 */
import { resolve, join } from "node:path";
import { tmpdir } from "node:os";
import { mkdtemp } from "node:fs/promises";
import { parseArgs } from "node:util";
import { assertWhatsAppConfig, loadConfig, loadDotEnv } from "../src/config.ts";
import { CloudApiClient } from "../src/whatsapp/CloudApiClient.ts";
import { SoundStickerComposer } from "../src/media/SoundStickerComposer.ts";
import { StickerDeliveryService } from "../src/delivery/StickerDeliveryService.ts";
import { NativeSoundStickerProvider } from "../src/delivery/NativeSoundStickerProvider.ts";
import { SeparateStickerAndAudioProvider } from "../src/delivery/SeparateStickerAndAudioProvider.ts";
import { createLogger } from "../src/util/logger.ts";

loadDotEnv();
const { values, positionals } = parseArgs({ allowPositionals: true, options: { to: { type: "string" } } });
const input = positionals[0];
const to = values.to ?? process.env.TEST_RECIPIENT;
if (!input || !to) {
  console.error("Uso: npm run smoke:send -- <video> [--to <telefone>]  (ou defina TEST_RECIPIENT no .env)");
  process.exit(1);
}

const cfg = loadConfig();
assertWhatsAppConfig(cfg.whatsapp, ["accessToken", "phoneNumberId"]);
const log = createLogger({ svc: "smoke" });
const api = new CloudApiClient(cfg.whatsapp);
const native = new NativeSoundStickerProvider();
const delivery = new StickerDeliveryService([native, new SeparateStickerAndAudioProvider(api, { linkAudioToSticker: cfg.linkAudioToSticker })], log);

const pkg = await new SoundStickerComposer({ logger: log, maxSegmentSeconds: cfg.maxSegmentSeconds, maxBytes: cfg.stickerMaxBytes }).compose(
  "smoke",
  resolve(input),
  await mkdtemp(join(tmpdir(), "sticker-smoke-")),
);
const result = await delivery.deliver(pkg, to);

console.log("\n=== RESULTADO DO ENVIO REAL ===");
console.log(`Provider:  ${result.providerId}`);
console.log(`Modo:      ${result.mode}`);
for (const m of result.messages) console.log(`  ${m.kind.padEnd(8)} wamid=${m.messageId}  media=${m.mediaId}`);
console.log(`\nFigurinha sonora nativa disponível? ${delivery.nativeSoundStickersSupported ? "SIM" : "NÃO"}`);
if (!delivery.nativeSoundStickersSupported) console.log(`  Motivo: ${native.availability().reason}`);
console.log(`
A API ACEITOU as mensagens — isso ainda não prova a entrega. Confira no aparelho ${to}:
  [ ] Chegou uma figurinha ANIMADA (512x512, em loop)
  [ ] ${result.mode === "sticker_plus_voice_note" ? "Logo abaixo, uma nota de voz respondendo à figurinha, com o som original" : "(sem áudio: o trecho não tinha som)"}
  [ ] A nota de voz toca e o som bate com o movimento da figurinha
Status de entrega (sent/delivered/read/failed) chegam no webhook do servidor e ficam no job.json.`);
