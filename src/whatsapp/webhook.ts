import { createHmac, timingSafeEqual } from "node:crypto";
import type { InboundEvent } from "../bot/events.ts";

export type { InboundEvent };

/** Valida X-Hub-Signature-256 (HMAC-SHA256 do corpo bruto com o App Secret). */
export function verifySignature(rawBody: Buffer, header: string | undefined, appSecret: string): boolean {
  if (!header || !appSecret) return false;
  const [algo, sig] = header.split("=", 2);
  if (algo !== "sha256" || !sig || !/^[0-9a-f]{64}$/i.test(sig)) return false;
  const expected = createHmac("sha256", appSecret).update(rawBody).digest();
  const given = Buffer.from(sig, "hex");
  return given.length === expected.length && timingSafeEqual(given, expected);
}

/**
 * Converte o payload do webhook da Cloud API numa lista de eventos neutros.
 * Na Cloud API toda conversa é 1:1, então `chatId` fica ausente (= `from`).
 */
export function parseWebhook(payload: unknown): InboundEvent[] {
  const events: InboundEvent[] = [];
  const p = payload as any;
  if (p?.object !== "whatsapp_business_account") return events;
  for (const entry of p.entry ?? []) {
    for (const change of entry.changes ?? []) {
      if (change.field !== "messages") continue;
      const v = change.value ?? {};
      for (const m of v.messages ?? []) {
        const from = String(m.from ?? "");
        const messageId = String(m.id ?? "");
        if (!from || !messageId) continue;
        if (m.type === "video" && m.video?.id) {
          events.push({ kind: "video", from, messageId, mediaId: m.video.id, mimeType: m.video.mime_type ?? "video/mp4", caption: m.video.caption });
        } else if (m.type === "document" && m.document?.id && /^(video\/|image\/gif)/.test(m.document.mime_type ?? "")) {
          events.push({ kind: "video", from, messageId, mediaId: m.document.id, mimeType: m.document.mime_type, caption: m.document.caption });
        } else if (m.type === "text" && typeof m.text?.body === "string") {
          events.push({ kind: "text", from, messageId, body: m.text.body });
        } else {
          events.push({ kind: "other", from, messageId, type: String(m.type) });
        }
      }
      for (const s of v.statuses ?? []) {
        events.push({
          kind: "status",
          messageId: String(s.id),
          status: String(s.status),
          recipient: String(s.recipient_id ?? ""),
          timestamp: String(s.timestamp ?? ""),
          error: s.errors?.[0] ? `${s.errors[0].code}: ${s.errors[0].title ?? s.errors[0].message ?? ""}` : undefined,
        });
      }
    }
  }
  return events;
}
