/**
 * Modelo de domínio do Sticker AI.
 * Animação e áudio têm metadados SEPARADOS, ambos vinculados ao mesmo ProcessingJob.
 */

export type JobStatus =
  | "received"
  | "downloading"
  | "processing"
  | "delivering"
  | "delivered"
  | "failed"
  /** Cancelado antes do envio: chegou a versão HD do mesmo vídeo. */
  | "superseded";

/** Trecho sincronizado usado tanto pela animação quanto pelo áudio (mesmo início e duração). */
export interface SegmentSelection {
  startSec: number;
  durationSec: number;
  sourceDurationSec: number;
  /** "auto" = início do vídeo; "user" = escolhido pela legenda. */
  origin: "auto" | "user";
  /**
   * Presente só quando o trecho ficou MENOR que o selecionado por causa do
   * limite de tamanho do formato (registrado no job e no relatório de teste).
   */
  limitedBy?: { reason: "size"; requestedDurationSec: number };
}

/** Uma tentativa de codificação WebP (para auditoria e logs). */
export interface EncodeAttemptRecord {
  fps: number;
  quality: number;
  sizeBytes: number;
  ms: number;
}

/** Como a animação foi codificada: parâmetros, tentativas e custo. */
export interface EncodeReport {
  codec: "libwebp_anim";
  filters: string;
  compressionLevel: number;
  preset: string;
  attempts: EncodeAttemptRecord[];
  totalMs: number;
  source: { width: number; height: number; fps: number } | null;
  /** Limite de tamanho usado nesta codificação (STICKER_MAX_KB). */
  maxBytes?: number;
}

/** Métricas objetivas contra o vídeo original (mesmo trecho, enquadramento e escala). */
export interface QualityMetrics {
  /** Mesmos instantes de tempo que os quadros da figurinha (qualidade de imagem). */
  ssim: number;
  psnr: number;
  /** Contra o original no fps de origem: penaliza quadros descartados (fluidez). */
  ssimTemporal: number;
  psnrTemporal: number;
  ms: number;
}

export interface AnimationMetadata {
  path: string;
  mimeType: "image/webp";
  sizeBytes: number;
  width: number;
  height: number;
  animated: boolean;
  frameCount: number;
  durationMs: number;
  fps: number;
  quality: number;
  sha256: string;
  encoder?: EncodeReport;
  metrics?: QualityMetrics;
}

export interface AudioMetadata {
  path: string;
  mimeType: "audio/ogg";
  codec: "opus";
  channels: number;
  sampleRate: number;
  bitrateKbps: number;
  sizeBytes: number;
  durationMs: number;
  /** Pico em dBFS do trecho original (antes da normalização). */
  peakDb: number | null;
  /** true quando o trecho é praticamente silêncio. */
  silent: boolean;
  sha256: string;
}

/** Os dois componentes prontos para compor uma figurinha sonora. */
export interface SoundStickerPackage {
  jobId: string;
  segment: SegmentSelection;
  animation: AnimationMetadata;
  /** null quando o vídeo não tem trilha de áudio. */
  audio: AudioMetadata | null;
}

export type DeliveryMode = "native_sound_sticker" | "sticker_plus_voice_note" | "sticker_only";

export interface SentMessageRef {
  kind: "sticker" | "audio" | "native_sound_sticker";
  /** ID devolvido pelo canal. Significa ACEITE — não comprova entrega. */
  messageId: string;
  /** ID da mídia enviada, quando o canal usa upload prévio (Cloud API). */
  mediaId?: string;
  /** Atualizado pelos webhooks de status (sent/delivered/read/failed). */
  status?: string;
  statusAt?: string;
  statusError?: string;
}

export interface DeliveryResult {
  providerId: string;
  mode: DeliveryMode;
  messages: SentMessageRef[];
}

export interface ProcessingJob {
  id: string;
  createdAt: string;
  updatedAt: string;
  status: JobStatus;
  source: {
    /** "whatsapp" = Cloud API; "baileys" = integração adicional via Baileys. */
    channel: "whatsapp" | "baileys" | "local";
    from: string;
    /** Conversa onde o pedido chegou (grupo ou 1:1). */
    chatId?: string;
    inboundMessageId?: string;
    mediaId?: string;
    mimeType?: string;
    caption?: string;
    path?: string;
    sizeBytes?: number;
  };
  segment?: SegmentSelection;
  animation?: AnimationMetadata;
  audio?: AudioMetadata | null;
  delivery?: DeliveryResult;
  error?: { code: string; message: string };
  history: Array<{ at: string; status: JobStatus; note?: string }>;
}

/** Erro com código estável e mensagem amigável para o usuário final. */
export class StickerError extends Error {
  readonly code: string;
  readonly userMessage: string;
  constructor(code: string, message: string, userMessage?: string) {
    super(message);
    this.name = "StickerError";
    this.code = code;
    this.userMessage = userMessage ?? "Não consegui criar sua figurinha. Tente outro vídeo. 😕";
  }
}
