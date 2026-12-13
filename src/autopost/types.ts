/**
 * Portas do módulo de figurinhas automáticas. O módulo não conhece o Baileys:
 * recebe referências de figurinhas já prontas (capturadas por um adaptador do
 * canal) e as publica por um `StickerPublisher`.
 */

/**
 * Referência a uma figurinha que já está nos servidores do WhatsApp. Não é o
 * arquivo: são só os dados da mensagem (link, chave e, na sonora, o áudio),
 * cerca de 1 KB. Reenviar não baixa nem sobe mídia.
 */
export interface StickerRef {
  /** Impressão digital da figurinha (fileSha256 em base64): evita duplicatas. */
  id: string;
  /** Tem som (figurinha sonora)? */
  sound: boolean;
  animated: boolean;
  /** StickerMessage bruto (protobuf), sem miniatura nem contexto. */
  raw: Buffer;
}

export interface LibraryItem extends StickerRef {
  /** Conversa onde foi vista (só para diagnóstico). */
  chat: string;
  /** Quando foi vista pela última vez (ms). Recapturar renova a referência. */
  addedAt: number;
  /** Último envio automático (ms). */
  postedAt?: number;
  /** Envios que falharam seguidos. */
  fails: number;
}

/** Onde o adaptador do canal guarda as figurinhas vistas e o agendador busca. */
export interface StickerSink {
  add(ref: StickerRef, chat: string): void;
}

/** Envia uma figurinha já pronta para uma conversa. Devolve o id da mensagem. */
export interface StickerPublisher {
  publish(chatId: string, sticker: StickerPayload): Promise<string>;
  /** Mensagem de texto (aviso antes de cada ciclo). Opcional. */
  announce?(chatId: string, text: string): Promise<string>;
}

/** O que o canal envia: referência já no servidor (reenvio) ou WebP em memória (upload). */
export type StickerPayload =
  | { type: "ref"; ref: StickerRef }
  | { type: "webp"; data: Buffer; animated: boolean };

/**
 * Figurinha que pode sair no ciclo. `load()` só é chamado na hora do envio:
 * o que vem de fora é baixado nesse momento, fica só na memória e é
 * descartado depois do envio.
 */
export interface Candidate {
  /** Id único entre as fontes (ex.: "grupo:<sha>", "telegram:<id>"). */
  key: string;
  sound: boolean;
  source: string;
  /** Carregar custa CPU (ex.: vídeo convertido pelo ffmpeg): limitado por ciclo. */
  heavy?: boolean;
  load(): Promise<StickerPayload>;
  markPosted(): void;
  markFailed(): void;
}

/** Fonte de figurinhas para os ciclos (acervo do grupo, Telegram…). */
export interface CandidateSource {
  readonly name: string;
  /** Figurinhas que podem sair agora (já respeitando a regra de repetição). Nunca lança erro. */
  candidates(repeatDays: number): Promise<Candidate[]>;
}
