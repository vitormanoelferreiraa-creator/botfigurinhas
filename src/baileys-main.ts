/**
 * Sticker AI via Baileys (integração adicional e independente da Cloud API).
 *
 *   npm run start:baileys
 *
 * Responde SOMENTE nos grupos de BAILEYS_GROUP_JIDS, a vídeos cuja legenda
 * começa com o comando (padrão ".sfig").
 */
import { loadBaileysConfig, loadConfig, loadDotEnv } from "./config.ts";
import { buildBaileysApp } from "./baileys/app.ts";
import { GroupMetadataCache, OfflineSyncState, SocketRef, startBaileys } from "./baileys/connection.ts";
import { OfflineSyncDiagnostics } from "./baileys/offlineDiagnostics.ts";
import { createLogger, errorFields } from "./util/logger.ts";
import { FFMPEG_PATH, FFPROBE_PATH } from "./media/ffmpeg.ts";
import { errorDetails, installFatalHandlers, logBinaryChecks, startMemoryMonitor, startupInfo, writeFatalLine } from "./util/processDiagnostics.ts";

const SVC = { svc: "sticker-ai-baileys" };
// Antes de tudo: exceções/rejeições não tratadas e o código de saída vão para o log
// (o processo continua encerrando com código 1, como o Node faria).
installFatalHandlers(SVC);

async function main(): Promise<void> {
  const log = createLogger(SVC);
  loadDotEnv();
  // Primeira linha: ambiente de execução (só presença das variáveis, nunca valores).
  log.info("processo iniciado", startupInfo());
  const cfg = loadConfig();
  const bcfg = loadBaileysConfig(cfg.dataDir, { requireGroups: true });

  // Memória a cada MEMORY_LOG_INTERVAL_S (padrão 60 s; 0 desliga).
  const memEvery = Number(process.env.MEMORY_LOG_INTERVAL_S ?? 60);
  startMemoryMonitor(log, Number.isFinite(memEvery) ? memEvery * 1000 : 60_000);
  // FFmpeg/FFprobe: só verifica e avisa; não bloqueia nem interrompe a inicialização.
  void logBinaryChecks(log, [
    { name: "ffmpeg", path: FFMPEG_PATH },
    { name: "ffprobe", path: FFPROBE_PATH },
  ]).catch((e) => log.warn("falha ao verificar dependências", errorDetails(e)));

  const ref = new SocketRef();
  const groupCache = new GroupMetadataCache();
  const syncState = new OfflineSyncState();
  const app = buildBaileysApp(cfg, bcfg, log, ref, { syncState });

  log.info("Sticker AI (Baileys) iniciando", {
    groups: [...bcfg.groupJids],
    command: bcfg.commandPrefix,
    deliveryProvider: app.delivery.pick().id,
    nativeSoundStickers: app.delivery.nativeSoundStickersSupported,
    selfTest: !!bcfg.selfTest,
    stickerFit: cfg.stickerFit,
    allowFromMeInGroups: bcfg.allowFromMe,
    appendMaxAgeSec: bcfg.appendMaxAgeSec,
    offlineDiagnostics: !!bcfg.offlineDiagnostics,
  });
  if (bcfg.selfTest) {
    log.warn("MODO DE TESTE ativo: vídeos com o comando no chat 'Mensagem para você' deste número também são processados");
  }

  const purge = async () => {
    const n = await app.jobs.purgeOlderThan(cfg.retentionHours).catch(() => 0);
    if (n) log.info("jobs antigos removidos", { removed: n });
  };
  void purge();
  setInterval(purge, 3600_000).unref();

  const conn = await startBaileys({
    authDir: bcfg.authDir,
    logger: log,
    groupCache,
    syncState,
    ...(bcfg.pairingPhone ? { pairingPhone: bcfg.pairingPhone } : {}),
    ...(bcfg.offlineDiagnostics ? { diagnostics: new OfflineSyncDiagnostics(log) } : {}),
    onSocket(sock) {
      ref.set(sock);
      sock.ev.on("messages.upsert", (u) => void app.onUpsert(u));
    },
    async onOpen(sock) {
      // Confere se o número do bot participa de cada grupo autorizado.
      for (const jid of bcfg.groupJids) {
        try {
          const meta = await sock.groupMetadata(jid);
          groupCache.set(meta);
          log.info("grupo autorizado ativo", { group: jid, subject: meta.subject, participants: meta.participants.length });
        } catch (e) {
          log.error("grupo autorizado inacessível: o número do bot não participa ou o JID está errado", { group: jid, ...errorFields(e) });
        }
      }
    },
    onFatal(action) {
      ref.clear();
      log.error("processo encerrando: sessão inutilizável (sem reconexão automática)", { action });
      process.exit(1);
    },
  });

  const stop = (signal: NodeJS.Signals) => async () => {
    // Encerramento pedido de fora (painel da Discloud, Ctrl+C, falta de recurso no host).
    log.warn("sinal recebido; encerrando", { signal, uptimeSec: Math.round(process.uptime()) });
    await conn.stop().catch((e) => log.warn("falha ao fechar a conexão", errorDetails(e)));
    process.exit(0);
  };
  process.on("SIGINT", stop("SIGINT"));
  process.on("SIGTERM", stop("SIGTERM"));
}

main().catch((e) => {
  writeFatalLine("processo encerrando: falha na inicialização", errorDetails(e), SVC);
  process.exit(1);
});
