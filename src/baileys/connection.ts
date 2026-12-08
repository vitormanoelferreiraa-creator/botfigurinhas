import qrcode from "qrcode-terminal";
import makeWASocket, {
  Browsers,
  DisconnectReason,
  fetchLatestBaileysVersion,
  fetchLatestWaWebVersion,
  type AnyMessageContent,
  type GroupMetadata,
  type MiscMessageGenerationOptions,
  type WAMediaUploadFunction,
  type WAMessage,
  type WAMessageKey,
  type WASocket,
  type proto,
} from "baileys";
import { errorFields, type Logger } from "../util/logger.ts";
import type { OfflineSyncDiagnostics } from "./offlineDiagnostics.ts";
import { createBaileysLogger } from "./logger.ts";
import type { BaileysSocketLike } from "./BaileysChat.ts";
import { SentMessageStore, TtlCache } from "./messageStore.ts";
import { useAtomicAuthState, type AuthStoreStats } from "./authStore.ts";

/**
 * Referência estável ao socket atual. A cada reconexão o Baileys cria um socket
 * novo; o BaileysChat continua apontando para esta referência.
 */
export class SocketRef implements BaileysSocketLike {
  private current: WASocket | undefined;

  /** `sent`: guarda o que o bot envia, para atender pedidos de reenvio após reconexão. */
  private readonly sent: SentMessageStore | undefined;
  constructor(sent?: SentMessageStore) {
    this.sent = sent;
  }

  set(sock: WASocket): void {
    this.current = sock;
  }
  clear(): void {
    this.current = undefined;
  }
  private get sock(): WASocket {
    if (!this.current) throw new Error("WhatsApp desconectado");
    return this.current;
  }
  async sendMessage(jid: string, content: AnyMessageContent, options?: MiscMessageGenerationOptions): Promise<WAMessage | undefined> {
    const msg = await this.sock.sendMessage(jid, content, options);
    this.sent?.record(msg?.key.id, msg?.message);
    return msg;
  }
  readMessages(keys: WAMessageKey[]): Promise<void> {
    return this.sock.readMessages(keys);
  }
  updateMediaMessage(message: WAMessage): Promise<WAMessage> {
    return this.sock.updateMediaMessage(message);
  }
  // Repasses usados só pela figurinha sonora (BaileysChat.sendSoundSticker).
  waUploadToServer: WAMediaUploadFunction = (path, opts) => this.sock.waUploadToServer(path, opts);
  async relayMessage(jid: string, message: proto.IMessage, opts: { messageId?: string }): Promise<string> {
    const id = await this.sock.relayMessage(jid, message, opts);
    this.sent?.record(id || opts.messageId, message);
    return id;
  }
  get user(): { id: string; lid?: string } | null {
    return this.current?.user ?? null;
  }
}

/** Cache de metadados de grupo (recomendado pelo Baileys para enviar em grupos sem excesso de consultas). */
export class GroupMetadataCache {
  private readonly items = new Map<string, { meta: GroupMetadata; at: number }>();
  private readonly ttlMs: number;
  constructor(ttlMs = 5 * 60_000) {
    this.ttlMs = ttlMs;
  }
  get(jid: string): GroupMetadata | undefined {
    const it = this.items.get(jid);
    if (!it) return undefined;
    if (Date.now() - it.at > this.ttlMs) {
      this.items.delete(jid);
      return undefined;
    }
    return it.meta;
  }
  set(meta: GroupMetadata): void {
    this.items.set(meta.id, { meta, at: Date.now() });
  }
  invalidate(jid: string): void {
    this.items.delete(jid);
  }
}

export type DisconnectAction = "stopped" | "logged-out" | "replaced" | "reconnect";

/** Decide o que fazer quando a conexão cai. */
export function classifyDisconnect(statusCode: number | undefined, stopping: boolean): DisconnectAction {
  if (stopping) return "stopped";
  if (statusCode === DisconnectReason.loggedOut) return "logged-out";
  // Outra conexão abriu com a mesma sessão (ex.: baileys:groups rodando junto).
  if (statusCode === DisconnectReason.connectionReplaced) return "replaced";
  return "reconnect";
}

/** QR vai direto para o terminal — nunca para o logger (ele dá acesso à conta). */
function printQr(qr: string): void {
  process.stdout.write("\nEscaneie com o WhatsApp do NÚMERO DO BOT: Configurações → Aparelhos conectados → Conectar aparelho\n\n");
  qrcode.generate(qr, { small: true });
}

/** Código de pareamento vai direto para o terminal — nunca para o logger (ele dá acesso à conta). */
function printPairingCode(code: string): void {
  const pretty = code.length === 8 ? `${code.slice(0, 4)}-${code.slice(4)}` : code;
  process.stdout.write(
    `\nCÓDIGO DE PAREAMENTO: ${pretty}\n` +
      "No WhatsApp do NÚMERO DO BOT: Configurações → Aparelhos conectados → Conectar aparelho →\n" +
      '"Conectar com número de telefone" e digite o código acima. Ele expira em poucos minutos.\n\n',
  );
}

