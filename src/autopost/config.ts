import { join } from "node:path";
import { STICKER_LIMITS } from "../media/StickerValidator.ts";
import { parsePackName } from "./telegram/TelegramClient.ts";

/**
 * off: desligado (padrão). collect: só guarda as figurinhas vistas no grupo,
 * sem enviar nada (para formar o acervo antes). on: guarda e envia.
 */
export type AutoPostMode = "off" | "collect" | "on";

export interface AutoPostConfig {
  mode: AutoPostMode;
  /** Intervalo entre ciclos, alinhado à meia-noite local (padrão 240 min = 4 h). */
  intervalMin: number;
  /** Figurinhas por ciclo (padrão 30). */
  perCycle: number;
  /** Intervalo sorteado entre uma figurinha e a próxima, em segundos (padrão 30–60). Nunca em rajada. */
  gapMinSec: number;
  gapMaxSec: number;
  /** Fração com som em cada ciclo (0–1, padrão 0,5). Falta de um tipo é completada com o outro. */
  soundShare: number;
  /** Uma figurinha só volta depois de N dias (padrão 30). */
  repeatDays: number;
  /** Referências mais velhas que isto são descartadas (a mídia some dos servidores do WhatsApp). */
  maxAgeDays: number;
  /** Horário de silêncio local [início, fim) em horas. Padrão 0–7. Início = fim desliga. */
  quietStartHour: number;
  quietEndHour: number;
  /** Fuso local em minutos em relação ao UTC (padrão -180, Brasília). */
  tzOffsetMin: number;
  /** Limite de referências guardadas (padrão 1500, ~1,5 MB). */
  maxItems: number;
  /** Conversas de destino. Vazio = todos os grupos autorizados. */
  targets: string[];
  /**
   * Aviso enviado no grupo antes da primeira figurinha de cada ciclo.
   * `{n}` vira a quantidade e `{min}` os minutos estimados. undefined = sem aviso.
   */
  announceText: string | undefined;
  /** Roda um ciclo N s depois de subir, ignorando o horário de silêncio (teste). 0 = não. */
  runOnStartSec: number;
  /** Arquivo das referências (não guarda figurinhas, só os dados das mensagens). */
  libraryPath: string;
  /** Telegram (figurinhas sem som): token do bot (@BotFather). Segredo: nunca vai para o log. */
  telegramToken: string | undefined;
  /** Pacotes do Telegram (nome ou link t.me/addstickers/…). Vazio = fonte desligada. */
  telegramPacks: string[];
  /**
   * Máximo de figurinhas de VÍDEO do Telegram por ciclo (padrão 15). Cada uma
   * é convertida em WebP animado na hora do envio. 0 = só estáticas.
   */
  telegramVideoPerCycle: number;
  /** Limite do WebP animado convertido (o mesmo STICKER_MAX_KB do bot; padrão 500 KB). */
  animatedMaxBytes: number;
  /** Registro do que já saiu do Telegram (só ids e datas). */
  telegramPostedPath: string;
}

/** Aviso padrão antes de cada ciclo (AUTOPOST_ANNOUNCE muda; "off" desliga). */
export const DEFAULT_ANNOUNCE = "🎉 Hora das figurinhas automáticas! Vou mandar {n} figurinhas nos próximos ~{min} minutos.";

type Env = Record<string, string | undefined>;

function num(env: Env, name: string, fallback: number, min: number, max: number): number {
  const raw = env[name]?.trim();
  if (!raw) return fallback;
  const v = Number(raw.replace(",", "."));
  if (!Number.isFinite(v) || v < min || v > max) throw new Error(`${name} deve ser um número entre ${min} e ${max}`);
  return v;
}

function quietHours(env: Env): [number, number] {
  const raw = (env.AUTOPOST_QUIET_HOURS ?? "0-7").trim();
  if (!raw || raw === "0") return [0, 0];
  const m = /^(\d{1,2})\s*-\s*(\d{1,2})$/.exec(raw);
  const a = m ? Number(m[1]) : NaN;
  const b = m ? Number(m[2]) : NaN;
  if (!(a >= 0 && a <= 23 && b >= 0 && b <= 24)) throw new Error("AUTOPOST_QUIET_HOURS deve ser no formato início-fim em horas (ex.: 0-7)");
  return [a, b];
}

/**
 * Lista numa variável só: array JSON (["a","b"]) ou itens separados por
 * vírgula, ponto e vírgula, espaço ou quebra de linha.
 */
