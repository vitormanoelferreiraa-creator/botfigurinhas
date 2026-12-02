/**
 * Eventos de entrada neutros, independentes do canal (Cloud API, Baileys...).
 * Cada adaptador de canal converte suas mensagens para este formato.
 */
export type InboundEvent =
  | {
      kind: "video";
      /** Quem enviou a mensagem. */
      from: string;
      /** Conversa onde responder. Ausente = conversa 1:1 com `from`. */
      chatId?: string;
      messageId: string;
      /** Referência opaca da mídia, entendida apenas pelo ChatPort do mesmo canal. */
      mediaId: string;
      mimeType: string;
      caption?: string;
      fileSize?: number;
    }
  | { kind: "text"; from: string; chatId?: string; messageId: string; body: string }
  | { kind: "other"; from: string; chatId?: string; messageId: string; type: string }
  | { kind: "status"; messageId: string; status: string; recipient: string; timestamp: string; error?: string };

export type MessageEvent = Exclude<InboundEvent, { kind: "status" }>;

/** Conversa onde o bot deve responder a um evento. */
export function replyChat(e: MessageEvent): string {
  return e.chatId ?? e.from;
}
