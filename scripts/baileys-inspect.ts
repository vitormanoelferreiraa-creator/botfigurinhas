/**
 * Inspetor de figurinhas recebidas (somente diagnóstico; o bot não é alterado).
 *
 *   npm run baileys:inspect
 *
 * Valida o formato de figurinha sonora afirmado pelo projeto de referência
 * (whatsapp-sound-sticker-bot): um StickerMessage com um AudioMessage completo
 * no campo protobuf 26, que o schema do Baileys não conhece e descarta.
 *
 * Como funciona:
 *  - um gancho em proto.Message.decode lê os bytes brutos ANTES do Baileys
 *    descartar campos desconhecidos (só em memória, nada é logado aqui);
 *  - quando a figurinha chega pelo messages.upsert, o grupo é conferido
 *    PRIMEIRO; fora dos grupos autorizados nada é baixado nem registrado;
 *  - nos grupos autorizados, baixa a figurinha e o áudio embutido, confere hash
 *    e codec, e grava um relatório em data/inspect/<data>-<id>/.
 *
 * Não envia nada, não marca como lida, não responde. URLs, chaves e hashes
 * ficam ocultos no relatório. Use a MESMA sessão do bot: pare o
 * `npm run start:baileys` antes (a sessão aceita uma conexão por vez).
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join } from "node:path";
import {
  downloadContentFromMessage,
  downloadMediaMessage,
  getContentType,
  isJidGroup,
  normalizeMessageContent,
  proto,
  type WAMessage,
} from "baileys";
import { loadBaileysConfig, loadConfig, loadDotEnv } from "../src/config.ts";
import { startBaileys } from "../src/baileys/connection.ts";
import { createBaileysLogger } from "../src/baileys/logger.ts";
import {
  analyzeRawSticker,
  describeRawFields,
  FIELD,
  findBytes,
  findRawStickers,
  looksLikeAudioMessage,
  parseRawFields,
  type StickerAudioAnalysis,
} from "../src/baileys/rawProto.ts";
import { toNumber } from "../src/baileys/inbound.ts";
import { probe } from "../src/media/ffmpeg.ts";
import { parseOggOpus, parseWebp } from "../src/media/StickerValidator.ts";
import { createLogger, errorFields } from "../src/util/logger.ts";

loadDotEnv();
const cfg = loadConfig();
const bcfg = loadBaileysConfig(cfg.dataDir, { requireGroups: true });
const log = createLogger({ svc: "baileys-inspect" });
const outRoot = join(cfg.dataDir, "inspect");

// ---------- gancho no decode (bytes brutos, só em memória) ----------
const captured = new Map<string, { raw: Buffer; analysis: StickerAudioAnalysis }>();
const originalDecode = proto.Message.decode.bind(proto.Message);
(proto.Message as { decode: unknown }).decode = function (reader: unknown, length?: number) {
  try {
    if (reader instanceof Uint8Array) {
      for (const raw of findRawStickers(reader)) {
        const analysis = analyzeRawSticker(raw);
        if (!analysis.stickerSha256) continue;
        captured.set(analysis.stickerSha256, { raw: Buffer.from(raw), analysis });
        if (captured.size > 100) captured.delete(captured.keys().next().value!);
      }
    }
  } catch {
    /* o inspetor nunca interfere na decodificação */
  }
  const result = originalDecode(reader as Uint8Array, length);
  // Guarda os bytes brutos de QUALQUER mensagem, ligados ao objeto decodificado
  // (WeakMap: nada fica retido). Mensagens enviadas pelo celular do bot chegam
  // como deviceSentMessage (#31), e o Baileys entrega só a interna (#31.#2).
  try {
    if (reader instanceof Uint8Array) {
      const raw = Buffer.from(reader);
      rawOf.set(result, raw);
      const inner = result.deviceSentMessage?.message;
      const dsm = findBytes(parseRawFields(raw), FIELD.DEVICE_SENT_MESSAGE);
      const innerRaw = dsm && findBytes(parseRawFields(dsm), FIELD.DEVICE_SENT_INNER);
      if (inner && innerRaw) rawOf.set(inner, innerRaw);
    }
  } catch {
    /* idem */
  }
  return result;
};
const rawOf = new WeakMap<object, Buffer>();

// ---------- nomes dos campos de Message no schema do Baileys ----------
/** número do campo → nome, lido de WAProto.proto (só os campos de primeiro nível de `message Message`). */
function loadMessageFieldNames(): Map<number, string> {
  const names = new Map<number, string>();
  try {
    const text = readFileSync(createRequire(import.meta.url).resolve("baileys/WAProto/WAProto.proto"), "utf8");
    const start = text.indexOf("\nmessage Message {\n");
    const end = text.indexOf("\n}\n", start);
    for (const m of text.slice(start, end).matchAll(/^ {4}(?:optional|repeated) \S+ (\w+) = (\d+);/gm)) names.set(Number(m[2]), m[1]!);
  } catch {
    /* sem nomes: o relatório mostra só os números */
  }
  return names;
}
const MESSAGE_FIELDS = loadMessageFieldNames();