export function splitList(raw: string, name: string): string[] {
  const s = raw.trim();
  if (s.startsWith("[")) {
    let arr: unknown;
    try {
      arr = JSON.parse(s);
    } catch {
      throw new Error(`${name}: array inválido (use ["pacote1","pacote2"] ou separe por vírgula)`);
    }
    if (!Array.isArray(arr) || arr.some((x) => typeof x !== "string")) throw new Error(`${name}: o array deve ter só textos`);
    return (arr as string[]).map((x) => x.trim()).filter(Boolean);
  }
  return s.split(/[\s,;]+/).filter(Boolean);
}

export function loadAutoPostConfig(dataDir: string, env: Env = process.env): AutoPostConfig {
  const rawMode = (env.AUTOPOST_MODE ?? "off").trim().toLowerCase();
  if (rawMode !== "off" && rawMode !== "collect" && rawMode !== "on") throw new Error("AUTOPOST_MODE deve ser off, collect ou on");
  const [quietStartHour, quietEndHour] = quietHours(env);
  const packsRaw = splitList(env.AUTOPOST_TELEGRAM_PACKS ?? "", "AUTOPOST_TELEGRAM_PACKS");
  const telegramPacks = packsRaw.map((x) => parsePackName(x));
  const badPack = packsRaw.filter((_, i) => !telegramPacks[i]);
  if (badPack.length) throw new Error(`AUTOPOST_TELEGRAM_PACKS tem nomes inválidos: ${badPack.join(", ")}`);
  const telegramToken = env.TELEGRAM_BOT_TOKEN?.trim() || undefined;
  const gapMinSec = num(env, "AUTOPOST_GAP_MIN_S", 30, 5, 3600);
  const gapMaxSec = num(env, "AUTOPOST_GAP_MAX_S", 60, 5, 3600);
  if (gapMaxSec < gapMinSec) throw new Error("AUTOPOST_GAP_MAX_S deve ser maior ou igual a AUTOPOST_GAP_MIN_S");
  const announceRaw = env.AUTOPOST_ANNOUNCE?.trim();
  const announceText = announceRaw === undefined || announceRaw === "" ? DEFAULT_ANNOUNCE : /^(off|0|não|nao)$/i.test(announceRaw) ? undefined : announceRaw.replace(/\\n/g, "\n");
  const targets = (env.AUTOPOST_TARGETS ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  return {
    mode: rawMode,
    intervalMin: num(env, "AUTOPOST_INTERVAL_MIN", 240, 10, 24 * 60),
    perCycle: Math.round(num(env, "AUTOPOST_PER_CYCLE", 30, 1, 100)),
    gapMinSec,
    gapMaxSec,
    soundShare: num(env, "AUTOPOST_SOUND_SHARE", 0.5, 0, 1),
    repeatDays: num(env, "AUTOPOST_REPEAT_DAYS", 30, 0, 365),
    maxAgeDays: num(env, "AUTOPOST_MAX_AGE_DAYS", 60, 1, 365),
    quietStartHour,
    quietEndHour,
    tzOffsetMin: num(env, "AUTOPOST_TZ_OFFSET_MIN", -180, -720, 840),
    maxItems: Math.round(num(env, "AUTOPOST_MAX_ITEMS", 1500, 10, 20_000)),
    targets,
    runOnStartSec: num(env, "AUTOPOST_RUN_ON_START_S", 0, 0, 24 * 3600),
    announceText,
    libraryPath: join(dataDir, "autopost", "acervo.json"),
    telegramToken,
    telegramPacks: [...new Set(telegramPacks as string[])],
    telegramVideoPerCycle: Math.round(num(env, "AUTOPOST_TELEGRAM_VIDEO_MAX", 15, 0, 100)),
    animatedMaxBytes: STICKER_LIMITS.animatedMaxBytes,
    telegramPostedPath: join(dataDir, "autopost", "telegram-enviadas.json"),
  };
}

/** Resumo para o log de inicialização (sem caminhos nem conteúdo). */
export function describeAutoPostConfig(c: AutoPostConfig): Record<string, unknown> {
  return {
    mode: c.mode,
    intervalMin: c.intervalMin,
    perCycle: c.perCycle,
    gapSec: `${c.gapMinSec}-${c.gapMaxSec}`,
    soundShare: c.soundShare,
    repeatDays: c.repeatDays,
    maxAgeDays: c.maxAgeDays,
    quietHours: c.quietStartHour === c.quietEndHour ? "off" : `${c.quietStartHour}-${c.quietEndHour}`,
    targets: c.targets.length || "grupos autorizados",
    runOnStartSec: c.runOnStartSec,
    announce: !!c.announceText,
    // Só a presença do token, nunca o valor.
    telegram: { token: !!c.telegramToken, packs: c.telegramPacks, videoPerCycle: c.telegramVideoPerCycle },
  };
}
