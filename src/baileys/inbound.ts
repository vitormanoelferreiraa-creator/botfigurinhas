import { getContentType, isJidGroup, normalizeMessageContent, type WAMessage, type WAMessageKey } from "baileys";
import type { MessageEvent } from "../bot/events.ts";

export interface InboundFilter {
  /** JIDs de grupo (…@g.us) autorizados. Qualquer outra conversa é descartada. */
  allowedGroups: ReadonlySet<string>;
  /** Aceitar, NOS GRUPOS, mensagens enviadas pelo próprio número do bot (BAILEYS_ALLOW_FROM_ME). */
  allowFromMe: boolean;
  /**
   * Modo de teste (BAILEYS_SELF_TEST): reconhece o chat do número conectado
   * consigo mesmo. Ausente = nenhum chat próprio é aceito.
   */
  selfChat?: { isSelfChat(jid: string): boolean; selfJid(): string | undefined };
  /** true para ids de mensagens que o PRÓPRIO BOT enviou (proteção contra eco/loop). */
  isOwnEcho?: (messageId: string) => boolean;
}

export type RejectReason = "not-notify" | "chat-not-allowed" | "from-me" | "own-echo" | "no-id" | "no-content" | "system-message";

export type InboundResult = { ok: true; event: MessageEvent } | { ok: false; reason: RejectReason };

/** Mensagens de protocolo/sistema que nunca devem virar evento. */
const SYSTEM_TYPES = new Set(["protocolMessage", "senderKeyDistributionMessage", "reactionMessage", "messageContextInfo", "pollUpdateMessage"]);

/** Converte number ou Long (protobuf) em number. */
export function toNumber(v: unknown): number | undefined {
  if (typeof v === "number") return v;
  if (v && typeof (v as { toNumber?: () => number }).toNumber === "function") return (v as { toNumber: () => number }).toNumber();
  return undefined;
}

const reject = (reason: RejectReason): InboundResult => ({ ok: false, reason });

/**
 * Converte uma mensagem do Baileys (`messages.upsert`) em evento neutro.
 *
 * ORDEM DAS VERIFICAÇÕES (importa):
 *  1. só `notify` (mensagens novas; ignora histórico ao reconectar e os
 *     ecos `append` do que o próprio bot envia);
 *  2. conversa autorizada — grupo da lista ou, no modo de teste, o chat do
 *     número consigo mesmo — antes de ler qualquer conteúdo da mensagem;
 *  3. mensagens do próprio número: nos grupos só com allowFromMe; no chat
 *     próprio só elas existem;
 *  4. eco de mensagem enviada pelo bot é descartado (nunca reprocessa a si mesmo);
 *  5. só então o conteúdo é inspecionado.
 */
export function toInboundEvent(msg: WAMessage, upsertType: string, filter: InboundFilter): InboundResult {
  if (upsertType !== "notify") return reject("not-notify");

  const key = (msg.key ?? {}) as WAMessageKey;
  const chatId = key.remoteJid ?? "";
  const selfChat = !!chatId && !!filter.selfChat?.isSelfChat(chatId);
  if (selfChat) {
    // No chat próprio só o dono escreve; qualquer outra coisa é inesperada.
    if (!key.fromMe) return reject("chat-not-allowed");
  } else {
    if (!chatId || !isJidGroup(chatId) || !filter.allowedGroups.has(chatId)) return reject("chat-not-allowed");
    if (key.fromMe && !filter.allowFromMe) return reject("from-me");
  }
  const messageId = key.id;
  if (!messageId) return reject("no-id");
  if (key.fromMe && filter.isOwnEcho?.(messageId)) return reject("own-echo");

  // Em grupos o remetente é o participant; na v7 ele pode vir como LID (@lid),
  // e participantAlt traz o JID de telefone quando disponível. Mensagem do
  // próprio número: o JID de telefone do número conectado.
  const from = key.participantAlt || key.participant || (key.fromMe ? (filter.selfChat?.selfJid() ?? "self") : "");
  const content = normalizeMessageContent(msg.message);
  if (!from || !content) return reject("no-content");
  const base = { from, chatId, messageId };

  const video = content.videoMessage;
  if (video) {
    return {
      ok: true,
      event: { kind: "video", ...base, mediaId: messageId, mimeType: video.mimetype ?? "video/mp4", caption: video.caption ?? undefined, fileSize: toNumber(video.fileLength) },
    };
  }
  const doc = content.documentMessage;
  if (doc && /^(video\/|image\/gif)/.test(doc.mimetype ?? "")) {
    return {
      ok: true,
      event: { kind: "video", ...base, mediaId: messageId, mimeType: doc.mimetype!, caption: doc.caption ?? undefined, fileSize: toNumber(doc.fileLength) },
    };
  }
  const body = content.conversation ?? content.extendedTextMessage?.text;
  if (typeof body === "string") return { ok: true, event: { kind: "text", ...base, body } };

  const type = getContentType(content);
  if (!type || SYSTEM_TYPES.has(type)) return reject("system-message");
  return { ok: true, event: { kind: "other", ...base, type } };
}
