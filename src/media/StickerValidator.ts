import { StickerError } from "../domain/types.ts";

/**
 * Limites oficiais do WhatsApp (github.com/WhatsApp/stickers, Android/README.md):
 * WebP 512x512; animado ≤ 500 KB e ≤ 10 s no total, quadros de ≥ 8 ms; estático ≤ 100 KB.
 */
export const STICKER_LIMITS = {
  /** Padrão de STICKER_MAX_KB (guia de pacotes; bots costumam enviar até ~1 MB). */
  animatedMaxBytes: 500 * 1024,
  /**
   * Teto aceito para STICKER_MAX_KB: o wa-sticker-formatter relata que figurinhas
   * ≥ 1,4 MB aparecem com botão de download e não tocam. Não é limite oficial.
   */
  animatedMaxBytesCeiling: 1300 * 1024,
  /** "Animation duration should be less than or equal to 10 seconds total." */
  animatedMaxDurationMs: 10_000,
  /** "Animated stickers must have frames with minimum duration of 8ms." */
  minFrameDurationMs: 8,
  staticMaxBytes: 100 * 1024,
  /** Dimensão exigida pelo WhatsApp para figurinhas. */
  size: 512,
  /** Limite de áudio da Cloud API. */
  audioMaxBytes: 16 * 1024 * 1024,
  /** Nota de voz só mostra o botão de play se ≤ 512 KB (docs de audio messages). */
  voiceNotePlayIconMaxBytes: 512 * 1024,
} as const;

export interface WebpInfo {
  width: number;
  height: number;
  animated: boolean;
  hasAlpha: boolean;
  frameCount: number;
  durationMs: number;
  loopCount: number;
  /** Menor duração de quadro (ms) de uma animação; 0 se estática. */
  minFrameMs: number;
}

const u24 = (b: Buffer, o: number) => b[o]! | (b[o + 1]! << 8) | (b[o + 2]! << 16);

/** Faz o parse dos chunks RIFF de um WebP (VP8 / VP8L / VP8X + ANIM/ANMF). */
export function parseWebp(buf: Buffer): WebpInfo {
  if (buf.length < 20 || buf.toString("ascii", 0, 4) !== "RIFF" || buf.toString("ascii", 8, 12) !== "WEBP") {
    throw new StickerError("INVALID_WEBP", "Arquivo não é WebP");
  }
  const riffSize = buf.readUInt32LE(4);
  if (riffSize + 8 > buf.length) throw new StickerError("INVALID_WEBP", "WebP truncado");

  const info: WebpInfo = { width: 0, height: 0, animated: false, hasAlpha: false, frameCount: 0, durationMs: 0, loopCount: 0, minFrameMs: 0 };
  let off = 12;
  let first = true;
  while (off + 8 <= buf.length) {
    const fourcc = buf.toString("ascii", off, off + 4);
    const size = buf.readUInt32LE(off + 4);
    const p = off + 8;
    if (p + size > buf.length) throw new StickerError("INVALID_WEBP", `Chunk ${fourcc} truncado`);
    if (fourcc === "VP8X") {
      const flags = buf[p]!;
      info.animated = (flags & 0x02) !== 0;
      info.hasAlpha = (flags & 0x10) !== 0;
      info.width = u24(buf, p + 4) + 1;
      info.height = u24(buf, p + 7) + 1;
    } else if (fourcc === "ANIM") {
      info.loopCount = buf.readUInt16LE(p + 4);
    } else if (fourcc === "ANMF") {
      info.frameCount++;
      const frameMs = u24(buf, p + 12);
      info.durationMs += frameMs;
      info.minFrameMs = info.frameCount === 1 ? frameMs : Math.min(info.minFrameMs, frameMs);
    } else if (first && fourcc === "VP8 ") {
      info.width = buf.readUInt16LE(p + 6) & 0x3fff;
      info.height = buf.readUInt16LE(p + 8) & 0x3fff;
      info.frameCount = 1;
    } else if (first && fourcc === "VP8L") {
      const bits = buf.readUInt32LE(p + 1);
      info.width = (bits & 0x3fff) + 1;
      info.height = ((bits >> 14) & 0x3fff) + 1;
      info.hasAlpha = ((bits >> 28) & 1) === 1;
      info.frameCount = 1;
    }
    first = false;
    off = p + size + (size & 1);
  }
  return info;
}

export interface OggOpusInfo {
  channels: number;
  inputSampleRate: number;
  durationMs: number;
}

