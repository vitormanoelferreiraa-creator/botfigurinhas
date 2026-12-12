/**
 * Sticker AI via Baileys (integração adicional e independente da Cloud API).
 *
 *   npm run start:baileys
 *
 * Responde SOMENTE nos grupos de BAILEYS_GROUP_JIDS, a vídeos cuja legenda
 * começa com o comando (padrão ".sfig").
 */
import { join } from "node:path";
import { loadBaileysConfig, loadConfig, loadDotEnv } from "./config.ts";
import { buildBaileysApp } from "./baileys/app.ts";
import { GroupMetadataCache, OfflineSyncState, SocketRef, startBaileys } from "./baileys/connection.ts";
import { SentMessageStore } from "./baileys/messageStore.ts";
import { loadMusicConfig } from "./music/index.ts";
import { loadAutoPostConfig } from "./autopost/index.ts";
import { OfflineSyncDiagnostics } from "./baileys/offlineDiagnostics.ts";
import { ConnectionHealth, startHealthMonitor } from "./baileys/health.ts";
import { ConnectionWatchdog } from "./baileys/watchdog.ts";
import { InFlightTracker } from "./baileys/inflight.ts";
import { auditAuthDir, auditJobsDir, diskFreeMb, touchPersistenceMarker } from "./util/startupAudit.ts";
import { createLogger, errorFields } from "./util/logger.ts";
import { resetSessionIfRequested, type AuthStoreStats } from "./baileys/authStore.ts";
import { FFMPEG_PATH, FFPROBE_PATH } from "./media/ffmpeg.ts";
import { errorDetails, installFatalHandlers, logBinaryChecks, startMemoryMonitor, startupInfo, writeFatalLine } from "./util/processDiagnostics.ts";

const SVC = { svc: "sticker-ai-baileys" };
// Antes de tudo: exceções/rejeições não tratadas e o código de saída vão para o log.
// Exceções e rejeições do nosso código encerram com código 1, como o Node faria.
// Rejeições do Baileys viram aviso, até um limite por janela de tempo.
// Retorna o controle do encerramento: depois que a conexão existe, todo
// encerramento por erro espera a sessão terminar de gravar (com prazo).
const fatal = installFatalHandlers(SVC);

