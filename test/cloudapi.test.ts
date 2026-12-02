import { test, before } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { writeFile } from "node:fs/promises";
import { CloudApiClient, CloudApiError } from "../src/whatsapp/CloudApiClient.ts";
import { tempDir } from "./helpers.ts";

const cfg = { accessToken: "TOKEN", phoneNumberId: "PNID", appSecret: "x", verifyToken: "y", apiVersion: "v23.0" };

type Handler = (url: string, init: RequestInit) => Response | Promise<Response>;
function mockFetch(handler: Handler) {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const fn = (async (url: string | URL, init: RequestInit = {}) => {
    calls.push({ url: String(url), init });
    return handler(String(url), init);
  }) as typeof fetch;
  return { fn, calls };
}
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

let file: string;
before(async () => {
  file = join(await tempDir(), "s.webp");
  await writeFile(file, "RIFF....WEBP");
});

test("upload usa multipart com messaging_product, type e file", async () => {
  const m = mockFetch(() => json(200, { id: "MEDIA1" }));
  const id = await new CloudApiClient(cfg, { fetchFn: m.fn }).uploadMedia(file, "image/webp");
  assert.equal(id, "MEDIA1");
  const c = m.calls[0]!;
  assert.equal(c.url, "https://graph.facebook.com/v23.0/PNID/media");
  assert.equal((c.init.headers as Record<string, string>).Authorization, "Bearer TOKEN");
  const form = c.init.body as FormData;
  assert.equal(form.get("messaging_product"), "whatsapp");
  assert.equal(form.get("type"), "image/webp");
  assert.ok(form.get("file") instanceof Blob);
});

test("sticker e nota de voz seguem o payload documentado", async () => {
  const m = mockFetch(() => json(200, { messages: [{ id: "wamid.OK" }] }));
  const api = new CloudApiClient(cfg, { fetchFn: m.fn });
  await api.sendSticker("55", "M1", { replyTo: "wamid.IN" });
  await api.sendAudio("55", "M2", { voice: true, replyTo: "wamid.OK" });
  const [s, a] = m.calls.map((c) => JSON.parse(c.init.body as string));
  assert.deepEqual(s, { messaging_product: "whatsapp", recipient_type: "individual", to: "55", context: { message_id: "wamid.IN" }, type: "sticker", sticker: { id: "M1" } });
  assert.deepEqual(a, { messaging_product: "whatsapp", recipient_type: "individual", to: "55", context: { message_id: "wamid.OK" }, type: "audio", audio: { id: "M2", voice: true } });
});

test("envio NÃO é repetido em 5xx (evita mensagem duplicada)", async () => {
  const m = mockFetch(() => json(500, { error: { message: "boom", code: 2 } }));
  await assert.rejects(new CloudApiClient(cfg, { fetchFn: m.fn }).sendText("55", "oi"), CloudApiError);
  assert.equal(m.calls.length, 1);
});

test("envio é repetido quando a Meta recusa por limite de taxa", async () => {
  let n = 0;
  const m = mockFetch(() => (++n === 1 ? json(429, { error: { message: "slow down", code: 130429 } }) : json(200, { messages: [{ id: "w" }] })));
  assert.equal(await new CloudApiClient(cfg, { fetchFn: m.fn }).sendText("55", "oi"), "w");
  assert.equal(m.calls.length, 2);
});

test("upload é repetido em 5xx (idempotente)", async () => {
  let n = 0;
  const m = mockFetch(() => (++n === 1 ? json(503, {}) : json(200, { id: "M" })));
  assert.equal(await new CloudApiClient(cfg, { fetchFn: m.fn }).uploadMedia(file, "image/webp"), "M");
});

test("download só envia o token para hosts da Meta", async () => {
  const m = mockFetch((url) => (url.includes("graph.facebook.com") ? json(200, { url: "https://evil.example.com/x", mime_type: "video/mp4" }) : new Response("x")));
  await assert.rejects(new CloudApiClient(cfg, { fetchFn: m.fn }).downloadMedia("MID", 1000), /Host de mídia inesperado/);
  assert.equal(m.calls.length, 1);
});

test("download respeita o tamanho máximo", async () => {
  const m = mockFetch(() => json(200, { url: "https://lookaside.fbsbx.com/x", mime_type: "video/mp4", file_size: 99_999 }));
  await assert.rejects(new CloudApiClient(cfg, { fetchFn: m.fn }).downloadMedia("MID", 1000), /excede/);
});
