import { test } from "node:test";
import assert from "node:assert/strict";
import { parseSegmentCaption, selectSegment } from "../src/media/SegmentSelector.ts";

test("legenda: formatos aceitos", () => {
  assert.deepEqual(parseSegmentCaption(undefined), {});
  assert.deepEqual(parseSegmentCaption("olha isso kkk"), {});
  assert.deepEqual(parseSegmentCaption("3"), { startSec: 3 });
  assert.deepEqual(parseSegmentCaption("1:05"), { startSec: 65 });
  assert.deepEqual(parseSegmentCaption("2,5"), { startSec: 2.5 });
  assert.deepEqual(parseSegmentCaption("2-6"), { startSec: 2, endSec: 6 });
  assert.deepEqual(parseSegmentCaption("de 3 até 7"), { startSec: 3, endSec: 7 });
  assert.deepEqual(parseSegmentCaption("3s a 6s"), { startSec: 3, endSec: 6 });
  assert.deepEqual(parseSegmentCaption("Início 4"), { startSec: 4 });
  assert.deepEqual(parseSegmentCaption("0:10 - 0:13"), { startSec: 10, endSec: 13 });
});

test("legenda: intervalo invertido vira só início", () => {
  assert.deepEqual(parseSegmentCaption("7-3"), {});
});

test("seleção: padrão pega os 5 s iniciais", () => {
  assert.deepEqual(selectSegment(12, 5), { startSec: 0, durationSec: 5, sourceDurationSec: 12, origin: "auto" });
});

test("seleção: vídeo curto usa a duração inteira", () => {
  assert.equal(selectSegment(2.4, 5).durationSec, 2.4);
});

test("seleção: nunca passa do limite nem do fim do vídeo", () => {
  assert.equal(selectSegment(30, 5, { startSec: 10, endSec: 25 }).durationSec, 5);
  const s = selectSegment(8, 5, { startSec: 6 });
  assert.equal(s.startSec, 6);
  assert.equal(s.durationSec, 2);
});

test("seleção: início além do fim volta ao começo", () => {
  const s = selectSegment(4, 5, { startSec: 99 });
  assert.equal(s.startSec, 0);
  assert.equal(s.origin, "auto");
});

test("seleção: início colado no fim recua para ter conteúdo", () => {
  const s = selectSegment(10, 5, { startSec: 9.5 });
  assert.equal(s.startSec, 5);
  assert.equal(s.durationSec, 5);
});
