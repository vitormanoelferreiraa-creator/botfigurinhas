import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { BufferJSON, initAuthCreds, useMultiFileAuthState } from "baileys";
import {
  CORRUPT_DIR,
  CREDS_BACKUP_FILE,
  KeyedQueue,
  atomicWriteFile,
  maxPreKeyId,
  reconcilePreKeyCounters,
  resetSessionIfRequested,
  useAtomicAuthState,
} from "../src/baileys/authStore.ts";
import { ConnectionHealth, SESSION_DEGRADED_MSG, STUB_CIPHERTEXT, startHealthMonitor } from "../src/baileys/health.ts";
import { auditAuthDir } from "../src/util/startupAudit.ts";
import { installFatalHandlers, type ProcessLike } from "../src/util/processDiagnostics.ts";
import type { Logger } from "../src/util/logger.ts";
import { tempDir } from "./helpers.ts";

const PERSONAL = /5534|@s\.whatsapp\.net|@lid/;

function captureLogger() {
  const lines: Array<{ level: string; msg: string; f?: Record<string, unknown> }> = [];
  const logger: Logger = {
    debug: () => {},
    info: (msg, f) => void lines.push({ level: "info", msg, ...(f ? { f } : {}) }),
    warn: (msg, f) => void lines.push({ level: "warn", msg, ...(f ? { f } : {}) }),
    error: (msg, f) => void lines.push({ level: "error", msg, ...(f ? { f } : {}) }),
    child: () => logger,
  };
  return { logger, lines };
}

