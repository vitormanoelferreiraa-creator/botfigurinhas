/**
 * Captura das figurinhas enviadas nos grupos autorizados, para o acervo de
 * figurinhas automáticas (src/autopost). Guarda só a REFERÊNCIA (dados da
 * mensagem, ~1 KB), nunca a imagem ou o áudio.
 *
 * Figurinha sonora: o Baileys 7.0.1 não conhece o envelope #134 nem o áudio
 * #26 e os DESCARTA na decodificação (a mensagem chega vazia). Por isso um
 * gancho em `proto.Message.decode` guarda os StickerMessages brutos de cada
 * mensagem, ligados ao objeto decodificado por um WeakMap (nada fica retido
 * na memória). É o mesmo gancho do `npm run baileys:inspect`.
 */
import { createHash } from "node:crypto";
import { isJidGroup, normalizeMessageContent, proto, type WAMessage } from "baileys";
import type { StickerRef, StickerSink } from "../autopost/types.ts";
import { silentLogger, type Logger } from "../util/logger.ts";
import { DEFAULT_APPEND_MAX_AGE_SEC, messageAgeSec } from "./inbound.ts";
import { analyzeRawSticker, findRawStickers, findVarint, looksLikeAudioMessage, parseRawFields, stripRawFields } from "./rawProto.ts";

const HOOKED = Symbol.for("sticker-ai.sticker-capture-hook");
const rawStickersOf = new WeakMap<object, Buffer[]>();

/** Campos do StickerMessage que não vão para o acervo: quadro inicial, miniatura, contexto (citação/menções), data de envio. */
const DROP_FIELDS = new Set([11, 12, 16, 17, 18]);
const FIELD_IS_ANIMATED = 13;
const FIELD_IS_LOTTIE = 21;
const FIELD_STICKER_AUDIO = 26;
/** Uma referência maior que isto não é uma figurinha comum (proteção do acervo). */
const MAX_RAW_BYTES = 8 * 1024;

type DecodeFn = ((reader: unknown, length?: number) => proto.Message) & { [HOOKED]?: true };

/** Instala o gancho uma única vez (idempotente). Nunca altera o resultado da decodificação. */
export function installStickerCaptureHook(): void {
  const Msg = proto.Message as unknown as { decode: DecodeFn };
  if (Msg.decode[HOOKED]) return;
  const original = Msg.decode;
  const hooked: DecodeFn = function (reader, length) {
    const result = original.call(proto.Message, reader, length);
    try {
      // Só a decodificação de primeiro nível recebe bytes (as internas recebem um Reader).
      if (reader instanceof Uint8Array) {
        const stickers = findRawStickers(reader);
        if (stickers.length) {
          const copies = stickers.map((s) => Buffer.from(s)); // cópia: não prende o buffer original
          rawStickersOf.set(result, copies);
          // Mensagem do celular do próprio número: o Baileys entrega só a de dentro.
          const inner = result?.deviceSentMessage?.message;
          if (inner) rawStickersOf.set(inner, copies);
        }
      }
    } catch {
      /* o gancho nunca interfere na decodificação */
    }
    return result;
  };
  hooked[HOOKED] = true;
  Msg.decode = hooked;
}

/** Converte um StickerMessage bruto em referência para o acervo; undefined se não servir. */
export function toStickerRef(raw: Uint8Array): StickerRef | undefined {
  const a = analyzeRawSticker(raw);
  if (!a.stickerSha256) return undefined;
  const fields = parseRawFields(raw);
  if (findVarint(fields, FIELD_IS_LOTTIE) === 1) return undefined; // lottie não é reenviável como figurinha comum
  const sound = looksLikeAudioMessage(a);
  const drop = new Set(DROP_FIELDS);
  if (!sound) drop.add(FIELD_STICKER_AUDIO); // campo 26 que não é áudio válido: fora
  const clean = stripRawFields(raw, drop);
  const s = proto.Message.StickerMessage.decode(clean);
  if (!s.mediaKey?.length || !s.directPath || !s.fileEncSha256?.length) return undefined;
  if (clean.length > MAX_RAW_BYTES) return undefined;
  return { id: a.stickerSha256, sound, animated: findVarint(fields, FIELD_IS_ANIMATED) === 1, raw: clean };
}

/** StickerMessages brutos da mensagem: do gancho ou, sem ele, recodificados do objeto. */
export function rawStickersFrom(msg: WAMessage): Buffer[] {
  const message = msg.message;
  if (!message) return [];
  const captured = rawStickersOf.get(message);
  if (captured) return captured;
  const sticker = normalizeMessageContent(message)?.stickerMessage;
  return sticker ? [Buffer.from(proto.Message.StickerMessage.encode(sticker).finish())] : [];
}

export interface StickerCollectorDeps {
  sink: StickerSink;
  /** Mesma lista de conversas autorizadas do bot. */
  allowedChats: { has(chatId: string): boolean };
  /** Mensagens que o próprio bot enviou (os reenvios não voltam para o acervo). */
  isOwnEcho: (messageId: string) => boolean;
  appendMaxAgeSec?: number;
  logger?: Logger;
  now?: () => number;
}

/**
 * Listener de `messages.upsert` que só observa: guarda as figurinhas vistas
 * nas conversas autorizadas. Não responde, não reage e nunca lança erro.
 */
export function createStickerCollector(d: StickerCollectorDeps) {
  const log = d.logger ?? silentLogger;
  const now = d.now ?? Date.now;
  return (upsert: { messages: WAMessage[]; type: string }): void => {
    for (const msg of upsert.messages) {
      try {
        if (upsert.type === "append") {
          const age = messageAgeSec(msg, now());
          if (age === undefined || age > (d.appendMaxAgeSec ?? DEFAULT_APPEND_MAX_AGE_SEC)) continue;
        } else if (upsert.type !== "notify") continue;
        const chat = msg.key?.remoteJid ?? "";
        if (!chat || !d.allowedChats.has(chat)) continue;
        const id = msg.key?.id;
        if (!id || (msg.key.fromMe && d.isOwnEcho(id))) continue;
        for (const raw of rawStickersFrom(msg)) {
          const ref = toStickerRef(raw);
          if (!ref) continue;
          d.sink.add(ref, isJidGroup(chat) ? chat : "self");
          // Sem conteúdo: só o tipo e um hash curto (para seguir duplicatas no log).
          log.info("figurinha guardada no acervo automático", { sound: ref.sound, ref: createHash("sha256").update(ref.id).digest("hex").slice(0, 8) });
        }
      } catch (e) {
        log.warn("acervo automático: figurinha ignorada", { error: (e as Error).message });
      }
    }
  };
}
