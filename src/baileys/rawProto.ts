/**
 * Leitor de protobuf sem schema. O Baileys decodifica as mensagens com um
 * schema gerado e DESCARTA os campos que não conhece (como o áudio de uma
 * figurinha sonora). Este módulo lê o formato bruto para que esses campos
 * possam ser inspecionados e validados.
 *
 * Adaptado de whatsapp-sound-sticker-bot (src/protobuf.js, MIT).
 */

export type RawField =
  | { field: number; type: "varint"; value: bigint }
  | { field: number; type: "fixed64" | "fixed32" }
  | { field: number; type: "bytes"; payload: Buffer };

function readVarint(buf: Buffer, pos: number): [bigint, number] {
  let result = 0n;
  let shift = 0n;
  for (let i = 0; i < 10; i++) {
    const byte = buf[pos++];
    if (byte === undefined) throw new Error("fim inesperado do buffer");
    result |= BigInt(byte & 0x7f) << shift;
    if (!(byte & 0x80)) return [result, pos];
    shift += 7n;
  }
  throw new Error("varint longo demais");
}

/** Divide uma mensagem nos campos do primeiro nível. Lança erro se não for protobuf válido. */
export function parseRawFields(input: Uint8Array): RawField[] {
  const buf = Buffer.from(input.buffer, input.byteOffset, input.byteLength);
  const fields: RawField[] = [];
  let pos = 0;
  while (pos < buf.length) {
    let tag: bigint;
    [tag, pos] = readVarint(buf, pos);
    const field = Number(tag >> 3n);
    const wire = Number(tag & 7n);
    if (field === 0) throw new Error("número de campo 0 inválido");
    if (wire === 0) {
      let value: bigint;
      [value, pos] = readVarint(buf, pos);
      fields.push({ field, type: "varint", value });
    } else if (wire === 1 || wire === 5) {
      const size = wire === 1 ? 8 : 4;
      if (pos + size > buf.length) throw new Error("fim inesperado do buffer");
      fields.push({ field, type: wire === 1 ? "fixed64" : "fixed32" });
      pos += size;
    } else if (wire === 2) {
      let len: bigint;
      [len, pos] = readVarint(buf, pos);
      const size = Number(len);
      if (pos + size > buf.length) throw new Error("fim inesperado do buffer");
      fields.push({ field, type: "bytes", payload: buf.subarray(pos, pos + size) });
      pos += size;
    } else {
      throw new Error(`wire type ${wire} não suportado`);
    }
  }
  return fields;
}

export function findBytes(fields: RawField[], n: number): Buffer | undefined {
  const f = fields.find((x) => x.field === n && x.type === "bytes");
  return f && f.type === "bytes" ? f.payload : undefined;
}

export function findVarint(fields: RawField[], n: number): number | undefined {
  const f = fields.find((x) => x.field === n && x.type === "varint");
  return f && f.type === "varint" ? Number(f.value) : undefined;
}

function tryParse(buf: Buffer): RawField[] | undefined {
  if (buf.length < 2) return undefined;
  try {
    return parseRawFields(buf);
  } catch {
    return undefined;
  }
}

/**
 * Árvore legível da mensagem, segura para compartilhar: textos curtos
 * aparecem, mas URLs, caminhos de mídia e blobs binários (chaves, hashes)
 * ficam sempre ocultos.
 */
export function describeRawFields(buf: Uint8Array, indent = "", depth = 0): string {
  const lines: string[] = [];
  for (const f of parseRawFields(buf)) {
    if (f.type === "varint") {
      lines.push(`${indent}#${f.field} varint = ${f.value}`);
      continue;
    }
    if (f.type !== "bytes") {
      lines.push(`${indent}#${f.field} ${f.type}`);
      continue;
    }
    const text = f.payload.toString("utf8");
    if (/^[\x20-\x7e]+$/.test(text) && f.payload.length < 400) {
      // Qualquer URL ou caminho (ex.: directPath "/v/t62/…" ou "/o1/v/t24/…") fica oculto.
      const hidden = /^https?:|^\//i.test(text);
      lines.push(`${indent}#${f.field} text(${f.payload.length}) = ${hidden ? "<url oculta>" : JSON.stringify(text)}`);
      continue;
    }
    // 32 bytes = chave de mídia ou hash SHA-256: nunca tentar interpretar (poderia
    // "parecer" protobuf e vazar os bytes como números).
    const nested = depth < 8 && f.payload.length !== 32 ? tryParse(f.payload) : undefined;
    if (nested) {
      lines.push(`${indent}#${f.field} message(${f.payload.length}) {`, describeRawFields(f.payload, `${indent}  `, depth + 1), `${indent}}`);
    } else {
      lines.push(`${indent}#${f.field} bytes(${f.payload.length}) <oculto>`);
    }
  }
  return lines.join("\n");
}