/** Lê cabeçalho OpusHead e a última granule position para obter canais e duração reais. */
export function parseOggOpus(buf: Buffer): OggOpusInfo {
  if (buf.length < 47 || buf.toString("ascii", 0, 4) !== "OggS") throw new StickerError("INVALID_AUDIO", "Arquivo não é Ogg");
  const head = buf.indexOf("OpusHead", 0, "ascii");
  if (head < 0 || head > 200) throw new StickerError("INVALID_AUDIO", "Ogg sem codec Opus");
  const channels = buf[head + 9]!;
  const preSkip = buf.readUInt16LE(head + 10);
  const inputSampleRate = buf.readUInt32LE(head + 12);
  const last = buf.lastIndexOf("OggS", buf.length - 1, "ascii");
  const granule = Number(buf.readBigUInt64LE(last + 6));
  // Granule em Opus é sempre contado a 48 kHz.
  const durationMs = Math.max(0, Math.round(((granule - preSkip) / 48000) * 1000));
  return { channels, inputSampleRate, durationMs };
}

export interface ValidationReport {
  ok: boolean;
  errors: string[];
  warnings: string[];
}

export class StickerValidator {
  validateAnimation(buf: Buffer, expected?: { maxDurationMs?: number; maxBytes?: number }): ValidationReport & { info?: WebpInfo } {
    const errors: string[] = [];
    const warnings: string[] = [];
    let info: WebpInfo;
    try {
      info = parseWebp(buf);
    } catch (e) {
      return { ok: false, errors: [(e as Error).message], warnings };
    }
    const max = info.animated ? (expected?.maxBytes ?? STICKER_LIMITS.animatedMaxBytes) : STICKER_LIMITS.staticMaxBytes;
    if (buf.length > max) errors.push(`WebP com ${buf.length} bytes excede ${max} bytes`);
    if (info.width !== STICKER_LIMITS.size || info.height !== STICKER_LIMITS.size) {
      errors.push(`Dimensão ${info.width}x${info.height}; esperado 512x512`);
    }
    if (!info.animated) warnings.push("WebP não é animado");
    if (info.animated && info.frameCount < 2) errors.push("Animação com menos de 2 quadros");
    if (info.animated && info.durationMs > STICKER_LIMITS.animatedMaxDurationMs) {
      errors.push(`Animação com ${info.durationMs} ms excede o máximo do WhatsApp (${STICKER_LIMITS.animatedMaxDurationMs} ms)`);
    }
    if (info.animated && info.minFrameMs < STICKER_LIMITS.minFrameDurationMs) {
      errors.push(`Quadro com ${info.minFrameMs} ms; o WhatsApp exige ≥ ${STICKER_LIMITS.minFrameDurationMs} ms`);
    }
    if (expected?.maxDurationMs && info.durationMs > expected.maxDurationMs + 150) {
      errors.push(`Animação com ${info.durationMs} ms excede ${expected.maxDurationMs} ms`);
    }
    return { ok: errors.length === 0, errors, warnings, info };
  }

  validateAudio(buf: Buffer, expected?: { maxDurationMs?: number }): ValidationReport & { info?: OggOpusInfo } {
    const errors: string[] = [];
    const warnings: string[] = [];
    let info: OggOpusInfo;
    try {
      info = parseOggOpus(buf);
    } catch (e) {
      return { ok: false, errors: [(e as Error).message], warnings };
    }
    // Docs: OGG somente com OPUS e entrada mono.
    if (info.channels !== 1) errors.push(`Áudio com ${info.channels} canais; a API exige mono`);
    if (buf.length > STICKER_LIMITS.audioMaxBytes) errors.push("Áudio excede 16 MB");
    if (buf.length > STICKER_LIMITS.voiceNotePlayIconMaxBytes) warnings.push("Nota de voz > 512 KB: o ícone de play pode não aparecer");
    if (expected?.maxDurationMs && info.durationMs > expected.maxDurationMs + 150) {
      errors.push(`Áudio com ${info.durationMs} ms excede ${expected.maxDurationMs} ms`);
    }
    if (info.durationMs < 100) errors.push("Áudio vazio");
    return { ok: errors.length === 0, errors, warnings, info };
  }

  /** Confere se animação e áudio têm a mesma duração (sincronia). */
  validateSync(animationMs: number, audioMs: number, toleranceMs = 250): ValidationReport {
    const diff = Math.abs(animationMs - audioMs);
    const ok = diff <= toleranceMs;
    return { ok, errors: ok ? [] : [`Dessincronia de ${diff} ms entre animação e áudio`], warnings: [] };
  }
}
