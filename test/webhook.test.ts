import { test } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { parseWebhook, verifySignature } from "../src/whatsapp/webhook.ts";

const secret = "s3cr3t";
const sign = (b: Buffer) => "sha256=" + createHmac("sha256", secret).update(b).digest("hex");

test("assinatura: aceita a correta e rejeita o resto", () => {
  const body = Buffer.from('{"a":1}');
  assert.equal(verifySignature(body, sign(body), secret), true);
  assert.equal(verifySignature(Buffer.from('{"a":2}'), sign(body), secret), false);
  assert.equal(verifySignature(body, undefined, secret), false);
  assert.equal(verifySignature(body, "sha1=abc", secret), false);
  assert.equal(verifySignature(body, "sha256=zz", secret), false);
  assert.equal(verifySignature(body, sign(body), ""), false);
});

const wrap = (value: unknown) => ({ object: "whatsapp_business_account", entry: [{ id: "1", changes: [{ field: "messages", value }] }] });

test("parse: vídeo, GIF como documento, texto, outros e status", () => {
  const events = parseWebhook(
    wrap({
      messages: [
        { from: "55", id: "m1", type: "video", video: { id: "v1", mime_type: "video/mp4", caption: "2-5" } },
        { from: "55", id: "m2", type: "document", document: { id: "d1", mime_type: "video/quicktime" } },
        { from: "55", id: "m3", type: "document", document: { id: "d2", mime_type: "application/pdf" } },
        { from: "55", id: "m4", type: "text", text: { body: "oi" } },
        { from: "55", id: "m5", type: "image", image: { id: "i1" } },
      ],
      statuses: [{ id: "wamid.x", status: "failed", recipient_id: "55", timestamp: "1700000000", errors: [{ code: 131053, title: "Media upload error" }] }],
    }),
  );
  assert.deepEqual(events.map((e) => e.kind), ["video", "video", "other", "text", "other", "status"]);
  assert.deepEqual(events[0], { kind: "video", from: "55", messageId: "m1", mediaId: "v1", mimeType: "video/mp4", caption: "2-5" });
  const st = events[5];
  assert.ok(st?.kind === "status");
  assert.equal(st.error, "131053: Media upload error");
});

test("parse: ignora payloads de outros objetos", () => {
  assert.deepEqual(parseWebhook({ object: "page", entry: [] }), []);
  assert.deepEqual(parseWebhook(null), []);
});