// ---------------- figurinhas ----------------

/** Números de campo conferidos em node_modules/baileys/WAProto/WAProto.proto (7.0.0-rc14). */
export const FIELD = {
  MESSAGE_STICKER: 26,
  DEVICE_SENT_MESSAGE: 31,
  DEVICE_SENT_INNER: 2,
  FUTURE_PROOF_INNER: 1,
  STICKER_SHA256: 2,
  /** AudioMessage dentro do StickerMessage (figurinha sonora). Visto em mensagens reais do app (29/11/2026). */
  STICKER_AUDIO: 26,
  /**
   * Envelope da figurinha sonora em Message: #134 → #1 Message → #26 StickerMessage.
   * Fora do schema do Baileys; visto em todas as figurinhas sonoras enviadas pelo app (29/11/2026).
   */
  SOUND_STICKER_ENVELOPE: 134,
  AUDIO_MIMETYPE: 2,
  AUDIO_FILE_LENGTH: 4,
  AUDIO_SECONDS: 5,
  AUDIO_PTT: 6,
  AUDIO_MEDIA_KEY: 7,
  AUDIO_DIRECT_PATH: 9,
} as const;

/** Campos de Message do tipo FutureProofMessage (envelopes: temporária, visualização única, lottie…). */
const FUTURE_PROOF_WRAPPERS = new Set([37, 40, 53, 55, 58, 59, 62, 67, 74, 85, 87, 90, 91, 92, 93, 95, 96, FIELD.SOUND_STICKER_ENVELOPE]);

/**
 * A Message (ou a de dentro de um envelope conhecido, ex.: temporária) tem o
 * envelope #134 de figurinha sonora, sem um stickerMessage (#26) solto ao lado?
 */
export function hasSoundStickerEnvelope(message: Uint8Array, depth = 0): boolean {
  if (depth > 4) return false;
  const fields = tryParse(Buffer.from(message.buffer, message.byteOffset, message.byteLength));
  if (!fields) return false;
  const env = findBytes(fields, FIELD.SOUND_STICKER_ENVELOPE);
  if (env) return !findBytes(fields, FIELD.MESSAGE_STICKER) && !!findBytes(tryParse(env) ?? [], FIELD.FUTURE_PROOF_INNER);
  for (const f of fields) {
    if (f.type !== "bytes" || !FUTURE_PROOF_WRAPPERS.has(f.field)) continue;
    const inner = findBytes(tryParse(f.payload) ?? [], FIELD.FUTURE_PROOF_INNER);
    if (inner && hasSoundStickerEnvelope(inner, depth + 1)) return true;
  }
  return false;
}

/** Campos conhecidos de StickerMessage e AudioMessage no schema do Baileys 7.0.0-rc14. */
export const KNOWN_STICKER_FIELDS = new Set([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 16, 17, 18, 19, 20, 21, 22, 23]);
export const KNOWN_AUDIO_FIELDS = new Set([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 17, 18, 19, 20, 21, 22, 23]);

/** Procura StickerMessages brutos numa Message, atravessando os envelopes conhecidos. */
export function findRawStickers(message: Uint8Array, depth = 0): Buffer[] {
  if (depth > 4) return [];
  const fields = tryParse(Buffer.from(message.buffer, message.byteOffset, message.byteLength));
  if (!fields) return [];
  const out: Buffer[] = [];
  for (const f of fields) {
    if (f.type !== "bytes") continue;
    if (f.field === FIELD.MESSAGE_STICKER) out.push(f.payload);
    const innerField = f.field === FIELD.DEVICE_SENT_MESSAGE ? FIELD.DEVICE_SENT_INNER : FUTURE_PROOF_WRAPPERS.has(f.field) ? FIELD.FUTURE_PROOF_INNER : undefined;
    if (innerField === undefined) continue;
    const inner = tryParse(f.payload);
    const innerMsg = inner && findBytes(inner, innerField);
    if (innerMsg) out.push(...findRawStickers(innerMsg, depth + 1));
  }
  return out;
}

