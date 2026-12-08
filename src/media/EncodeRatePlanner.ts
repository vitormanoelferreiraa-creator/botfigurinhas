/**
 * Controle de taxa da animação WebP: decide a PRÓXIMA tentativa (fps, qualidade)
 * a partir dos tamanhos já medidos, para chegar à melhor figurinha que cabe no
 * limite com poucas codificações.
 *
 * Lógica pura (sem ffmpeg): o AnimationProcessor executa as tentativas.
 *
 * Modelo de tamanho, ajustado com medições (10 s, 512x512, libwebp_anim):
 *  - para um fps fixo, ln(tamanho) cresce ~linear com a qualidade;
 *  - entre fps diferentes, tamanho ∝ fps^FPS_EXPONENT (quadros vizinhos
 *    compartilham pouco, então quase todo quadro novo custa um quadro inteiro).
 * O modelo só PREVÊ; quem decide é o tamanho real medido de cada tentativa.
 */

export interface RatePolicy {
  /** Fps candidatos, do mais fluido ao mais econômico. */
  fpsCandidates: readonly number[];
  /** Primeira tentativa: um ponto central dá a melhor âncora para prever os outros. */
  startFps: number;
  /** Qualidade inicial e teto (libwebp -quality). */
  qualityStart: number;
  qualityMax: number;
  /**
   * Piso de qualidade: abaixo disso os artefatos ficam visíveis. Antes de
   * descer do piso, baixa-se o fps; se nem no menor fps couber, a duração
   * não é viável e o chamador é avisado (não se degrada em silêncio).
   */
  qualityFloor: number;
  /** Fração do limite usada como alvo (margem para a variação entre conteúdos). */
  targetFill: number;
  /** Para de refinar quando a melhor qualidade possível está a até N pontos. */
  qualityTolerance: number;
  /** Teto de codificações por figurinha (CPU). */
  maxEncodes: number;
}

export interface Attempt {
  fps: number;
  quality: number;
}

export interface Measured extends Attempt {
  sizeBytes: number;
}

export type PlanStep =
  | { kind: "encode"; attempt: Attempt }
  | { kind: "done"; best: Measured }
  /** Nada cabe nem no menor fps com o piso de qualidade. */
  | { kind: "too-large"; bytesPerSecondAtFloor: number };

/** ln(tamanho) por ponto de qualidade quando só há uma medição no fps (medido: 0,009–0,017). */
const DEFAULT_LOG_SLOPE = 0.013;
const MIN_LOG_SLOPE = 0.004;
/** Fração mínima do limite para aceitar parar por proximidade de qualidade. */
const MIN_SETTLED_FILL = 0.75;
/** tamanho ∝ fps^0,95 (medido: 0,92–0,97). */
const FPS_EXPONENT = 0.95;

export class EncodeRatePlanner {
  private readonly policy: RatePolicy;
  constructor(policy: RatePolicy) {
    this.policy = policy;
    if (!policy.fpsCandidates.length) throw new Error("RatePolicy sem fps");
  }

  next(history: readonly Measured[], maxBytes: number, durationSec: number): PlanStep {
    const p = this.policy;
    const target = maxBytes * p.targetFill;
    if (!history.length) return { kind: "encode", attempt: { fps: p.startFps, quality: p.qualityStart } };

    const fits = history.filter((h) => h.sizeBytes <= maxBytes);
    // Escolhe o fps mais fluido cuja qualidade prevista fica acima do piso.
    let chosen: { fps: number; q: number } | undefined;
    for (const fps of p.fpsCandidates) {
      const q = this.predictQuality(history, fps, target);
      if (q >= p.qualityFloor) {
        chosen = { fps, q: Math.min(p.qualityMax, Math.floor(q)) };
        break;
      }
    }
    const lowest = p.fpsCandidates[p.fpsCandidates.length - 1]!;
    if (!chosen) {
      // Confirma com uma medição real antes de declarar inviável.
      const floorMeasured = history.find((h) => h.fps === lowest && h.quality <= p.qualityFloor);
      if (!floorMeasured && history.length < p.maxEncodes) return { kind: "encode", attempt: { fps: lowest, quality: p.qualityFloor } };
      const bestFit = this.best(fits);
      if (bestFit) return { kind: "done", best: bestFit };
      const atFloor = floorMeasured?.sizeBytes ?? this.predictSize(history, lowest, p.qualityFloor, target);
      return { kind: "too-large", bytesPerSecondAtFloor: atFloor / Math.max(0.1, durationSec) };
    }

    // Já existe resultado bom o bastante neste fps (ou em um mais fluido)?
    const bestFit = this.best(fits);
    const sameFps = history.filter((h) => h.fps === chosen.fps);
    const fitQ = Math.max(-1, ...sameFps.filter((h) => h.sizeBytes <= maxBytes).map((h) => h.quality));
    const overQ = Math.min(Infinity, ...sameFps.filter((h) => h.sizeBytes > maxBytes).map((h) => h.quality));
    let q = chosen.q;
    // Mantém a proposta dentro do intervalo já medido (fit < q < over).
    if (q >= overQ) q = Math.floor((Math.max(fitQ, p.qualityFloor - 1) + overQ) / 2);
    // Já cercado (cabe em fitQ, estoura em overQ) e a última tentativa neste fps
    // estourou: a interpolação está errando sempre para o mesmo lado (a curva é
    // muito íngreme perto de q0) → bissecção, que garante convergência.
    const lastSame = sameFps[sameFps.length - 1];
    if (fitQ >= 0 && overQ < Infinity && lastSame && lastSame.sizeBytes > maxBytes) q = Math.min(q, Math.floor((fitQ + overQ) / 2));
    if (fitQ >= 0 && q <= fitQ) q = fitQ;
    // "Perto o bastante" em pontos de qualidade só vale se o resultado já usa boa
    // parte do limite: perto de q0, 4 pontos chegam a dobrar o tamanho.
    const fitSize = Math.max(0, ...sameFps.filter((h) => h.quality === fitQ && h.sizeBytes <= maxBytes).map((h) => h.sizeBytes));
    const close = (q - fitQ <= p.qualityTolerance || overQ - fitQ <= p.qualityTolerance) && fitSize >= maxBytes * MIN_SETTLED_FILL;
    const settled = fitQ >= 0 && (close || overQ - fitQ <= 1 || fitQ >= p.qualityMax);
    if (bestFit && (settled || history.length >= p.maxEncodes || (bestFit.fps > chosen.fps))) return { kind: "done", best: bestFit };
    if (history.length >= p.maxEncodes) {
      return { kind: "too-large", bytesPerSecondAtFloor: this.predictSize(history, lowest, p.qualityFloor, target) / Math.max(0.1, durationSec) };
    }
    if (history.some((h) => h.fps === chosen.fps && h.quality === q)) {
      // Proposta repetida: o modelo não tem o que acrescentar.
      if (bestFit) return { kind: "done", best: bestFit };
      q = Math.max(p.qualityFloor, q - Math.max(2, p.qualityTolerance));
    }
    return { kind: "encode", attempt: { fps: chosen.fps, quality: Math.max(p.qualityFloor, q) } };
  }

