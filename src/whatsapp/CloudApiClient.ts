import { readFile } from "node:fs/promises";
import { basename } from "node:path";
import type { WhatsAppConfig } from "../config.ts";
import type { ChatPort } from "../bot/ChatPort.ts";

/**
 * Cliente mínimo da WhatsApp Cloud API — apenas endpoints públicos e documentados:
 *   POST /{phone-number-id}/media     (upload)
 *   POST /{phone-number-id}/messages  (sticker, audio, text)
 *   GET  /{media-id}                  (URL de download, expira em 5 min)
 *
 * Conversa (texto, reação, leitura, download) vem de ChatPort;
 * aqui ficam só as operações próprias da Cloud API.
 */
export interface WhatsAppMessagingApi extends ChatPort {
  uploadMedia(path: string, mimeType: string): Promise<string>;
  sendSticker(to: string, mediaId: string, opts?: { replyTo?: string }): Promise<string>;
  sendAudio(to: string, mediaId: string, opts?: { voice?: boolean; replyTo?: string }): Promise<string>;
}

export class CloudApiError extends Error {
  readonly status: number;
  readonly code: number | undefined;
  readonly details: unknown;
  constructor(status: number, message: string, code?: number, details?: unknown) {
    super(message);
    this.name = "CloudApiError";
    this.status = status;
    this.code = code;
    this.details = details;
  }
  /** 5xx e limites de taxa da Meta (429, 4, 80007, 130429, 131056) valem retry em operações idempotentes. */
  get retryable(): boolean {
    return this.status >= 500 || this.rateLimited;
  }
  /** Recusa explícita por limite de taxa: a mensagem NÃO foi aceita, repetir é seguro. */
  get rateLimited(): boolean {
    return this.status === 429 || [4, 80007, 130429, 131056].includes(this.code ?? -1);
  }
}

type FetchFn = typeof fetch;

export class CloudApiClient implements WhatsAppMessagingApi {
  private readonly cfg: WhatsAppConfig;
  private readonly fetchFn: FetchFn;
  private readonly maxRetries: number;

  constructor(cfg: WhatsAppConfig, opts: { fetchFn?: FetchFn; maxRetries?: number } = {}) {
    this.cfg = cfg;
    this.fetchFn = opts.fetchFn ?? fetch;
    this.maxRetries = opts.maxRetries ?? 3;
  }

  private get base(): string {
    return `https://graph.facebook.com/${this.cfg.apiVersion}`;
  }

  /**
   * `safeToRepeat=false` (envio de mensagens): só repete quando a Meta recusou
   * explicitamente por limite de taxa; erros de rede/5xx são ambíguos e repetir
   * poderia duplicar a mensagem no chat do usuário.
   */
  private async request<T>(url: string, init: RequestInit, safeToRepeat = true): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      let res: Response;
      try {
        res = await this.fetchFn(url, {
          ...init,
          headers: { Authorization: `Bearer ${this.cfg.accessToken}`, ...(init.headers ?? {}) },
          signal: AbortSignal.timeout(30_000),
        });
      } catch (e) {
        if (safeToRepeat && attempt < this.maxRetries) {
          await backoff(attempt);
          continue;
        }
        throw e;
      }
      const text = await res.text();
      const body = text ? safeJson(text) : {};
      if (res.ok) return body as T;
      const err = (body as any)?.error;
      const apiErr = new CloudApiError(res.status, err?.message ?? `HTTP ${res.status}`, err?.code, err);
      const repeat = safeToRepeat ? apiErr.retryable : apiErr.rateLimited;
      if (repeat && attempt < this.maxRetries) {
        await backoff(attempt);
        continue;
      }
      throw apiErr;
    }
  }

  async uploadMedia(path: string, mimeType: string): Promise<string> {
    const form = new FormData();
    form.append("messaging_product", "whatsapp");
    form.append("type", mimeType);
    form.append("file", new Blob([await readFile(path)], { type: mimeType }), basename(path));
    const out = await this.request<{ id: string }>(`${this.base}/${this.cfg.phoneNumberId}/media`, { method: "POST", body: form });
    return out.id;
  }

  private async send(to: string, payload: Record<string, unknown>, replyTo?: string): Promise<string> {
    const body = {
      messaging_product: "whatsapp",
      recipient_type: "individual",
      to,
      ...(replyTo ? { context: { message_id: replyTo } } : {}),
      ...payload,
    };
    const out = await this.request<{ messages?: Array<{ id: string }> }>(`${this.base}/${this.cfg.phoneNumberId}/messages`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    }, false);
    const id = out.messages?.[0]?.id;
    if (!id) throw new CloudApiError(200, "Resposta da API sem message id", undefined, out);
    return id;
  }

  sendSticker(to: string, mediaId: string, opts: { replyTo?: string } = {}): Promise<string> {
    return this.send(to, { type: "sticker", sticker: { id: mediaId } }, opts.replyTo);
  }

  sendAudio(to: string, mediaId: string, opts: { voice?: boolean; replyTo?: string } = {}): Promise<string> {
    return this.send(to, { type: "audio", audio: { id: mediaId, ...(opts.voice ? { voice: true } : {}) } }, opts.replyTo);
  }

  sendText(to: string, body: string, opts: { replyTo?: string } = {}): Promise<string> {
    return this.send(to, { type: "text", text: { body, preview_url: false } }, opts.replyTo);
  }

  async sendReaction(to: string, messageId: string, emoji: string): Promise<void> {
    await this.send(to, { type: "reaction", reaction: { message_id: messageId, emoji } });
  }

  async markRead(messageId: string): Promise<void> {
    await this.request(`${this.base}/${this.cfg.phoneNumberId}/messages`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ messaging_product: "whatsapp", status: "read", message_id: messageId }),
    });
  }

  async downloadMedia(mediaId: string, maxBytes: number): Promise<{ data: Buffer; mimeType: string }> {
    const meta = await this.request<{ url: string; mime_type: string; file_size?: number }>(`${this.base}/${encodeURIComponent(mediaId)}`, { method: "GET" });
    if (meta.file_size && meta.file_size > maxBytes) throw new CloudApiError(413, `Mídia com ${meta.file_size} bytes excede ${maxBytes}`);
    const url = new URL(meta.url);
    // Só envia o token para hosts da Meta.
    if (!/(^|\.)(fbsbx\.com|facebook\.com|whatsapp\.net|fbcdn\.net)$/.test(url.hostname)) {
      throw new CloudApiError(400, `Host de mídia inesperado: ${url.hostname}`);
    }
    const res = await this.fetchFn(url, { headers: { Authorization: `Bearer ${this.cfg.accessToken}` }, signal: AbortSignal.timeout(60_000) });
    if (!res.ok) throw new CloudApiError(res.status, `Falha ao baixar mídia: HTTP ${res.status}`);
    const data = Buffer.from(await res.arrayBuffer());
    if (data.length > maxBytes) throw new CloudApiError(413, `Mídia excede ${maxBytes} bytes`);
    return { data, mimeType: meta.mime_type };
  }
}

function safeJson(t: string): unknown {
  try {
    return JSON.parse(t);
  } catch {
    return { raw: t };
  }
}

function backoff(attempt: number): Promise<void> {
  const ms = Math.min(8000, 500 * 2 ** attempt) + Math.random() * 250;
  return new Promise((r) => setTimeout(r, ms));
}