async function main(): Promise<void> {
  const log = createLogger(SVC);
  loadDotEnv();
  // Primeira linha: ambiente de execução (só presença das variáveis, nunca valores).
  log.info("processo iniciado", startupInfo());
  const cfg = loadConfig();
  const bcfg = loadBaileysConfig(cfg.dataDir, { requireGroups: true });

  // Reset manual e reversível da sessão (só quando BAILEYS_RESET_SESSION tem um valor novo).
  // Falhar aqui nunca impede a subida: segue com a sessão atual.
  await resetSessionIfRequested(bcfg.authDir, cfg.dataDir, process.env.BAILEYS_RESET_SESSION, log).catch((e) =>
    log.error("sessão: falha no reset manual; seguindo com a sessão atual", errorDetails(e)),
  );

  // Memória a cada MEMORY_LOG_INTERVAL_S (padrão 60 s; 0 desliga).
  const memEvery = Number(process.env.MEMORY_LOG_INTERVAL_S ?? 60);
  startMemoryMonitor(log, Number.isFinite(memEvery) ? memEvery * 1000 : 60_000);
  // FFmpeg/FFprobe: só verifica e avisa; não bloqueia nem interrompe a inicialização.
  void logBinaryChecks(log, [
    { name: "ffmpeg", path: FFMPEG_PATH },
    { name: "ffprobe", path: FFPROBE_PATH },
  ]).catch((e) => log.warn("falha ao verificar dependências", errorDetails(e)));

  // Auditoria de inicialização (só leitura, exceto o marcador de persistência).
  // Nunca bloqueia a subida: falhas viram aviso.
  await runStartupAudit(log, cfg.dataDir, bcfg.authDir).catch((e) => log.warn("falha na auditoria de inicialização", errorDetails(e)));

  // Saúde da conexão a cada HEALTH_LOG_INTERVAL_S (padrão 300 s; 0 desliga). Só observa.
  const health = new ConnectionHealth();
  const inflight = new InFlightTracker();
  const healthEvery = Number(process.env.HEALTH_LOG_INTERVAL_S ?? 300);
  let sessionStats: AuthStoreStats | undefined;
  startHealthMonitor(log.child({ component: "health" }), health, Number.isFinite(healthEvery) ? healthEvery * 1000 : 300_000, {
    // Só contadores do armazenamento da sessão (nunca nomes de arquivo ou conteúdo).
    extra: () => (sessionStats ? { session: { corruptIsolated: sessionStats.corrupt, writeErrors: sessionStats.writeErrors } } : {}),
    processing: inflight,
  });

  // Mesma instância no SocketRef (grava o que é enviado) e no getMessage (atende reenvios).
  const messageStore = new SentMessageStore();
  const ref = new SocketRef(messageStore);
  const groupCache = new GroupMetadataCache();
  const syncState = new OfflineSyncState();
  // Watchdog (BAILEYS_WATCHDOG, padrão ligado; "0" desliga): reinicia só o
  // socket quando a conexão fica aberta mas muda ou travada. Nunca mexe na sessão.
  let restartSocket: ((reason: string) => boolean) | undefined;
  const watchdog = process.env.BAILEYS_WATCHDOG === "0"
    ? undefined
    : new ConnectionWatchdog({ health, logger: log.child({ component: "watchdog" }), restart: (reason) => restartSocket?.(reason) ?? false });
  const app = buildBaileysApp(cfg, bcfg, log, ref, {
    syncState,
    music: loadMusicConfig(cfg.dataDir),
    // Figurinha de vídeo convertida respeita o mesmo STICKER_MAX_KB das do bot.
    autopost: { ...loadAutoPostConfig(cfg.dataDir), animatedMaxBytes: cfg.stickerMaxBytes },
    inflight,
    ...(watchdog ? { onWhatsAppTimeout: () => watchdog.onTimeout() } : {}),
  });

  log.info("Sticker AI (Baileys) iniciando", {
    groups: [...bcfg.groupJids],
    command: bcfg.commandPrefix,
    deliveryProvider: app.delivery.pick().id,
    nativeSoundStickers: app.delivery.nativeSoundStickersSupported,
    selfTest: !!bcfg.selfTest,
    stickerFit: cfg.stickerFit,
    stickerMaxKb: Math.round(cfg.stickerMaxBytes / 1024),
    stickerMarginPx: cfg.stickerMarginPx,
    stickerStrokePx: cfg.stickerStrokePx,
    stickerMinFps: cfg.stickerMinFps,
    allowFromMeInGroups: bcfg.allowFromMe,
    appendMaxAgeSec: bcfg.appendMaxAgeSec,
    offlineDiagnostics: !!bcfg.offlineDiagnostics,
    watchdog: !!watchdog,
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
    messageStore,
    ...(bcfg.pairingPhone ? { pairingPhone: bcfg.pairingPhone } : {}),
    ...(bcfg.offlineDiagnostics ? { diagnostics: new OfflineSyncDiagnostics(log) } : {}),
    onBaileysError: (text) => health.onBaileysError(text),
    onSocket(sock) {
      ref.set(sock);
      health.attach(sock.ws as unknown as Parameters<ConnectionHealth["attach"]>[0]);
      sock.ev.on("connection.update", (u) => health.onConnectionUpdate(u));
      sock.ev.on("messages.upsert", (u) => {
        health.onUpsert(u);
        void app.onUpsert(u);
      });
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
      // Espera a sessão terminar de gravar antes de sair (ver setBeforeExit abaixo).
      fatal.exit(1);
    },
  });
  sessionStats = conn.sessionStats;
  restartSocket = (reason) => conn.restartSocket(reason);
  watchdog?.start();
  // Figurinhas automáticas (só com AUTOPOST_MODE=on): o primeiro ciclo é no próximo horário cheio.
  app.autopost?.scheduler?.start();
  // Qualquer encerramento por erro daqui em diante espera as gravações da sessão (até 5 s).
  fatal.setBeforeExit(() => conn.flushSession(4000), 5000);

  const stop = (signal: NodeJS.Signals) => async () => {
    // Encerramento pedido de fora (painel da Discloud, Ctrl+C, falta de recurso no host).
    log.warn("sinal recebido; encerrando", { signal, uptimeSec: Math.round(process.uptime()) });
    app.autopost?.scheduler?.stop();
    await app.autopost?.flush().catch(() => undefined);
    await conn.stop().catch((e) => log.warn("falha ao fechar a conexão", errorDetails(e)));
    process.exit(0);
  };
  process.on("SIGINT", stop("SIGINT"));
  process.on("SIGTERM", stop("SIGTERM"));
}

async function runStartupAudit(log: ReturnType<typeof createLogger>, dataDir: string, authDir: string): Promise<void> {
  const marker = await touchPersistenceMarker(dataDir);
  const disk = await diskFreeMb(dataDir);
  log.info("persistência da pasta de dados", { ...marker, ...(disk ?? {}) });
  const auth = await auditAuthDir(authDir);
  const authFields = { ...auth };
  if (!auth.exists || !auth.creds.present) log.info("sessão do WhatsApp: nenhuma sessão salva (vai parear)", authFields);
  else if (auth.invalid > 0 || !auth.creds.valid) log.warn("sessão do WhatsApp: arquivos ilegíveis (possível corrupção)", authFields);
  else log.info("sessão do WhatsApp: arquivos íntegros", authFields);
  const jobs = await auditJobsDir(join(dataDir, "jobs"));
  if (jobs.interrupted.total > 0 || jobs.invalid > 0) log.warn("jobs: há jobs interrompidos ou ilegíveis", { ...jobs });
  else log.info("jobs: estado em disco", { ...jobs });
}

main().catch((e) => {
  writeFatalLine("processo encerrando: falha na inicialização", errorDetails(e), SVC);
  process.exit(1);
});
