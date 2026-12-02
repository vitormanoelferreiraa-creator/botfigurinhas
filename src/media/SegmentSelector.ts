import type { SegmentSelection } from "../domain/types.ts";

export interface SegmentRequest {
  startSec?: number;
  endSec?: number;
}

/** Converte "12", "1:05", "1.5", "0:03,5" em segundos. */
function parseTime(token: string): number | undefined {
  const t = token.trim().replace(",", ".").replace(/s$/i, "");
  if (/^\d+(\.\d+)?$/.test(t)) return Number(t);
  const m = /^(\d+):(\d{1,2}(?:\.\d+)?)$/.exec(t);
  if (m) return Number(m[1]) * 60 + Number(m[2]);
  return undefined;
}

/**
 * Lê o trecho desejado da legenda do vídeo.
 * Aceita: "3", "0:03", "3-7", "3 a 7", "de 3 até 7", "início 3", "3s-6s".
 */
export function parseSegmentCaption(caption: string | undefined): SegmentRequest {
  if (!caption) return {};
  const text = caption.toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "");
  const time = String.raw`(\d+(?::\d{1,2})?(?:[.,]\d+)?s?)`;
  const range = new RegExp(String.raw`(?:^|\s|de\s+)${time}\s*(?:-|a|ate|até|to|~)\s*${time}(?:\s|$)`).exec(text);
  if (range) {
    const s = parseTime(range[1]!);
    const e = parseTime(range[2]!);
    if (s !== undefined && e !== undefined && e > s) return { startSec: s, endSec: e };
  }
  const single = new RegExp(String.raw`(?:^|\s)(?:inicio|comeco|start|de)?\s*${time}(?:\s|$)`).exec(text);
  if (single) {
    const s = parseTime(single[1]!);
    if (s !== undefined) return { startSec: s };
  }
  return {};
}

/**
 * Seleciona até `maxSeconds` de vídeo+áudio sincronizados.
 * O mesmo início/duração é aplicado aos dois componentes.
 */
export function selectSegment(sourceDurationSec: number, maxSeconds: number, req: SegmentRequest = {}): SegmentSelection {
  const total = Math.max(0, sourceDurationSec);
  const round = (n: number) => Math.round(n * 1000) / 1000;
  if (total === 0) return { startSec: 0, durationSec: maxSeconds, sourceDurationSec: 0, origin: "auto" };

  let start = req.startSec ?? 0;
  let origin: SegmentSelection["origin"] = req.startSec !== undefined ? "user" : "auto";
  // Começo fora do vídeo: ignora o pedido em vez de gerar figurinha vazia.
  if (start >= total - 0.2) {
    start = 0;
    origin = "auto";
  }
  let duration = req.endSec !== undefined && origin === "user" ? req.endSec - start : maxSeconds;
  duration = Math.min(duration, maxSeconds, total - start);
  // Vídeo curto com início pedido muito perto do fim: puxa o início para trás.
  if (duration < Math.min(1, total) && origin === "user") {
    duration = Math.min(maxSeconds, total);
    start = Math.max(0, total - duration);
  }
  return { startSec: round(start), durationSec: round(Math.max(0.1, duration)), sourceDurationSec: round(total), origin };
}
