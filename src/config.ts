import { readFileSync, existsSync } from "node:fs";
import { resolve } from "node:path";
import { STICKER_LIMITS } from "./media/StickerValidator.ts";
import { parseStickerFit, type StickerFit } from "./media/stickerFrame.ts";

/** Carrega um arquivo .env simples (KEY=VALUE) sem sobrescrever variáveis já definidas. */
export function loadDotEnv(path = resolve(process.cwd(), ".env")): void {
  if (!existsSync(path)) return;
  for (const raw of readFileSync(path, "utf8").split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq < 1) continue;
    const key = line.slice(0, eq).trim();
    let value = line.slice(eq + 1).trim();
    if (/^(["']).*\1$/.test(value)) value = value.slice(1, -1);
    if (process.env[key] === undefined) process.env[key] = value;
  }
}

export interface WhatsAppConfig {
  accessToken: string;
  phoneNumberId: string;
  appSecret: string;
  verifyToken: string;
  apiVersion: string;
}

export interface AppConfig {
  port: number;
  dataDir: string;
  maxConcurrentJobs: number;
  retentionHours: number;
  maxSegmentSeconds: number;
  /** Mede SSIM/PSNR de cada figurinha e grava no job (custa CPU/memória). */
  qualityMetrics: boolean;
  /** STICKER_FIT: "encaixe" (padrão, vídeo inteiro com fundo transparente) ou "corte" (backup, preenche o quadro). */
  stickerFit: StickerFit;
  /** STICKER_MAX_KB: tamanho máximo da figurinha animada (padrão 500, teto 1300). */
  stickerMaxBytes: number;
  /** STICKER_MARGIN_PX: margem transparente (guia: 16). Padrão 0 = sem margem. */
  stickerMarginPx: number;
  /** STICKER_STROKE_PX: contorno branco (guia: 8). Padrão 0 = sem contorno. */
  stickerStrokePx: number;
  /** STICKER_MIN_FPS: fps mínimo (guia não oficial: 8). Padrão 6 = comportamento atual. */
  stickerMinFps: number;
  linkAudioToSticker: boolean;
  whatsapp: WhatsAppConfig;
}

function num(name: string, fallback: number): number {
  const v = process.env[name];
  if (v === undefined || v === "") return fallback;
  const n = Number(v);
  if (!Number.isFinite(n)) throw new Error(`Variável ${name} inválida: "${v}"`);
  return n;
}

function bool(name: string, fallback: boolean): boolean {
  const v = process.env[name];
  if (v === undefined || v === "") return fallback;
  return ["1", "true", "yes", "sim", "on"].includes(v.toLowerCase());
}

export function loadConfig(): AppConfig {
  // 10 s é o máximo de uma figurinha animada no WhatsApp (e a duração desejada).
  const maxSegmentSeconds = num("MAX_SEGMENT_SECONDS", STICKER_LIMITS.animatedMaxDurationMs / 1000);
  if (maxSegmentSeconds <= 0 || maxSegmentSeconds * 1000 > STICKER_LIMITS.animatedMaxDurationMs) {
    throw new Error(`MAX_SEGMENT_SECONDS deve estar entre 0 e ${STICKER_LIMITS.animatedMaxDurationMs / 1000} (limite do WhatsApp)`);
  }
  return {
    port: num("PORT", 3000),
    dataDir: resolve(process.env.DATA_DIR ?? "./data"),
    maxConcurrentJobs: Math.max(1, num("MAX_CONCURRENT_JOBS", 2)),
    retentionHours: num("RETENTION_HOURS", 24),
    maxSegmentSeconds,
    qualityMetrics: bool("STICKER_QUALITY_METRICS", false),
    stickerFit: parseStickerFit(process.env.STICKER_FIT),
    stickerMaxBytes: stickerMaxBytes(),
    stickerMarginPx: intInRange("STICKER_MARGIN_PX", 0, 0, 64),
    stickerStrokePx: intInRange("STICKER_STROKE_PX", 0, 0, 16),
    stickerMinFps: intInRange("STICKER_MIN_FPS", 6, 6, 15),
    linkAudioToSticker: bool("LINK_AUDIO_TO_STICKER", true),
    whatsapp: {
      accessToken: process.env.WHATSAPP_ACCESS_TOKEN ?? "",
      phoneNumberId: process.env.WHATSAPP_PHONE_NUMBER_ID ?? "",
      appSecret: process.env.WHATSAPP_APP_SECRET ?? "",
      verifyToken: process.env.WHATSAPP_VERIFY_TOKEN ?? "",
      apiVersion: process.env.WHATSAPP_API_VERSION ?? "v23.0",
    },
  };
}

function intInRange(name: string, fallback: number, min: number, max: number): number {
  const v = num(name, fallback);
  if (!Number.isInteger(v) || v < min || v > max) throw new Error(`${name} deve ser um inteiro entre ${min} e ${max}`);
  return v;
}

function stickerMaxBytes(): number {
  const kb = num("STICKER_MAX_KB", STICKER_LIMITS.animatedMaxBytes / 1024);
  const ceiling = STICKER_LIMITS.animatedMaxBytesCeiling / 1024;
  if (kb < 100 || kb > ceiling) {
    throw new Error(`STICKER_MAX_KB deve estar entre 100 e ${ceiling} (acima de ~1400 KB a figurinha pode não tocar)`);
  }
  return Math.round(kb * 1024);
}

// ---------------- Baileys (integração adicional) ----------------

export interface BaileysConfig {
  /** Únicos grupos onde o bot lê mensagens e envia respostas. */
  groupJids: ReadonlySet<string>;
  /** Comando exigido na legenda do vídeo (padrão ".sfig"). */
  commandPrefix: string;
  /** Aceitar mensagens do próprio número do bot (padrão: não — número dedicado). */
  allowFromMe: boolean;
  /**
   * BAILEYS_SELF_TEST: modo de teste no chat "Mensagem para você" do número
   * conectado (vídeo com o comando → figurinha no mesmo chat). Padrão: desligado.
   */
  selfTest?: boolean;
  /** Pasta da sessão do WhatsApp. Contém credenciais: nunca versionar nem logar. */
  authDir: string;
  /** BAILEYS_SOUND_STICKER: figurinha sonora em mensagem única (padrão: ligado; "0" volta para figurinha + nota de voz). */
  soundSticker?: boolean;
  /**
   * BAILEYS_APPEND_MAX_AGE_S: idade máxima (s) de uma mensagem entregue como
   * `append` (fila offline do servidor) para ainda ser processada. Padrão 600.
   */
  appendMaxAgeSec?: number;
  /** BAILEYS_OFFLINE_DIAG (TEMPORÁRIO): instrumentação da sincronização offline. Padrão: ligado; "0" desliga. */
  offlineDiagnostics?: boolean;
  /**
   * BAILEYS_PAIRING_PHONE: número do bot (só dígitos, com DDI: 5511999998888).
   * Com ele, a conexão usa código de pareamento em vez de QR — útil quando o
   * console (ex.: Discloud) deforma o QR. Ausente = QR.
   */
  pairingPhone?: string;
}

/** JID de grupo: dígitos (ou formato antigo "dono-timestamp") seguidos de @g.us. */
export const GROUP_JID_RE = /^\d{5,}(-\d+)?@g\.us$/;

export function loadBaileysConfig(dataDir: string, opts: { requireGroups?: boolean } = {}): BaileysConfig {
  const raw = (process.env.BAILEYS_GROUP_JIDS ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  const invalid = raw.filter((j) => !GROUP_JID_RE.test(j));
  if (invalid.length) {
    throw new Error(`BAILEYS_GROUP_JIDS contém valores que não são JID de grupo (…@g.us): ${invalid.join(", ")}`);
  }
  if (opts.requireGroups && raw.length === 0) {
    throw new Error("BAILEYS_GROUP_JIDS está vazio. Rode `npm run baileys:groups` para listar os grupos e copie o JID do grupo desejado.");
  }
  const commandPrefix = (process.env.BAILEYS_COMMAND ?? ".sfig").trim();
  if (!commandPrefix || /\s/.test(commandPrefix)) throw new Error("BAILEYS_COMMAND deve ser uma palavra sem espaços (ex.: .sfig)");
  return {
    groupJids: new Set(raw),
    commandPrefix,
    allowFromMe: bool("BAILEYS_ALLOW_FROM_ME", false),
    selfTest: bool("BAILEYS_SELF_TEST", false),
    authDir: resolve(process.env.BAILEYS_AUTH_DIR ?? resolve(dataDir, "baileys-auth")),
    soundSticker: bool("BAILEYS_SOUND_STICKER", true),
    appendMaxAgeSec: appendMaxAge(),
    offlineDiagnostics: bool("BAILEYS_OFFLINE_DIAG", true),
    ...pairingPhone(),
  };
}

function pairingPhone(): { pairingPhone?: string } {
  const raw = (process.env.BAILEYS_PAIRING_PHONE ?? "").trim();
  if (!raw) return {};
  const digits = raw.replace(/\D/g, "");
  if (digits.length < 10 || digits.length > 15) {
    throw new Error("BAILEYS_PAIRING_PHONE deve ser o número do bot com DDI, só dígitos (ex.: 5511999998888)");
  }
  return { pairingPhone: digits };
}

function appendMaxAge(): number {
  const v = num("BAILEYS_APPEND_MAX_AGE_S", 600);
  if (v < 0) throw new Error("BAILEYS_APPEND_MAX_AGE_S não pode ser negativo");
  return v;
}

export function assertWhatsAppConfig(c: WhatsAppConfig, needs: Array<keyof WhatsAppConfig> = ["accessToken", "phoneNumberId", "appSecret", "verifyToken"]): void {
  const missing = needs.filter((k) => !c[k]);
  if (missing.length) throw new Error(`Configuração do WhatsApp incompleta: ${missing.join(", ")}`);
}