export interface StickerAudioAnalysis {
  /** fileSha256 da figurinha (base64), para casar com a mensagem decodificada pelo Baileys. */
  stickerSha256: string | undefined;
  /** Campos do StickerMessage que o schema do Baileys não conhece (número e tipo). */
  unknownStickerFields: Array<{ field: number; type: RawField["type"]; length?: number }>;
  /** O campo 26 existe e é length-delimited? */
  hasField26: boolean;
  /** Bytes do campo 26 (AudioMessage, se a afirmação estiver certa). */
  audioBytes?: Buffer;
  /** Validações estruturais do campo 26 como AudioMessage. */
  audio?: {
    parses: boolean;
    mimetype?: string;
    seconds?: number;
    fileLength?: number;
    ptt?: boolean;
    hasMediaKey: boolean;
    hasDirectPath: boolean;
    unknownFields: number[];
  };
}

export function analyzeRawSticker(raw: Uint8Array): StickerAudioAnalysis {
  const fields = parseRawFields(raw);
  const sha = findBytes(fields, FIELD.STICKER_SHA256);
  const unknownStickerFields = fields
    .filter((f) => !KNOWN_STICKER_FIELDS.has(f.field))
    .map((f) => ({ field: f.field, type: f.type, ...(f.type === "bytes" ? { length: f.payload.length } : {}) }));
  const audioBytes = findBytes(fields, FIELD.STICKER_AUDIO);
  const result: StickerAudioAnalysis = {
    stickerSha256: sha ? sha.toString("base64") : undefined,
    unknownStickerFields,
    hasField26: audioBytes !== undefined,
  };
  if (!audioBytes) return result;
  result.audioBytes = audioBytes;
  const af = tryParse(audioBytes);
  if (!af) {
    result.audio = { parses: false, hasMediaKey: false, hasDirectPath: false, unknownFields: [] };
    return result;
  }
  const ptt = findVarint(af, FIELD.AUDIO_PTT);
  result.audio = {
    parses: true,
    mimetype: findBytes(af, FIELD.AUDIO_MIMETYPE)?.toString("utf8"),
    seconds: findVarint(af, FIELD.AUDIO_SECONDS),
    fileLength: findVarint(af, FIELD.AUDIO_FILE_LENGTH),
    ...(ptt !== undefined ? { ptt: ptt === 1 } : {}),
    hasMediaKey: (findBytes(af, FIELD.AUDIO_MEDIA_KEY)?.length ?? 0) > 0,
    hasDirectPath: (findBytes(af, FIELD.AUDIO_DIRECT_PATH)?.length ?? 0) > 0,
    unknownFields: [...new Set(af.filter((f) => !KNOWN_AUDIO_FIELDS.has(f.field)).map((f) => f.field))],
  };
  return result;
}

/** O campo 26 tem a forma de um AudioMessage baixável? */
export function looksLikeAudioMessage(a: StickerAudioAnalysis): boolean {
  const au = a.audio;
  return !!au && au.parses && !!au.mimetype?.startsWith("audio/") && au.hasMediaKey && au.hasDirectPath;
}

/**
 * Copia da mensagem bruta sem os campos de primeiro nível em `drop`. Os demais
 * campos saem byte a byte iguais (inclusive os que o schema do Baileys não
 * conhece, como o áudio #26 da figurinha sonora).
 */
export function stripRawFields(input: Uint8Array, drop: ReadonlySet<number>): Buffer {
  const buf = Buffer.from(input.buffer, input.byteOffset, input.byteLength);
  const keep: Buffer[] = [];
  let pos = 0;
  while (pos < buf.length) {
    const start = pos;
    let tag: bigint;
    [tag, pos] = readVarint(buf, pos);
    const field = Number(tag >> 3n);
    const wire = Number(tag & 7n);
    if (field === 0) throw new Error("número de campo 0 inválido");
    if (wire === 0) [, pos] = readVarint(buf, pos);
    else if (wire === 1 || wire === 5) pos += wire === 1 ? 8 : 4;
    else if (wire === 2) {
      let len: bigint;
      [len, pos] = readVarint(buf, pos);
      pos += Number(len);
    } else throw new Error(`wire type ${wire} não suportado`);
    if (pos > buf.length) throw new Error("fim inesperado do buffer");
    if (!drop.has(field)) keep.push(buf.subarray(start, pos));
  }
  return Buffer.concat(keep);
}
