import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { auditAuthDir, auditJobsDir, authFileCategory, diskFreeMb, touchPersistenceMarker } from "../src/util/startupAudit.ts";

const PERSONAL = /5534|120363|@g\.us|@s\.whatsapp\.net|@lid|SEGREDO/;

async function tmp(): Promise<string> {
  return mkdtemp(join(tmpdir(), "sticker-audit-"));
}

test("categoria de arquivo da sessão nunca inclui números ou ids", () => {
  assert.equal(authFileCategory("creds.json"), "creds");
  assert.equal(authFileCategory("pre-key-123.json"), "pre-key");
  assert.equal(authFileCategory("session-5534999999999.0.json"), "session");
  assert.equal(authFileCategory("sender-key-120363000000000001@g.us--5534999@s.whatsapp.net--0.json"), "sender-key");
  assert.equal(authFileCategory("app-state-sync-key-AAAAQx1.json"), "app-state-sync-key");
  assert.equal(authFileCategory("lid-mapping-5534999.json"), "lid-mapping");
  assert.equal(authFileCategory("5534999.json"), "other");
  assert.equal(authFileCategory("creds.json.tmp"), "non-json");
});

test("auditoria da sessão: íntegra, com contagem por categoria e sem dados pessoais", async () => {
  const dir = await tmp();
  try {
    await writeFile(join(dir, "creds.json"), JSON.stringify({ registered: true, me: { id: "5534999999999:1@s.whatsapp.net" }, noiseKey: "SEGREDO" }));
    await writeFile(join(dir, "pre-key-1.json"), JSON.stringify({ private: "SEGREDO" }));
    await writeFile(join(dir, "session-5534999999999.0.json"), JSON.stringify({ x: "SEGREDO" }));
    const a = await auditAuthDir(dir);
    assert.equal(a.exists, true);
    assert.equal(a.files, 3);
    assert.equal(a.invalid, 0);
    assert.deepEqual(a.creds, { present: true, valid: true, registered: true, hasAccount: true });
    assert.deepEqual(a.byCategory, { creds: { files: 1, invalid: 0 }, "pre-key": { files: 1, invalid: 0 }, session: { files: 1, invalid: 0 } });
    assert.doesNotMatch(JSON.stringify(a), PERSONAL);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("auditoria da sessão: detecta JSON truncado e vazio (gravação interrompida)", async () => {
  const dir = await tmp();
  try {
    await writeFile(join(dir, "creds.json"), '{"registered":tr');
    await writeFile(join(dir, "session-5534999999999.0.json"), "");
    await writeFile(join(dir, "pre-key-2.json"), "{}");
    const a = await auditAuthDir(dir);
    assert.equal(a.invalid, 2);
    assert.deepEqual(a.creds, { present: true, valid: false });
    assert.equal(a.byCategory.session!.invalid, 1);
    assert.doesNotMatch(JSON.stringify(a), PERSONAL);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("auditoria da sessão: pasta ausente", async () => {
  const a = await auditAuthDir(join(tmpdir(), "nao-existe-" + Date.now()));
  assert.equal(a.exists, false);
  assert.equal(a.creds.present, false);
});

test("auditoria dos jobs: estados, interrompidos com e sem vídeo original, ilegíveis", async () => {
  const dir = await tmp();
  try {
    const now = Date.parse("2026-12-03T12:00:00Z");
    const job = async (id: string, status: string, updatedAt: string, source = false) => {
      await mkdir(join(dir, id), { recursive: true });
      await writeFile(join(dir, id, "job.json"), JSON.stringify({ id, status, updatedAt, source: { from: "5534999@s.whatsapp.net", chatId: "120363@g.us" } }));
      if (source) await writeFile(join(dir, id, "source.bin"), "video");
    };
    await job("a", "delivered", "2026-12-03T11:00:00Z");
    await job("b", "processing", "2026-12-03T11:50:00Z", true);
    await job("c", "downloading", "2026-12-03T11:00:00Z");
    await mkdir(join(dir, "d"));
    await writeFile(join(dir, "d", "job.json"), "{quebrado");
    const a = await auditJobsDir(dir, now);
    assert.equal(a.jobs, 4);
    assert.equal(a.invalid, 1);
    assert.deepEqual(a.byStatus, { delivered: 1, processing: 1, downloading: 1 });
    assert.deepEqual(a.interrupted, { total: 2, withSource: 1, oldestSecAgo: 3600 });
    assert.doesNotMatch(JSON.stringify(a), PERSONAL);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("marcador de persistência: primeiro boot, depois boots seguintes contam", async () => {
  const dir = await tmp();
  try {
    const first = await touchPersistenceMarker(dir, 1_000_000);
    assert.equal(first.persisted, false);
    assert.equal(first.boots, 1);
    const second = await touchPersistenceMarker(dir, 1_060_000);
    assert.equal(second.persisted, true);
    assert.equal(second.boots, 2);
    assert.equal(second.previousBootSecAgo, 60);
    assert.equal(second.firstSeenSecAgo, 60);
    assert.equal(second.dataDirId, first.dataDirId);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("marcador de persistência: arquivo corrompido recomeça sem lançar", async () => {
  const dir = await tmp();
  try {
    await writeFile(join(dir, ".persistence.json"), "{lixo");
    const m = await touchPersistenceMarker(dir);
    assert.equal(m.persisted, false);
    assert.equal(m.boots, 1);
    JSON.parse(await readFile(join(dir, ".persistence.json"), "utf8"));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("espaço em disco é informado", async () => {
  const d = await diskFreeMb(tmpdir());
  assert.ok(d && d.totalMb > 0);
});
