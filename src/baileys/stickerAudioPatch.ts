/**
 * Figurinha sonora no formato que o próprio app do WhatsApp envia
 * (capturado em 29/11/2026 com `npm run baileys:inspect`):
 *
 *   Message
 *    ├─ #35  messageContextInfo
 *    └─ #134 envelope → #1 Message → #26 StickerMessage → #26 AudioMessage
 *
 * Nenhum dos dois campos (#134 em Message, #26 em StickerMessage) existe no
 * schema do Baileys 7.0.0-rc14. Sem o envelope #134, só o aparelho de quem
 * enviou toca o som; quem recebe vê uma figurinha comum.
 *
 * Dois patches de encode:
 *  - `StickerMessage.encode`: se a figurinha tem áudio registrado pelo seu
 *    fileSha256, acrescenta o AudioMessage no campo 26 (tag 210);
 *  - `Message.encode`: a Message marcada com `markSoundStickerMessage` sai com
 *    o stickerMessage dentro do envelope #134 (tag 1074) em vez do campo 26.
 * O Baileys continua vendo um `stickerMessage` comum (tipo de mídia, grupo,
 * reenvio); só os bytes gravados mudam. Mensagens não marcadas e figurinhas
 * sem áudio são codificadas exatamente como antes.
 */
import { proto } from "baileys";
import { FIELD } from "./rawProto.ts";

export const STICKER_AUDIO_TAG = (FIELD.STICKER_AUDIO << 3) | 2; // 210
export const SOUND_STICKER_ENVELOPE_TAG = (FIELD.SOUND_STICKER_ENVELOPE << 3) | 2; // 1074

const PATCHED = Symbol.for("sticker-ai.sticker-audio-patch");
const PATCHED_MESSAGE = Symbol.for("sticker-ai.sound-sticker-envelope-patch");
/** Mantém o áudio por 1 h: o Baileys pode recodificar a mensagem (ex.: reenvio). */
const TTL_MS = 60 * 60 * 1000;
const MAX_ENTRIES = 200;
const pending = new Map<string, { bytes: Uint8Array; at: number }>();
/** Messages que devem sair com o envelope #134 (WeakSet: nada fica retido). */
const envelope = new WeakSet<object>();

const keyOf = (sha: Uint8Array) => Buffer.from(sha).toString("base64");

function lookup(sha: Uint8Array): Uint8Array | undefined {
  const key = keyOf(sha);
  const it = pending.get(key);
  if (!it) return undefined;
  if (Date.now() - it.at > TTL_MS) {
    pending.delete(key);
    return undefined;
  }
  return it.bytes;
}

interface WriterLike {
  uint32(v: number): { bytes(b: Uint8Array): unknown };
  finish(): Uint8Array;
}
type EncodeFn<T> = ((message: T, writer?: unknown) => WriterLike) & { [PATCHED]?: true; [PATCHED_MESSAGE]?: true };

/** Instala os patches uma única vez (idempotente). */
export function installStickerAudioPatch(): void {
  const Sticker = proto.Message.StickerMessage as unknown as { encode: EncodeFn<proto.Message.IStickerMessage> };
  if (!Sticker.encode[PATCHED]) {
    const original = Sticker.encode;
    const patched: EncodeFn<proto.Message.IStickerMessage> = function (this: unknown, message, writer) {
      const result = original.call(this, message, writer);
      const audio = message?.fileSha256 ? lookup(message.fileSha256) : undefined;
      if (audio) result.uint32(STICKER_AUDIO_TAG).bytes(audio);
      return result;
    };
    patched[PATCHED] = true;
    Sticker.encode = patched;
  }

  const Msg = proto.Message as unknown as { encode: EncodeFn<proto.IMessage> };
  if (!Msg.encode[PATCHED_MESSAGE]) {
    const original = Msg.encode;
    const patched: EncodeFn<proto.IMessage> = function (this: unknown, message, writer) {
      if (!message || !envelope.has(message) || !message.stickerMessage) return original.call(this, message, writer);
      const { stickerMessage, ...rest } = message;
      const result = original.call(this, rest, writer);
      // Envelope = { #1: Message { #26: stickerMessage } } (mesma forma do FutureProofMessage).
      const inner = proto.Message.FutureProofMessage.encode({ message: { stickerMessage } }).finish();
      result.uint32(SOUND_STICKER_ENVELOPE_TAG).bytes(inner);
      return result;
    };
    patched[PATCHED_MESSAGE] = true;
    Msg.encode = patched;
  }
}

/** Registra os bytes de um AudioMessage para a figurinha com este fileSha256. */
export function attachStickerAudio(stickerSha256: Uint8Array, audioMessageBytes: Uint8Array): void {
  pending.delete(keyOf(stickerSha256));
  pending.set(keyOf(stickerSha256), { bytes: audioMessageBytes, at: Date.now() });
  while (pending.size > MAX_ENTRIES) pending.delete(pending.keys().next().value!);
}

export function detachStickerAudio(stickerSha256: Uint8Array): void {
  pending.delete(keyOf(stickerSha256));
}

/** Marca a Message (a que contém o `stickerMessage`) para sair dentro do envelope #134. */
export function markSoundStickerMessage(message: proto.IMessage): void {
  envelope.add(message);
}