  /** Melhor resultado que coube: mais fluido primeiro, depois maior qualidade. */
  private best(fits: readonly Measured[]): Measured | undefined {
    return [...fits].sort((a, b) => b.fps - a.fps || b.quality - a.quality)[0];
  }

  /**
   * Inclinação de ln(tamanho) x qualidade, medida no fps mais próximo com 2+
   * pontos. A curva NÃO é reta: em qualidade baixa ela é bem mais íngreme
   * (medido em movimento intenso: 0,084 entre q0 e q16; 0,023 entre q16 e q53).
   * Por isso usa a secante do par vizinho que cerca `target`; sem par que
   * cerque, o par mais próximo de `target`.
   */
  private slope(history: readonly Measured[], fps: number, target: number): number {
    const byFps = new Map<number, Measured[]>();
    for (const h of history) byFps.set(h.fps, [...(byFps.get(h.fps) ?? []), h]);
    const groups = [...byFps.entries()].filter(([, g]) => new Set(g.map((x) => x.quality)).size >= 2).sort((a, b) => Math.abs(a[0] - fps) - Math.abs(b[0] - fps));
    // Sem 2 qualidades no mesmo fps: usa pontos de fps diferentes, normalizados
    // para `fps` pelo FPS_EXPONENT (melhor que a inclinação genérica).
    const g = groups[0]?.[1] ?? history.map((h) => ({ ...h, fps, sizeBytes: h.sizeBytes * Math.pow(fps / h.fps, FPS_EXPONENT) }));
    const s = [...g].sort((a, b) => a.quality - b.quality);
    const lt = Math.log(target);
    let pair: [Measured, Measured] | undefined;
    let pairDist = Infinity;
    for (let i = 1; i < s.length; i++) {
      const a = s[i - 1]!;
      const b = s[i]!;
      if (a.quality === b.quality) continue;
      const la = Math.log(a.sizeBytes);
      const lb = Math.log(b.sizeBytes);
      const dist = Math.min(la, lb) <= lt && lt <= Math.max(la, lb) ? 0 : Math.min(Math.abs(la - lt), Math.abs(lb - lt));
      if (dist < pairDist) {
        pair = [a, b];
        pairDist = dist;
      }
    }
    if (!pair) return DEFAULT_LOG_SLOPE;
    const [a, b] = pair;
    const k = (Math.log(b.sizeBytes) - Math.log(a.sizeBytes)) / (b.quality - a.quality);
    return Number.isFinite(k) ? Math.max(MIN_LOG_SLOPE, k) : DEFAULT_LOG_SLOPE;
  }

  /**
   * Medição de referência para prever outro ponto: o fps mais próximo; entre
   * as desse fps, a de tamanho mais próximo de `target` (no empate, a mais
   * recente).
   */
  private anchor(history: readonly Measured[], fps: number, target: number): Measured {
    const dFps = Math.min(...history.map((h) => Math.abs(h.fps - fps)));
    const lt = Math.log(target);
    let best: Measured | undefined;
    for (const h of history) {
      if (Math.abs(h.fps - fps) !== dFps) continue;
      if (!best || Math.abs(Math.log(h.sizeBytes) - lt) <= Math.abs(Math.log(best.sizeBytes) - lt)) best = h;
    }
    return best!;
  }

  predictSize(history: readonly Measured[], fps: number, quality: number, target: number): number {
    const a = this.anchor(history, fps, target);
    const k = this.slope(history, fps, target);
    return a.sizeBytes * Math.pow(fps / a.fps, FPS_EXPONENT) * Math.exp(k * (quality - a.quality));
  }

  /** Maior qualidade prevista que cabe em `target` bytes no fps dado. */
  predictQuality(history: readonly Measured[], fps: number, target: number): number {
    const a = this.anchor(history, fps, target);
    const k = this.slope(history, fps, target);
    const scaled = a.sizeBytes * Math.pow(fps / a.fps, FPS_EXPONENT);
    return a.quality + Math.log(target / scaled) / k;
  }
}