/**
 * Estado da fila offline da conexão atual: `false` enquanto o servidor ainda
 * entrega mensagens/notificações pendentes (elas chegam como `append`),
 * `true` depois do aviso `receivedPendingNotifications`. Só diagnóstico.
 */
export class OfflineSyncState {
  pendingNotificationsReceived = false;
}

export interface StartOptions {
  /** Instrumentação temporária da sincronização offline (BAILEYS_OFFLINE_DIAG). Só observa. */
  diagnostics?: OfflineSyncDiagnostics;
  authDir: string;
  logger: Logger;
  groupCache?: GroupMetadataCache;
  /** Chamado a cada socket novo (inclusive após reconexão) para registrar listeners. */
  onSocket(sock: WASocket): void;
  onOpen?(sock: WASocket): void | Promise<void>;
  /** Encerramento sem volta (sessão desconectada ou substituída). */
  onFatal?(action: Extract<DisconnectAction, "logged-out" | "replaced">): void;
  /** Atualizado a cada conexão com o estado da fila offline (diagnóstico). */
  syncState?: OfflineSyncState;
  /** Número do bot (só dígitos, com DDI): conecta por código de pareamento em vez de QR. */
  pairingPhone?: string;
  /** Recebe o texto (já sanitizado) de cada linha de erro do Baileys. Só diagnóstico. */
  onBaileysError?(text: string): void;
  /** Mensagens enviadas (mesma instância do SocketRef): atende o `getMessage` dos pedidos de reenvio. */
  messageStore?: SentMessageStore;
  /** Arquivo da sessão ilegível encontrado e isolado (só a categoria). Só diagnóstico. */
  onSessionFileCorrupt?(category: string): void;
}

/** TTL do contador de reenvio: o mesmo padrão do Baileys (1 h). */
const MSG_RETRY_TTL_MS = 60 * 60_000;

/** Prazo padrão para esperar as gravações da sessão ao encerrar. */
export const SESSION_FLUSH_TIMEOUT_MS = 5000;

export interface BaileysConnection {
  /** Fecha o socket SEM deslogar e espera as gravações da sessão (até o prazo). */
  stop(): Promise<void>;
  /** Espera as gravações pendentes da sessão (usado antes de qualquer encerramento). */
  flushSession(timeoutMs?: number): Promise<boolean>;
  /** Contadores do armazenamento da sessão (arquivos isolados, restaurações...). */
  readonly sessionStats: AuthStoreStats;
  /**
   * Fecha o socket atual SEM deslogar; o fluxo normal de reconexão abre um
   * novo com a mesma sessão (nunca dois ao mesmo tempo). false se encerrando
   * ou se já há uma reconexão agendada.
   */
  restartSocket(reason: string): boolean;
}

