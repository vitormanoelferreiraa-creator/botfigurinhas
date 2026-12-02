import { test } from "node:test";
import assert from "node:assert/strict";
import { EncodeRatePlanner, type Measured } from "../src/media/EncodeRatePlanner.ts";
import { DEFAULT_RATE_POLICY } from "../src/media/AnimationProcessor.ts";

const MAX = 500 * 1024;
const policy = DEFAULT_RATE_POLICY;

/**
 * Conteúdo sintético descrito pela qualidade que caberia em 500 KB a 15 fps
 * (q15). Medido: pouco movimento ≈ 40, médio ≈ 3, muito movimento < 0.
 */
function content(q15: number, slope = 0.013, fpsExp = 0.95) {
  const at15q0 = MAX / Math.exp(slope * q15); // bytes de 10 s a 15 fps, qualidade 0
  return (fps: number, q: number, sec: number) => Math.round(at15q0 * (sec / 10) * Math.pow(fps / 15, fpsExp) * Math.exp(slope * q));
}

function run(size: (fps: number, q: number, sec: number) => number, sec = 10) {
  const planner = new EncodeRatePlanner(policy);
  const history: Measured[] = [];
  for (let i = 0; i < 20; i++) {
    const step = planner.next(history, MAX, sec);
    if (step.kind !== "encode") return { step, history };
    const { fps, quality } = step.attempt;
    assert.ok(policy.fpsCandidates.includes(fps), `fps ${fps} fora dos candidatos`);
    assert.ok(quality >= policy.qualityFloor && quality <= policy.qualityMax, `qualidade ${quality} fora do intervalo`);
    history.push({ fps, quality, sizeBytes: size(fps, quality, sec) });
  }
  throw new Error("planner não terminou");
}

test("pouco movimento: fica em 15 fps com qualidade alta, poucas codificações", () => {
  const { step, history } = run(content(80));
  assert.equal(step.kind, "done");
  if (step.kind !== "done") return;
  assert.equal(step.best.fps, 15);
  assert.ok(step.best.sizeBytes <= MAX);
  assert.ok(step.best.quality >= 70, `qualidade ${step.best.quality}`);
  assert.ok(history.length <= policy.maxEncodes);
});

test("movimento médio: baixa o fps antes de cair abaixo do piso de qualidade", () => {
  const { step } = run(content(3));
  assert.equal(step.kind, "done");
  if (step.kind !== "done") return;
  assert.ok(step.best.fps < 15 && step.best.fps >= 8, `fps ${step.best.fps}`);
  assert.ok(step.best.quality >= policy.qualityFloor);
  assert.ok(step.best.sizeBytes <= MAX);
});

test("aproveita o limite: resultado usa boa parte dos 500 KB (não desperdiça qualidade)", () => {
  for (const bpf of [85, 40, 10, -20]) {
    const { step } = run(content(bpf));
    if (step.kind !== "done") assert.fail(`bpf ${bpf}: ${step.kind}`);
    assert.ok(step.best.sizeBytes >= MAX * 0.7 || step.best.quality === policy.qualityMax, `bpf ${bpf}: só ${step.best.sizeBytes} bytes em q${step.best.quality}`);
  }
});

test("impossível em 10 s: devolve too-large com custo por segundo (não degrada em silêncio)", () => {
  const { step, history } = run(content(-80));
  assert.equal(step.kind, "too-large");
  if (step.kind !== "too-large") return;
  assert.ok(step.bytesPerSecondAtFloor > MAX / 10, "custo por segundo deveria exceder 50 KB/s");
  assert.ok(history.length <= policy.maxEncodes);
  // Confirmou com uma medição real no menor fps e no piso.
  assert.ok(history.some((h) => h.fps === 8 && h.quality === policy.qualityFloor));
});

test("robusto a conteúdo que foge do modelo (inclinações 0,006 e 0,03)", () => {
  for (const slope of [0.006, 0.03]) {
    for (const bpf of [70, 20, -15]) {
      const { step, history } = run(content(bpf, slope));
      assert.ok(history.length <= policy.maxEncodes, `slope ${slope} bpf ${bpf}: ${history.length} encodes`);
      if (step.kind === "done") assert.ok(step.best.sizeBytes <= MAX);
    }
  }
});

test("nunca devolve resultado acima do limite", () => {
  for (let bpf = -100; bpf <= 100; bpf += 9) {
    const { step } = run(content(bpf, 0.013 + (Math.abs(bpf) % 3) * 0.004, 0.9 + (Math.abs(bpf) % 2) * 0.1));
    if (step.kind === "done") assert.ok(step.best.sizeBytes <= MAX, `bpf ${bpf}`);
  }
});
