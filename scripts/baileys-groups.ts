/**
 * Lista os grupos de que o número do bot participa, para preencher
 * BAILEYS_GROUP_JIDS. Na primeira vez mostra o QR Code para login.
 *
 *   npm run baileys:groups
 *
 * Não rode junto com `npm run start:baileys`: a mesma sessão só pode ter
 * uma conexão aberta por vez.
 */
import { loadBaileysConfig, loadConfig, loadDotEnv } from "../src/config.ts";
import { startBaileys } from "../src/baileys/connection.ts";
import { createLogger } from "../src/util/logger.ts";

loadDotEnv();
const cfg = loadConfig();
const bcfg = loadBaileysConfig(cfg.dataDir);
const log = createLogger({ svc: "baileys-groups" });

const conn = await startBaileys({
  authDir: bcfg.authDir,
  logger: log,
  onSocket() {},
  async onOpen(sock) {
    const groups = Object.values(await sock.groupFetchAllParticipating()).sort((a, b) => a.subject.localeCompare(b.subject));
    console.log(`\nGrupos do número do bot (${groups.length}):\n`);
    for (const g of groups) {
      const mark = bcfg.groupJids.has(g.id) ? "✔ autorizado" : "";
      console.log(`  ${g.id.padEnd(32)} ${g.subject}  (${g.participants.length} participantes) ${mark}`);
    }
    console.log("\nCopie o JID desejado para BAILEYS_GROUP_JIDS no .env (vários: separados por vírgula).\n");
    await conn.stop();
    process.exit(0);
  },
  onFatal() {
    process.exit(1);
  },
});