export async function startBaileys(opts: StartOptions): Promise<BaileysConnection> {
  const log = opts.logger.child({ component: "baileys" });
  const diag = opts.diagnostics;
  const baileysLogger = createBaileysLogger(log, {
    ...(diag ? { onWarn: (text: string) => diag.onBaileysWarn(text) } : {}),
    ...(opts.onBaileysError ? { onError: opts.onBaileysError } : {}),
  });
  const groupCache = opts.groupCache ?? new GroupMetadataCache();
  // Compartilhados entre os sockets: sobrevivem às reconexões (o padrão do
  // Baileys é um cache novo por socket, que zera a cada queda).
  const messageStore = opts.messageStore ?? new SentMessageStore();
  const msgRetryCounterCache = new TtlCache(MSG_RETRY_TTL_MS, 5000);
  // Credenciais ficam só em disco (authDir); nada delas é logado. Gravação
  // atômica e à prova de quedas: ver authStore.ts.
  const store = await useAtomicAuthState(opts.authDir, {
    logger: log.child({ component: "session" }),
    ...(opts.onSessionFileCorrupt ? { onCorrupt: opts.onSessionFileCorrupt } : {}),
  });
  const { state, saveCreds } = store;
  let version: [number, number, number] | undefined;
  // Versão atual do WhatsApp Web primeiro: o WhatsApp recusa versões antigas
  // com 405, e a lista do GitHub do Baileys costuma ficar desatualizada.
  for (const fetchVersion of [fetchLatestWaWebVersion, fetchLatestBaileysVersion]) {
    try {
      const r = await fetchVersion({});
      if (r.isLatest) {
        version = r.version as [number, number, number];
        break;
      }
    } catch {
      // tenta a próxima fonte
    }
  }
  log.info("versão do WhatsApp Web", { version: version?.join(".") ?? "embutida no pacote" });

  let sock: WASocket | undefined;
  let stopping = false;
  let attempt = 0;
  let timer: NodeJS.Timeout | undefined;

  const connect = () => {
    sock = makeWASocket({
      auth: state,
      ...(version ? { version } : {}),
      logger: baileysLogger,
      browser: Browsers.windows("Sticker AI"),
      markOnlineOnConnect: false,
      // Histórico completo desligado. A sincronização inicial NÃO é bloqueada:
      // o Baileys precisa dela para os mapeamentos LID↔telefone. O histórico
      // recebido é ignorado pelo filtro de entrada ("notify" e só "append"
      // recente — ver inbound.ts).
      syncFullHistory: false,
      cachedGroupMetadata: async (jid) => groupCache.get(jid),
      getMessage: messageStore.get,
      msgRetryCounterCache,
    });
    const current = sock;
    diag?.attach(current.ws);
    if (opts.syncState) opts.syncState.pendingNotificationsReceived = false;
    // Sem catch, uma falha de disco ao salvar viraria promise rejeitada e derrubaria o processo.
    current.ev.on("creds.update", () => {
      saveCreds().catch((e: unknown) => log.error("falha ao salvar credenciais da sessão", errorFields(e)));
    });
    current.ev.on("groups.update", (updates) => updates.forEach((u) => u.id && groupCache.invalidate(u.id)));
    current.ev.on("group-participants.update", (u) => groupCache.invalidate(u.id));
    let pairingRequested = false;
    current.ev.on("connection.update", (u) => {
      if (u.qr) {
        // Sem sessão salva: com número configurado, pede código de pareamento
        // (uma vez por socket; o evento qr se repete a cada rotação do QR).
        if (opts.pairingPhone && !state.creds.registered) {
          if (!pairingRequested) {
            pairingRequested = true;
            current
              .requestPairingCode(opts.pairingPhone)
              .then(printPairingCode)
              .catch((e) => log.error("falha ao pedir código de pareamento", errorFields(e)));
          }
        } else {
          printQr(u.qr);
        }
      }
      if (u.receivedPendingNotifications !== undefined && opts.syncState) {
        opts.syncState.pendingNotificationsReceived = u.receivedPendingNotifications;
      }
      if (u.receivedPendingNotifications === true) log.info("fila offline entregue (receivedPendingNotifications)");
      if (u.connection === "open") {
        attempt = 0;
        log.info("conectado ao WhatsApp");
        Promise.resolve(opts.onOpen?.(current)).catch((e) => log.error("falha no onOpen", errorFields(e)));
      }
      if (u.connection === "close") {
        const code = (u.lastDisconnect?.error as { output?: { statusCode?: number } } | undefined)?.output?.statusCode;
        const action = classifyDisconnect(code, stopping);
        if (action === "stopped") return;
        if (action === "logged-out") {
          log.error("sessão desconectada pelo celular. Apague a pasta da sessão e leia o QR de novo.", { statusCode: code });
          opts.onFatal?.(action);
          return;
        }
        if (action === "replaced") {
          log.error("outra conexão abriu com a mesma sessão; encerrando para não disputar a conta.", { statusCode: code });
          opts.onFatal?.(action);
          return;
        }
        if (code === DisconnectReason.badSession || code === DisconnectReason.multideviceMismatch) {
          // Reconectar com o mesmo estado costuma repetir o erro: deixa a causa explícita no log.
          log.error("sessão rejeitada pelo WhatsApp; se repetir, refaça o pareamento com BAILEYS_RESET_SESSION", { statusCode: code });
        }
        const delay = code === DisconnectReason.restartRequired ? 0 : Math.min(30_000, 1000 * 2 ** attempt++);
        log.warn("conexão caiu; reconectando", { statusCode: code, inMs: delay });
        timer = setTimeout(() => {
          timer = undefined;
          connect();
        }, delay);
      }
    });
    opts.onSocket(current);
  };

  connect();
  const flushSession = async (timeoutMs = SESSION_FLUSH_TIMEOUT_MS): Promise<boolean> => {
    const ok = await store.flush(timeoutMs);
    if (!ok) log.warn("sessão: gravações pendentes não terminaram no prazo do encerramento", { timeoutMs });
    return ok;
  };
  return {
    sessionStats: store.stats,
    flushSession,
    restartSocket(reason) {
      if (stopping || !sock || timer) return false;
      log.warn("reiniciando o socket a pedido do watchdog", { reason });
      // end() emite connection.update "close" (código indefinido → reconnect).
      sock.end(new Error(`watchdog: ${reason}`));
      return true;
    },
    async stop() {
      stopping = true;
      if (timer) clearTimeout(timer);
      diag?.stop();
      // end() fecha a conexão SEM deslogar: a sessão continua válida.
      await sock?.end(undefined);
      // O Baileys ainda grava chaves logo após fechar: espera o disco ficar quieto.
      await flushSession();
    },
  };
}
