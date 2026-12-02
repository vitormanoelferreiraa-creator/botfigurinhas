/**
 * Operações de conversa que o StickerBot precisa, independentes do canal.
 * Implementações: CloudApiClient (Cloud API) e, futuramente, o adaptador Baileys.
 * O envio de figurinha/áudio NÃO está aqui: é responsabilidade dos
 * SoundStickerDeliveryProvider.
 */
export interface ChatPort {
  sendText(chatId: string, body: string, opts?: { replyTo?: string }): Promise<string>;
  sendReaction(chatId: string, messageId: string, emoji: string): Promise<void>;
  markRead(messageId: string): Promise<void>;
  /** `mediaRef` é a referência opaca recebida no InboundEvent do mesmo canal. */
  downloadMedia(mediaRef: string, maxBytes: number): Promise<{ data: Buffer; mimeType: string }>;
}