async function withDir(fn: (dir: string) => Promise<void>): Promise<void> {
  const dir = await tempDir("auth-store-");
  try {
    await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test("sessão: lê uma pasta gravada pelo useMultiFileAuthState original (sem novo pareamento)", () =>
  withDir(async (dir) => {
    const orig = await useMultiFileAuthState(dir);
    orig.state.creds.registered = true;
    orig.state.creds.nextPreKeyId = 31;
    orig.state.creds.firstUnuploadedPreKeyId = 31;
    await orig.saveCreds();
    const pair = { private: Buffer.from("priv-bytes"), public: Buffer.from("pub-bytes") };
    await orig.state.keys.set({
      "pre-key": { "30": pair },
      "lid-mapping": { "5534999999999": "1234567890" },
      "app-state-sync-key": { "AAAAAOf__": { keyData: Buffer.from("k"), timestamp: 1 } as never },
    });

    const store = await useAtomicAuthState(dir);
    assert.equal(store.state.creds.registered, true);
    assert.deepEqual(store.state.creds.signedIdentityKey, orig.state.creds.signedIdentityKey);
    assert.equal(store.state.creds.nextPreKeyId, 31, "contador coerente: nada a ajustar");
    const pk = await store.state.keys.get("pre-key", ["30", "99"]);
    assert.deepEqual(pk["30"], pair);
    assert.equal(pk["99"], null);
    assert.equal((await store.state.keys.get("lid-mapping", ["5534999999999"]))["5534999999999"], "1234567890");
    const ask = (await store.state.keys.get("app-state-sync-key", ["AAAAAOf__"]))["AAAAAOf__"];
    assert.ok(ask && Buffer.from(ask.keyData!).equals(Buffer.from("k")), "app-state-sync-key decodificada como no original");
    assert.equal(store.stats.corrupt, 0);
  }));

test("sessão: o original também lê o que o novo grava (formato idêntico, reversível)", () =>
  withDir(async (dir) => {
    const store = await useAtomicAuthState(dir);
    store.state.creds.registered = true;
    await store.saveCreds();
    await store.state.keys.set({ session: { "5534999999999.0": Buffer.from("sessao") as never } });
    assert.equal(await store.flush(2000, 10), true);
    const orig = await useMultiFileAuthState(dir);
    assert.equal(orig.state.creds.registered, true);
    assert.deepEqual(orig.state.creds.noiseKey, store.state.creds.noiseKey);
    const s = (await orig.state.keys.get("session", ["5534999999999.0"]))["5534999999999.0"];
    assert.ok(Buffer.from(s as unknown as Uint8Array).equals(Buffer.from("sessao")));
  }));

test("sessão: arquivo ilegível é isolado em .corrupt (nunca apagado), contado e avisado sem dados pessoais", () =>
  withDir(async (dir) => {
    const { logger, lines } = captureLogger();
    const categories: string[] = [];
    await writeFile(join(dir, "session-5534999999999.0.json"), '{"_sessions":{"abc');
    await writeFile(join(dir, "sender-key-120363@g.us--5534999@s.whatsapp.net--0.json"), "");
    const store = await useAtomicAuthState(dir, { logger, onCorrupt: (c) => categories.push(c) });
    const got = await store.state.keys.get("session", ["5534999999999.0"]);
    assert.equal(got["5534999999999.0"], null, "o Baileys recebe 'ausente' e pede reenvio, como antes");
    await store.state.keys.get("sender-key", ["120363@g.us::5534999@s.whatsapp.net::0"]);
    assert.equal(store.stats.corrupt, 2);
    assert.deepEqual(categories.sort(), ["sender-key", "session"]);
    const isolated = await readdir(join(dir, CORRUPT_DIR));
    assert.equal(isolated.length, 2, "conteúdo preservado para análise");
    assert.ok(!(await readdir(dir)).includes("session-5534999999999.0.json"), "não é relido a cada mensagem");
    assert.ok(lines.some((l) => l.level === "warn" && /ilegível isolado/.test(l.msg)));
    assert.doesNotMatch(JSON.stringify(lines), PERSONAL);
    // A próxima gravação cria o arquivo de novo, normalmente.
    await store.state.keys.set({ session: { "5534999999999.0": Buffer.from("nova") as never } });
    assert.ok((await store.state.keys.get("session", ["5534999999999.0"]))["5534999999999.0"]);
  }));

test("sessão: creds.json cortado é restaurado da cópia de segurança, sem novo pareamento", () =>
  withDir(async (dir) => {
    const good = { ...initAuthCreds(), registered: true, nextPreKeyId: 10, firstUnuploadedPreKeyId: 10 };
    await writeFile(join(dir, CREDS_BACKUP_FILE), JSON.stringify(good, BufferJSON.replacer));
    await writeFile(join(dir, "creds.json"), '{"noiseKey":{"priv');
    const { logger, lines } = captureLogger();
    const store = await useAtomicAuthState(dir, { logger });
    assert.equal(store.stats.credsRestoredFromBackup, true);
    assert.equal(store.state.creds.registered, true);
    assert.deepEqual(store.state.creds.signedIdentityKey, JSON.parse(JSON.stringify(good, BufferJSON.replacer), BufferJSON.reviver).signedIdentityKey);
    assert.equal(await store.flush(2000, 10), true);
    const onDisk = JSON.parse(await readFile(join(dir, "creds.json"), "utf8"), BufferJSON.reviver);
    assert.equal(onDisk.registered, true, "creds.json regravado inteiro");
    assert.equal((await readdir(join(dir, CORRUPT_DIR))).length, 1, "o cortado foi guardado");
    assert.ok(lines.some((l) => /restaurado da cópia/.test(l.msg)));
  }));

test("sessão: creds.json cortado e sem cópia → credencial nova (pareamento), com erro claro no log", () =>
  withDir(async (dir) => {
    await writeFile(join(dir, "creds.json"), "");
    const { logger, lines } = captureLogger();
    const store = await useAtomicAuthState(dir, { logger });
    assert.equal(store.state.creds.registered, false);
    assert.ok(lines.some((l) => l.level === "error" && /parear de novo/.test(l.msg)));
  }));

test("sessão: contador de pre-keys atrás das chaves em disco é avançado (nunca sobrescreve chave publicada)", () =>
  withDir(async (dir) => {
    const creds = { ...initAuthCreds(), registered: true, nextPreKeyId: 5, firstUnuploadedPreKeyId: 5 };
    await writeFile(join(dir, "creds.json"), JSON.stringify(creds, BufferJSON.replacer));
    for (const id of [3, 7, 9]) await writeFile(join(dir, `pre-key-${id}.json`), JSON.stringify({ private: "x", public: "y" }));
    const store = await useAtomicAuthState(dir);
    assert.deepEqual(store.stats.preKeyIdRepaired, { from: 5, to: 10 });
    assert.equal(store.state.creds.nextPreKeyId, 10);
    assert.equal(store.state.creds.firstUnuploadedPreKeyId, 10);
    assert.equal(await store.flush(2000, 10), true);
    assert.equal(JSON.parse(await readFile(join(dir, "creds.json"), "utf8")).nextPreKeyId, 10, "ajuste persistido");
  }));

test("reconcilePreKeyCounters/maxPreKeyId: só avança, nunca recua", () => {
  assert.equal(maxPreKeyId(["pre-key-2.json", "pre-key-11.json", "session-1.json", "pre-key-x.json"]), 11);
  const ok = { nextPreKeyId: 12, firstUnuploadedPreKeyId: 12 };
  assert.equal(reconcilePreKeyCounters(ok, 11), undefined);
  assert.deepEqual(ok, { nextPreKeyId: 12, firstUnuploadedPreKeyId: 12 });
  assert.equal(reconcilePreKeyCounters({ nextPreKeyId: 1, firstUnuploadedPreKeyId: 1 }, 0), undefined);
  const behind = { nextPreKeyId: 4, firstUnuploadedPreKeyId: 2 };
  assert.deepEqual(reconcilePreKeyCounters(behind, 8), { from: 4, to: 9 });
  assert.deepEqual(behind, { nextPreKeyId: 9, firstUnuploadedPreKeyId: 9 });
});

test("sessão: gravação → leitura imediata devolve o valor novo; rajada de saveCreds vira poucas gravações", () =>
  withDir(async (dir) => {
    const store = await useAtomicAuthState(dir);
    void store.state.keys.set({ "pre-key": { "1": { private: Buffer.from("a"), public: Buffer.from("b") } } });
    const got = await store.state.keys.get("pre-key", ["1"]);
    assert.ok(got["1"], "a leitura espera a gravação já pedida");
    store.state.creds.registered = true;
    const saves = Array.from({ length: 50 }, (_, i) => {
      store.state.creds.accountSyncCounter = i;
      return store.saveCreds();
    });
    await Promise.all(saves);
    assert.equal(await store.flush(2000, 10), true);
    const onDisk = JSON.parse(await readFile(join(dir, "creds.json"), "utf8"));
    assert.equal(onDisk.accountSyncCounter, 49, "sempre o estado mais novo");
    assert.ok((await stat(join(dir, CREDS_BACKUP_FILE))).size > 0, "cópia de segurança de sessão pareada");
    assert.deepEqual((await readdir(dir)).filter((n) => n.endsWith(".tmp")), [], "sem temporários");
  }));

test("sessão pareada por QR (registered=false, com conta) também ganha cópia de segurança; sem conta, não", () =>
  withDir(async (dir) => {
    const qr = { ...initAuthCreds(), registered: false, me: { id: "5534999999999:1@s.whatsapp.net" } };
    await writeFile(join(dir, "creds.json"), JSON.stringify(qr, BufferJSON.replacer));
    await useAtomicAuthState(dir);
    assert.ok((await stat(join(dir, CREDS_BACKUP_FILE))).size > 0);
    await withDir(async (fresh) => {
      const s = await useAtomicAuthState(fresh);
      await s.saveCreds();
      assert.equal(await s.flush(2000, 10), true);
      assert.ok(!(await readdir(fresh)).includes(CREDS_BACKUP_FILE), "credencial ainda não pareada não vira cópia");
    });
  }));

test("sessão: temporários de uma queda anterior são descartados e o arquivo original segue intacto", () =>
  withDir(async (dir) => {
    const creds = { ...initAuthCreds(), registered: true };
    await writeFile(join(dir, "creds.json"), JSON.stringify(creds, BufferJSON.replacer));
    await writeFile(join(dir, "creds.json.4242.7.tmp"), '{"metade');
    const { logger, lines } = captureLogger();
    const store = await useAtomicAuthState(dir, { logger });
    assert.equal(store.stats.staleTmpRemoved, 1);
    assert.equal(store.state.creds.registered, true);
    assert.ok(!(await readdir(dir)).includes("creds.json.4242.7.tmp"));
    assert.ok(lines.some((l) => /interrompidas/.test(l.msg)));
  }));

test("sessão: processo morto (SIGKILL) no meio de gravações nunca deixa creds.json cortado", async () => {
  const dir = await tempDir("auth-kill-");
  const script = join(dir, "writer.mjs");
  const mod = pathToFileURL(resolve("src/baileys/authStore.ts")).href;
  await writeFile(
    script,
    `import { atomicWriteFile } from ${JSON.stringify(mod)};
     const big = "x".repeat(200_000);
     let i = 0;
     process.stdout.write("go\\n");
     for (;;) await atomicWriteFile(process.argv[2], JSON.stringify({ i: i++, big }), true);`,
  );
  const target = join(dir, "creds.json");
  try {
    for (let round = 0; round < 3; round++) {
      const child = spawn(process.execPath, [script, target], { stdio: ["ignore", "pipe", "inherit"] });
      await new Promise<void>((r) => child.stdout.once("data", () => r()));
      await new Promise((r) => setTimeout(r, 150 + round * 70));
      child.kill("SIGKILL");
      await new Promise((r) => child.once("exit", r));
      const parsed = JSON.parse(await readFile(target, "utf8"));
      assert.equal(typeof parsed.i, "number", `rodada ${round}: arquivo inteiro`);
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("atomicWriteFile e KeyedQueue: ordem preservada por arquivo", async () =>
  withDir(async (dir) => {
    const q = new KeyedQueue();
    const order: number[] = [];
    await Promise.all([
      q.run("a", async () => {
        await new Promise((r) => setTimeout(r, 20));
        order.push(1);
      }),
      q.run("a", async () => void order.push(2)),
      q.run("a", async () => {
        throw new Error("falha não trava a fila");
      }).catch(() => {}),
      q.run("a", async () => void order.push(3)),
    ]);
    assert.deepEqual(order, [1, 2, 3]);
    await atomicWriteFile(join(dir, "f.json"), "1");
    await atomicWriteFile(join(dir, "f.json"), "2");
    assert.equal(await readFile(join(dir, "f.json"), "utf8"), "2");
  }));

test("reset manual: renomeia (não apaga), aplica uma vez por valor, e sem valor não faz nada", () =>
  withDir(async (dataDir) => {
    const authDir = join(dataDir, "baileys-auth");
    await mkdir(authDir);
    await writeFile(join(authDir, "creds.json"), "{}");
    const { logger, lines } = captureLogger();
    assert.deepEqual(await resetSessionIfRequested(authDir, dataDir, undefined, logger), { reset: false });
    assert.deepEqual(await resetSessionIfRequested(authDir, dataDir, "  ", logger), { reset: false });

    const now = () => Date.parse("2026-12-07T10:00:00Z");
    const r1 = await resetSessionIfRequested(authDir, dataDir, "2026-12-07", logger, now);
    assert.equal(r1.reset, true);
    assert.equal(r1.quarantinedAs, "baileys-auth.quarantine-2026-12-07T10-00-00-000Z");
    assert.equal(await readFile(join(dataDir, r1.quarantinedAs!, "creds.json"), "utf8"), "{}", "sessão antiga preservada");

    await mkdir(authDir); // o bot pareou de novo
    const r2 = await resetSessionIfRequested(authDir, dataDir, "2026-12-07", logger, now);
    assert.deepEqual(r2, { reset: false, alreadyApplied: true }, "reinício com a mesma variável não repete");
    assert.ok((await stat(authDir)).isDirectory());

    const r3 = await resetSessionIfRequested(authDir, dataDir, "outro", logger, () => now() + 1000);
    assert.equal(r3.reset, true);
    const state = await readFile(join(dataDir, ".session-reset.json"), "utf8");
    assert.doesNotMatch(state, /outro|2026-12-07/, "guarda só o hash do valor");
    assert.ok(lines.some((l) => /reset manual aplicado/.test(l.msg)));
  }));

test("encerramento por erro espera a gravação da sessão (com prazo)", async () => {
  const mk = () => Object.assign(new EventEmitter(), { exits: [] as number[], exit(c?: number) { this.exits.push(c ?? 0); }, uptime: () => 1 });
  const proc = mk();
  const fatal = installFatalHandlers({ svc: "t" }, proc as unknown as ProcessLike);
  let flushed = false;
  fatal.setBeforeExit(async () => {
    await new Promise((r) => setTimeout(r, 30));
    flushed = true;
  }, 1000);
  proc.emit("uncaughtException", new Error("x"), "uncaughtException");
  proc.emit("unhandledRejection", new Error("y")); // segundo pedido não roda a tarefa de novo
  assert.deepEqual(proc.exits, [], "ainda gravando");
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(flushed, true);
  assert.deepEqual(proc.exits, [1]);

  const stuck = mk();
  const f2 = installFatalHandlers({ svc: "t" }, stuck as unknown as ProcessLike);
  f2.setBeforeExit(() => new Promise(() => {}), 40);
  f2.exit(1);
  await new Promise((r) => setTimeout(r, 90));
  assert.deepEqual(stuck.exits, [1], "tarefa travada não impede o encerramento");
});

test("saúde: 'decrypt-failing' seguido vira alerta de sessão degradada (uma vez); 'absent' não conta", async () => {
  const { logger, lines } = captureLogger();
  const h = new ConnectionHealth();
  const ws = new EventEmitter();
  h.attach(ws);
  h.onConnectionUpdate({ connection: "open" });
  const fail = (text: string) => ({ messageStubType: STUB_CIPHERTEXT, messageStubParameters: [text] });
  const feed = setInterval(() => {
    ws.emit("frame", {});
    h.onUpsert({ type: "notify", messages: [fail("Bad MAC"), fail("No SenderKeyRecord found"), fail("No session found")] });
  }, 5);
  const stop = startHealthMonitor(logger, h, 25, { extra: () => ({ session: { corruptIsolated: 0 } }) });
  await new Promise((r) => setTimeout(r, 140));
  stop();
  clearInterval(feed);
  const alerts = lines.filter((l) => l.msg === SESSION_DEGRADED_MSG);
  assert.equal(alerts.length, 1, "um alerta por sequência");
  assert.equal(alerts[0]!.level, "error");
  assert.ok(lines.some((l) => (l.f as { session?: unknown } | undefined)?.session), "campos extras na linha de saúde");

  const h2 = new ConnectionHealth();
  h2.attach(new EventEmitter());
  h2.onConnectionUpdate({ connection: "open" });
  h2.onUpsert({ type: "notify", messages: [fail("Message absent from node"), fail("Message absent from node"), fail("Message absent from node")] });
  assert.equal(h2.verdict(), "healthy", "mensagens sem conteúdo cifrado não indicam sessão com defeito");
});

test("auditoria: lid-mapping (texto JSON) é legível; .corrupt é contado", () =>
  withDir(async (dir) => {
    await writeFile(join(dir, "creds.json"), JSON.stringify({ registered: true, me: { id: "x" } }));
    await writeFile(join(dir, "lid-mapping-5534999999999.json"), JSON.stringify("123456"));
    await writeFile(join(dir, "pre-key-1.json"), "");
    await mkdir(join(dir, CORRUPT_DIR));
    await writeFile(join(dir, CORRUPT_DIR, "session-1.json.1"), "{");
    const a = await auditAuthDir(dir);
    assert.equal(a.invalid, 1);
    assert.equal(a.byCategory["lid-mapping"]!.invalid, 0);
    assert.equal(a.quarantinedFiles, 1);
    assert.doesNotMatch(JSON.stringify(a), PERSONAL);
  }));
