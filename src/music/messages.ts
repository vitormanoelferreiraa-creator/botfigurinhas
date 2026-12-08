/** Todas as mensagens do .msc para quem pede (pt-BR). */
import type { MusicErrorCode } from "./errors.ts";
import { licenseLabel } from "./licensePolicy.ts";
import type { ObtainedAudio } from "./types.ts";

export function formatDuration(sec: number | undefined): string {
  if (sec === undefined || !Number.isFinite(sec)) return "";
  const s = Math.round(sec);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

const SOURCE_NAMES: Record<string, string> = { openverse: "Openverse", archive: "Internet Archive", local: "biblioteca do bot", direct: "link direto" };
const ORIGIN_NAMES: Record<string, string> = { jamendo: "Jamendo", wikimedia_audio: "Wikimedia Commons" };

/** "Jamendo via Openverse", "biblioteca do bot"... */
function sourceLabel(c: { sourceId: string; origin?: string }): string {
  const name = SOURCE_NAMES[c.sourceId] ?? c.sourceId;
  if (!c.origin) return name;
  return `${ORIGIN_NAMES[c.origin] ?? c.origin} via ${name}`;
}

const CANT = "❌ Não foi possível obter essa música.";

export const MUSIC_MESSAGES = {
  help: (suffix: string) =>
    [
      "🎵 Para pedir uma música, escreva o nome e termine com `" + suffix + "`:",
      "• `Artista - Música" + suffix + "`",
      "• `nome da música e artista" + suffix + "`",
      "",
      "Eu baixo e envio o áudio de fontes com *download e compartilhamento liberados* (Openverse e Internet Archive, músicas de licença aberta). Músicas comerciais normalmente não estão disponíveis.",
    ].join("\n"),
  busy: "Recebi! Tem outros pedidos na fila, já já sai o seu. ⏳",
  /** Créditos exigidos pela licença; enviados DEPOIS do áudio entregue. */
  credits: ({ candidate: c, file }: ObtainedAudio) => {
    const d = formatDuration(file.durationSec);
    return [
      `🎵 *${c.title}* — ${c.artist}${d ? ` (${d})` : ""}`,
      `Fonte: ${sourceLabel(c)}${c.shareUrl ? ` · ${c.shareUrl}` : ""}`,
      `Licença: ${licenseLabel(c.license === "unknown" ? undefined : c.license)}`,
    ].join("\n");
  },
  errors: {
    EMPTY_QUERY: "",
    QUERY_TOO_LONG: "O nome ficou muito longo. Mande só o nome da música e o artista. ✂️",
    RATE_LIMITED: "Calma! 😅 Você já fez vários pedidos agora. Tente de novo em um minuto.",
    // Pesquisa
    NOT_FOUND: "❌ Não encontrei essa música. Confira o nome e o cantor e tente novamente.",
    LOW_CONFIDENCE: "❌ Encontrei músicas com nome parecido, mas nenhuma com certeza de ser a do cantor e da versão que você pediu. Confira o nome e o cantor e tente novamente.",
    // Obtenção do áudio (a música FOI encontrada)
    NOT_AUTHORIZED: "❌ Encontrei a música, mas a licença dela não permite enviar o áudio aqui.",
    DOWNLOAD_UNAVAILABLE: "❌ Encontrei a música, mas não consegui obter o áudio dessa fonte.",
    DOWNLOAD_FAILED: "❌ Não consegui processar essa música agora. Tente novamente mais tarde. 🔌",
    TOO_LARGE: `${CANT} O arquivo é grande demais para enviar aqui. 📦`,
    TOO_LONG: `${CANT} A faixa é longa demais para enviar aqui. ⏱️`,
    INVALID_AUDIO: `${CANT} O arquivo recebido não é um áudio válido.`,
    URL_NOT_ALLOWED: `${CANT} Esse link não é de um site liberado para download aqui. 🔒`,
    URL_UNREACHABLE: `${CANT} Não consegui baixar desse link. Confira se ele aponta direto para o arquivo de áudio. 🔗`,
    SOURCE_UNAVAILABLE: "❌ Não consegui pesquisar agora: a fonte de músicas está fora do ar. Tente novamente mais tarde. 🔌",
    TIMED_OUT: `${CANT} Demorou demais e o pedido foi cancelado. Tente de novo daqui a pouco. ⏱️`,
    GLOBAL_LIMIT: `${CANT} O bot chegou ao limite de músicas por hora. Tente de novo mais tarde. 🚦`,
    SEND_FAILED: `${CANT} O envio pelo WhatsApp falhou. Tente de novo daqui a pouco. 📵`,
    INTERNAL: `${CANT} Algo deu errado. Tente de novo daqui a pouco. 🛠️`,
  } satisfies Record<MusicErrorCode, string>,
};
