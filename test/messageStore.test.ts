import { test } from "node:test";
import assert from "node:assert/strict";
import { SentMessageStore, TtlCache } from "../src/baileys/messageStore.ts";
import { SocketRef } from "../src/baileys/connection.ts";

test("TtlCache: expira pelo TTL, descarta o mais antigo acima do limite, del/flushAll", () => {
  let t = 0;
  const c = new TtlCache(100, 2, () => t);
  c.set("a", 1);
  c.set("b", 2);
  c.set("c", 3);
  assert.equal(c.get("a"), undefined, "mais antigo saiu pelo limite");
  assert.equal(c.get("b"), 2);
  t = 100;
  assert.equal(c.get("b"), undefined, "expirou");
  c.set("d", 4);
  c.del("d");
  assert.equal(c.get("d"), undefined);
  c.set("e", 5);
  c.flushAll();
  assert.equal(c.size, 0);
});

test("TtlCache: serve de contador de reenvio (incremento do Baileys)", () => {
  const c = new TtlCache(60_000, 10);
  const bump = (k: string) => c.set(k, ((c.get<number>(k) ?? 0) as number) + 1);
  bump("id:p");
  bump("id:p");
  assert.equal(c.get("id:p"), 2);
});

test("SentMessageStore: acha pelo id mesmo com JID diferente (LID × telefone); ignora vazios", async () => {
  const s = new SentMessageStore();
  s.record("ABC", { conversation: "oi" });
  s.record(undefined, { conversation: "x" });
  s.record("SEM", null);
  assert.deepEqual(await s.get({ remoteJid: "123@lid", id: "ABC" }), { conversation: "oi" });
  assert.deepEqual(await s.get({ remoteJid: "5511999999999@s.whatsapp.net", id: "ABC" }), { conversation: "oi" });
  assert.equal(await s.get({ id: "SEM" }), undefined);
  assert.equal(await s.get({}), undefined);
  assert.equal(s.size, 1);
});

test("SocketRef: grava no store o que sendMessage e relayMessage enviam", async () => {
  const store = new SentMessageStore();
  const ref = new SocketRef(store);
  const fake = {
    sendMessage: async () => ({ key: { id: "S1" }, message: { conversation: "a" } }),
    relayMessage: async (_j: string, _m: unknown, o: { messageId?: string }) => o.messageId!,
  };
  ref.set(fake as never);
  await ref.sendMessage("g@g.us", { text: "a" });
  await ref.relayMessage("g@g.us", { conversation: "b" }, { messageId: "R1" });
  assert.deepEqual(await store.get({ id: "S1" }), { conversation: "a" });
  assert.deepEqual(await store.get({ id: "R1" }), { conversation: "b" });
});

test("SocketRef: sem store continua funcionando; falha no envio não grava", async () => {
  const ref = new SocketRef();
  ref.set({ sendMessage: async () => ({ key: { id: "X" }, message: {} }) } as never);
  assert.ok(await ref.sendMessage("g@g.us", { text: "a" }));
  const store = new SentMessageStore();
  const ref2 = new SocketRef(store);
  ref2.set({ sendMessage: async () => { throw new Error("Connection Closed"); } } as never);
  await assert.rejects(ref2.sendMessage("g@g.us", { text: "a" }));
  assert.equal(store.size, 0);
});