/** Relatório de QUALQUER mensagem do grupo: campos de primeiro nível, desconhecidos em destaque. */
async function inspectAny(msg: WAMessage, upsertType: string): Promise<void> {
  const id = msg.key.id ?? "sem-id";
  const raw = msg.message ? rawOf.get(msg.message) : undefined;
  const dir = join(outRoot, `${new Date().toISOString().replace(/[:.]/g, "-")}-${id}-msg`);
  await mkdir(dir, { recursive: true });
  const lines = [
    `Mensagem recebida (id ${id})`,
    `tipo segundo o Baileys: ${getContentType(normalizeMessageContent(msg.message)) ?? "NENHUM (conteúdo desconhecido ou vazio)"}`,
    `enviada pelo número do bot: ${msg.key.fromMe ? "sim" : "não"} · upsert: ${upsertType}`,
  ];
  if (!raw) {
    lines.push("", "ERRO: bytes brutos não capturados para esta mensagem.");
  } else {
    const fields = parseRawFields(raw);
    const unknown = fields.filter((f) => !MESSAGE_FIELDS.has(f.field));
    lines.push(
      "",
      `Campos de Message: ${fields.map((f) => `#${f.field} ${MESSAGE_FIELDS.get(f.field) ?? "DESCONHECIDO"}`).join(", ")}`,
      `Campos de Message fora do schema do Baileys: ${unknown.length ? unknown.map((f) => `#${f.field} ${f.type}${f.type === "bytes" ? `(${f.payload.length})` : ""}`).join(", ") : "nenhum"}`,
      "",
      "Estrutura bruta da Message (URLs, chaves e hashes ocultos):",
      describeRawFields(raw),
    );
  }
  await writeFile(join(dir, "report.txt"), lines.join("\n") + "\n");
  const cut = lines.indexOf("Estrutura bruta da Message (URLs, chaves e hashes ocultos):");
  console.log(`\n${(cut === -1 ? lines : lines.slice(0, cut)).join("\n")}\nRelatório: ${dir}\n`);
}
const startedAt = Math.floor(Date.now() / 1000);

async function collect(stream: AsyncIterable<Uint8Array>): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const c of stream) chunks.push(Buffer.from(c));
  return Buffer.concat(chunks);
}
const sha256 = (b: Buffer) => createHash("sha256").update(b).digest();

