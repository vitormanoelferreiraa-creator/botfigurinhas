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

async function main(): Promise<void> {
  loadDotEnv();
  const cfg = loadConfig();
  const bcfg = loadBaileysConfig(cfg.dataDir, { requireGroups: true });
  const log = createLogger({ svc: "sticker-ai-baileys" });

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
    onFatal() {
      ref.clear();
      process.exit(1);
    },
  });

  const stop = async () => {
    await conn.stop().catch(() => {});
    process.exit(0);
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
