import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { fileURLToPath } from "node:url";
import { assertWhatsAppConfig, loadConfig, loadDotEnv, type AppConfig } from "./config.ts";
import { buildApp } from "./app.ts";
import { parseWebhook, verifySignature } from "./whatsapp/webhook.ts";
import { createLogger, errorFields, type Logger } from "./util/logger.ts";

const MAX_BODY = 1024 * 1024;

function readBody(req: IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (c: Buffer) => {
      size += c.length;
      if (size > MAX_BODY) {
        reject(new Error("corpo grande demais"));
        req.destroy();
      } else chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

function send(res: ServerResponse, status: number, body: string | object): void {
  const isText = typeof body === "string";
  res.writeHead(status, { "Content-Type": isText ? "text/plain; charset=utf-8" : "application/json" });
  res.end(isText ? body : JSON.stringify(body));
}

export function createHttpServer(cfg: AppConfig, app: ReturnType<typeof buildApp>, log: Logger) {
  return createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    try {
      if (req.method === "GET" && url.pathname === "/health") {
        const provider = app.delivery.pick();
        return send(res, 200, {
          ok: true,
          deliveryProvider: provider.id,
          nativeSoundStickers: app.delivery.nativeSoundStickersSupported,
        });
      }
      if (url.pathname !== "/webhook") return send(res, 404, "not found");

      if (req.method === "GET") {
        // Verificação do webhook pela Meta.
        const ok = url.searchParams.get("hub.mode") === "subscribe" && url.searchParams.get("hub.verify_token") === cfg.whatsapp.verifyToken;
        return ok ? send(res, 200, url.searchParams.get("hub.challenge") ?? "") : send(res, 403, "forbidden");
      }
      if (req.method !== "POST") return send(res, 405, "method not allowed");

      const raw = await readBody(req);
      if (!verifySignature(raw, req.headers["x-hub-signature-256"] as string | undefined, cfg.whatsapp.appSecret)) {
        log.warn("assinatura de webhook inválida");
        return send(res, 401, "invalid signature");
      }
      // Responde já: a Meta espera 200 rápido e reenvia em caso de demora.
      send(res, 200, "ok");
      const events = parseWebhook(JSON.parse(raw.toString("utf8")));
      for (const ev of events) {
        app.bot.handle(ev).catch((e) => log.error("falha ao tratar evento", { kind: ev.kind, ...errorFields(e) }));
      }
    } catch (e) {
      log.error("erro no servidor", errorFields(e));
      if (!res.headersSent) send(res, 500, "error");
    }
  });
}

async function main(): Promise<void> {
  loadDotEnv();
  const cfg = loadConfig();
  assertWhatsAppConfig(cfg.whatsapp);
  const log = createLogger({ svc: "sticker-ai" });
  const app = buildApp(cfg, log);

  const purge = async () => {
    const n = await app.jobs.purgeOlderThan(cfg.retentionHours).catch(() => 0);
    if (n) log.info("jobs antigos removidos", { removed: n });
  };
  void purge();
  setInterval(purge, 3600_000).unref();

  const server = createHttpServer(cfg, app, log);
  server.listen(cfg.port, () => {
    log.info("Sticker AI no ar", {
      port: cfg.port,
      deliveryProvider: app.delivery.pick().id,
      nativeSoundStickers: app.delivery.nativeSoundStickersSupported,
    });
  });
  const stop = () => server.close(() => process.exit(0));
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().catch((e) => {
    console.error(e);
    process.exit(1);
  });
}