async function inspect(msg: WAMessage, reupload: (m: WAMessage) => Promise<WAMessage>): Promise<void> {
  const sticker = normalizeMessageContent(msg.message)?.stickerMessage;
  if (!sticker?.fileSha256) return;
  const key = Buffer.from(sticker.fileSha256).toString("base64");
  const cap = captured.get(key);
  const id = msg.key.id ?? "sem-id";
  const dir = join(outRoot, `${new Date().toISOString().replace(/[:.]/g, "-")}-${id}`);
  await mkdir(dir, { recursive: true });
  const lines: string[] = [`Figurinha recebida (id ${id})`, ""];
  const checks: Array<[string, boolean | undefined, string?]> = [];

  if (!cap) {
    lines.push("ERRO: bytes brutos não capturados (o gancho de decode não viu esta mensagem).");
    await writeFile(join(dir, "report.txt"), lines.join("\n"));
    log.error("bytes brutos não capturados para esta figurinha", { dir });
    return;
  }
  captured.delete(key);
  const a = cap.analysis;

  // Figurinha (animação)
  try {
    const webp = await downloadMediaMessage(msg, "buffer", {}, { logger: createBaileysLogger(log), reuploadRequest: reupload });
    await writeFile(join(dir, "sticker.webp"), webp);
    const info = parseWebp(webp);
    checks.push(["figurinha baixada e com hash correto", sha256(webp).equals(Buffer.from(sticker.fileSha256))]);
    // Informativo: figurinha estática não é falha (o formato sonoro pode valer para as duas).
    lines.push(`INFO  animação: ${info.animated ? "animada" : "estática"} — ${info.width}x${info.height}, ${info.frameCount} quadros, ${info.durationMs} ms; isAnimated=${sticker.isAnimated ?? "ausente"}`);
  } catch (e) {
    checks.push(["figurinha baixada", false, (e as Error).message]);
  }

  // Campo 26
  checks.push(["StickerMessage contém o campo 26 (length-delimited)", a.hasField26]);
  if (a.hasField26) {
    checks.push(["campo 26 tem forma de AudioMessage (mimetype audio/*, mediaKey, directPath)", looksLikeAudioMessage(a),
      a.audio ? `mimetype=${a.audio.mimetype} seconds=${a.audio.seconds} ptt=${a.audio.ptt} bytes=${a.audio.fileLength}` : "não é protobuf"]);
    // Decodifica com o schema OFICIAL de AudioMessage e baixa o áudio de verdade.
    try {
      const audioMsg = proto.Message.AudioMessage.decode(a.audioBytes!);
      const ogg = await collect(await downloadContentFromMessage(audioMsg, "audio"));
      await writeFile(join(dir, "audio.ogg"), ogg);
      const hashOk = audioMsg.fileSha256 ? sha256(ogg).equals(Buffer.from(audioMsg.fileSha256)) : undefined;
      checks.push(["áudio do campo 26 baixado e com hash correto", hashOk]);
      let detail = "";
      try {
        const o = parseOggOpus(ogg);
        detail = `OGG/Opus ${o.channels} canal(is), ${o.durationMs} ms`;
      } catch {
        const p = await probe(join(dir, "audio.ogg"));
        detail = `${p.audio?.codec ?? "?"} ${p.durationSec.toFixed(2)} s`;
      }
      checks.push(["áudio decodificável", true, detail]);
    } catch (e) {
      checks.push(["áudio do campo 26 baixado", false, (e as Error).message]);
    }
  }

  const unknown = a.unknownStickerFields.map((f) => `#${f.field} ${f.type}${f.length !== undefined ? `(${f.length})` : ""}`);
  lines.push(...checks.map(([name, ok, d]) => `${ok === true ? "OK  " : ok === false ? "FALHA" : "?   "} ${name}${d ? ` — ${d}` : ""}`));
  lines.push("", `Campos do StickerMessage fora do schema do Baileys: ${unknown.length ? unknown.join(", ") : "nenhum"}`);
  if (a.audio) lines.push(`Campos do AudioMessage (campo 26) fora do schema: ${a.audio.unknownFields.length ? a.audio.unknownFields.map((n) => `#${n}`).join(", ") : "nenhum"}`);
  const verdict = a.hasField26 && looksLikeAudioMessage(a) && checks.every(([, ok]) => ok !== false);
  lines.push("", `VEREDITO: ${verdict ? "formato confirmado — figurinha sonora com AudioMessage no campo 26" : a.hasField26 ? "campo 26 presente, mas a validação falhou" : "figurinha comum (sem campo 26)"}`);
  lines.push("", "Estrutura bruta do StickerMessage (URLs, chaves e hashes ocultos):", describeRawFields(cap.raw));

  await writeFile(join(dir, "report.txt"), lines.join("\n") + "\n");
  await writeFile(join(dir, "analysis.json"), JSON.stringify({ ...a, audioBytes: undefined, stickerSha256: undefined, checks, verdict }, null, 2));
  console.log(`\n${lines.slice(0, lines.indexOf("Estrutura bruta do StickerMessage (URLs, chaves e hashes ocultos):")).join("\n")}\nRelatório: ${dir}\n`);
}

log.info("inspetor iniciado: envie uma figurinha no grupo autorizado", { groups: [...bcfg.groupJids], out: outRoot });
const conn = await startBaileys({
  authDir: bcfg.authDir,
  logger: log,
  onSocket(sock) {
    sock.ev.on("messages.upsert", async ({ type, messages }) => {
      for (const m of messages) {
        const chat = m.key?.remoteJid;
        // Barreira de grupo ANTES de olhar o conteúdo.
        if (!chat || !isJidGroup(chat) || !bcfg.groupJids.has(chat)) continue;
        // "append" também pode trazer mensagens novas (ex.: do celular do bot);
        // histórico anterior ao início do inspetor é ignorado.
        if (type !== "notify" && (toNumber(m.messageTimestamp) ?? 0) < startedAt) continue;
        try {
          await inspectAny(m, type);
        } catch (e) {
          log.error("falha ao inspecionar mensagem", errorFields(e));
        }
        try {
          await inspect(m, (x) => sock.updateMediaMessage(x));
        } catch (e) {
          log.error("falha ao inspecionar figurinha", errorFields(e));
        }
      }
    });
  },
  onOpen() {
    log.info("conectado; aguardando figurinhas (Ctrl+C para sair)");
  },
  onFatal() {
    process.exit(1);
  },
});
for (const sig of ["SIGINT", "SIGTERM"] as const) {
  process.on(sig, () => {
    void conn.stop().finally(() => process.exit(0));
  });
}
