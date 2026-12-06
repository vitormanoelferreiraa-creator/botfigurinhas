/**
 * Contratos (portas) do módulo de música. As implementações concretas
 * (Openverse, YouTube, biblioteca local, links diretos, Baileys) ficam fora
 * daqui e são injetadas.
 */
import type { License } from "./licensePolicy.ts";
import type { Version } from "./TrackMatcher.ts";

/** O que a pessoa pediu, já interpretado. */
export interface TrackIdentity {
  title: string;
  artist?: string;
  durationSec?: number;
  /** Artistas convidados citados no pedido ("feat."). */
  featuring?: string[];
  /** Versões pedidas (ao vivo, remix...). Vazio = original. */
  versions?: Version[];
}

/** Uma tentativa de busca (ver searchPlan.ts). */
export interface SearchAttempt {
  /** Texto completo do pedido (sem participação/versão). */
  text: string;
  /** Busca por campo, quando a fonte permite. */
  title?: string;
  artist?: string;
  /** Nome curto para o log. */
  label: string;
}

/** Faixa encontrada numa fonte. */
export interface AudioCandidate {
  /** Id da fonte (ex.: "openverse", "youtube", "local", "direct"). */
  sourceId: string;
  /** Chave única da faixa na fonte. */
  key: string;
  title: string;
  artist: string;
  durationSec?: number;
  /** A fonte permite baixar; quando ausente, a política decide. */
  downloadAllowed?: boolean;
  /** Licença lida da fonte; ausente ou "unknown" quando não informada. */
  license?: License | "unknown";
  /** Página pública da faixa (créditos). */
  shareUrl?: string;
  /** URL direta de origem/mídia quando usada pelo adaptador. */
  sourceUrl?: string;
  /** Acervo de origem dentro do catálogo (Openverse: "jamendo", "wikimedia_audio"). */
  origin?: string;
  /** Arquivo a baixar, quando a busca já o informa (Openverse). */
  fileUrl?: string;
  /** Tags/descrição da fonte (peso baixo: só para reconhecer versões). */
  tags?: string[];
}

/** Arquivo de áudio baixado. */
export interface AudioFile {
  path: string;
  mimetype: string;
  bytes: number;
}

/** Fonte de áudio (com ou sem restrição prévia na porta). */
export interface AudioSource {
  readonly id: string;
  /** false = fonte desligada (sem chave/sem pasta); é pulada sem erro. */
  available(): boolean;
  /**
   * true = a busca muda conforme a tentativa (título/artista por campo) e
   * vale fazer várias. false/ausente = uma busca já cobre tudo (biblioteca local).
   */
  readonly multiAttempt?: boolean;
  /** `signal` = cancelamento do pedido inteiro. */
  find(attempt: SearchAttempt, signal?: AbortSignal): Promise<AudioCandidate[]>;
  fetch(candidate: AudioCandidate, destDir: string, maxBytes: number, signal?: AbortSignal): Promise<AudioFile>;
}

/** Alias compatível para fontes com contrato estrito de autorização. */
export interface AuthorizedAudioSource extends AudioSource {}

/** Operações de conversa que o MusicBot usa (o BaileysChat atende). */
export interface MusicChatPort {
  sendText(chatId: string, body: string, opts?: { replyTo?: string }): Promise<string>;
  sendReaction(chatId: string, messageId: string, emoji: string): Promise<void>;
  markRead(messageId: string): Promise<void>;
  sendAudio(chatId: string, path: string, opts: { mimetype: string; replyTo?: string; seconds?: number }): Promise<string>;
}

/** Áudio validado (assinatura + ffprobe) e pronto para enviar. */
export interface PreparedAudio extends AudioFile {
  /** Duração medida pelo ffprobe. */
  durationSec: number;
  /** true = foi convertido para MP3. */
  converted: boolean;
}

/** Valida o arquivo baixado e, se preciso e permitido, converte. Lança MusicError. */
export interface AudioPreparer {
  prepare(
    file: AudioFile,
    license: License | "unknown" | undefined,
    workDir: string,
    signal?: AbortSignal,
  ): Promise<PreparedAudio>;
}

/** Áudio obtido: resultado de sucesso. Qualquer outra situação é um MusicError. */
export interface ObtainedAudio {
  candidate: AudioCandidate;
  file: PreparedAudio;
}