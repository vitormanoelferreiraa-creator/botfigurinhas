/**
 * Entrada JavaScript do bot (MAIN da Discloud).
 *
 * O projeto roda TypeScript direto no Node (type stripping, Node >= 22.18),
 * sem etapa de build. A Discloud trata MAIN=*.ts como projeto TypeScript e
 * exige BUILD/tsc; com este arquivo .js o app é tratado como JavaScript.
 *
 * Também registra em JSON, com stack, falhas que acontecem ANTES do código
 * do bot rodar (Node antigo, dependência que não carrega).
 */
const [major, minor] = process.versions.node.split(".").map(Number);
const fatal = (msg, fields) => {
  process.stdout.write(JSON.stringify({ t: new Date().toISOString(), level: "error", msg, svc: "sticker-ai-baileys", node: process.version, ...fields }) + "\n");
  process.exit(1);
};

if (major < 22 || (major === 22 && minor < 18)) {
  fatal("processo encerrando: Node incompatível (exige >= 22.18 para rodar .ts sem build)", { required: ">=22.18" });
}

import("./src/baileys-main.ts").catch((e) =>
  fatal("processo encerrando: falha ao carregar o bot", {
    errorName: e?.name,
    error: e?.message ?? String(e),
    code: e?.code,
    stack: e?.stack,
  }),
);
