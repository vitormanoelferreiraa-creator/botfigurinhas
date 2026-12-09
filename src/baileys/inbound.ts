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
  /**
   * Idade máxima (s) de uma mensagem `append` para ser processada
   * (BAILEYS_APPEND_MAX_AGE_S). Ausente = DEFAULT_APPEND_MAX_AGE_SEC.
   */
  appendMaxAgeSec?: number;
  /** Relógio em ms (injetável nos testes). Padrão: Date.now. */
  now?: () => number;
}

/** Padrão de BAILEYS_APPEND_MAX_AGE_S (10 min). */
export const DEFAULT_APPEND_MAX_AGE_SEC = 600;
/** Tolerância para relógio adiantado do remetente/servidor. */
const MAX_CLOCK_SKEW_SEC = 60;

export type RejectReason =
  | "unknown-upsert"
  | "stale-append"
  | "chat-not-allowed" | "from-me" | "own-echo" | "no-id" | "no-content" | "system-message";

export type InboundResult = { ok: true; event: MessageEvent } | { ok: false; reason: RejectReason };

/** proto.MessageAssociation.AssociationType: HD_VIDEO_DUAL_UPLOAD (5) e HEVC_VIDEO_DUAL_UPLOAD (19). */
const HD_VIDEO_ASSOCIATIONS = new Set([5, 19]);

/**
 * Id da mensagem normal quando `msg` é a cópia HD dela. Ao enviar vídeo em HD,
 * o WhatsApp manda a versão normal e depois a HD como `associatedChildMessage`
 * apontando para a normal (`messageAssociation.parentMessageKey`).
 */
export function hdParentId(msg: WAMessage): string | undefined {
  // A marcação pode vir dentro do envelope associatedChildMessage ou direto
  // na mensagem (visto no chat próprio): procura nos dois lugares.
  const child = msg.message?.associatedChildMessage?.message;
  for (const assoc of [child?.messageContextInfo?.messageAssociation, msg.message?.messageContextInfo?.messageAssociation]) {
    const type = assoc?.associationType;
    const parent = assoc?.parentMessageKey?.id;
    if (typeof type === "number" && HD_VIDEO_ASSOCIATIONS.has(type) && parent) return parent;
  }
  return undefined;
}

/** Mensagens de protocolo/sistema que nunca devem virar evento. */
const SYSTEM_TYPES = new Set(["protocolMessage", "senderKeyDistributionMessage", "reactionMessage", "messageContextInfo", "pollUpdateMessage"]);

/** Converte number ou Long (protobuf) em number. */
export function toNumber(v: unknown): number | undefined {
  if (typeof v === "number") return v;
  if (v && typeof (v as { toNumber?: () => number }).toNumber === "function") return (v as { toNumber: () => number }).toNumber();
  return undefined;
}

const reject = (reason: RejectReason): InboundResult => ({ ok: false, reason });

/** Idade da mensagem em segundos (negativa = timestamp no futuro); undefined sem timestamp válido. */
export function messageAgeSec(msg: WAMessage, nowMs: number = Date.now()): number | undefined {
  const ts = toNumber(msg.messageTimestamp);
  if (ts === undefined || !Number.isFinite(ts) || ts <= 0) return undefined;
  return nowMs / 1000 - ts;
}

/**
 * Converte uma mensagem do Baileys (`messages.upsert`) em evento neutro.
 *
 * ORDEM DAS VERIFICAÇÕES (importa):
 *  1. tipo do upsert: `notify` (tempo real) ou `append` RECENTE. No Baileys 7
 *     uma mensagem recebida vira `append` quando o servidor a entrega pela
 *     fila offline (`node.attrs.offline`, messages-recv.js) — inclusive
 *     mensagens novas, enviadas pelo celular do próprio número. `append` sem
 *     timestamp, antigo ou no futuro é descartado (`stale-append`); qualquer
 *     outro tipo vira `unknown-upsert`. Ecos `append` do que o próprio bot
 *     envia continuam barrados pelos passos 3 e 4;
 *  2. conversa autorizada — grupo da lista ou, no modo de teste, o chat do
 *     número consigo mesmo — antes de ler qualquer conteúdo da mensagem;
 *  3. mensagens do próprio número: nos grupos só com allowFromMe; no chat
 *     próprio só elas existem;
 *  4. eco de mensagem enviada pelo bot é descartado (nunca reprocessa a si mesmo);
 *  5. só então o conteúdo é inspecionado.
 */
export function toInboundEvent(msg: WAMessage, upsertType: string, filter: InboundFilter): InboundResult {
  if (upsertType === "append") {
    const age = messageAgeSec(msg, (filter.now ?? Date.now)());
    const maxAge = filter.appendMaxAgeSec ?? DEFAULT_APPEND_MAX_AGE_SEC;
    if (age === undefined || age > maxAge || age < -MAX_CLOCK_SKEW_SEC) return reject("stale-append");
  } else if (upsertType !== "notify") {
    return reject("unknown-upsert");
  }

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
    const hdOf = hdParentId(msg);
    return {
      ok: true,
      event: {
        kind: "video", ...base, mediaId: messageId, mimeType: video.mimetype ?? "video/mp4", caption: video.caption ?? undefined, fileSize: toNumber(video.fileLength),
        ...(hdOf ? { hdOf } : {}),
        ...(video.seconds ? { durationSec: video.seconds } : {}),
        ...(video.width && video.height ? { width: video.width, height: video.height } : {}),
      },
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
