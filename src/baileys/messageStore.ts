/**
 * Caches que sobrevivem às reconexões do socket (Fase A).
 *
 * O Baileys guarda as mensagens recentes e o contador de reenvio DENTRO de
 * cada socket. Quando a conexão cai e volta, esse estado some. Assim, um
 * pedido de reenvio ("retry receipt") que chegue depois da reconexão não acha
 * a mensagem, e quem recebeu fica com "Aguardando mensagem". Isso acontece,
 * por exemplo, quando alguém abre o WhatsApp Web e precisa da mensagem
 * cifrada de novo.
 *
 * Os dados ficam só em memória, com limite de tamanho e TTL. Nada vai para o
 * disco nem para o log.
 */
import type { CacheStore, proto, WAMessageKey } from "baileys";

interface Entry<T> {
  value: T;
  expiresAt: number;
}

/** Mapa com TTL e limite de itens (o mais antigo sai primeiro). Implementa o CacheStore do Baileys. */
export class TtlCache implements CacheStore {
  private readonly items = new Map<string, Entry<unknown>>();
  private readonly ttlMs: number;
  private readonly maxItems: number;
  private readonly now: () => number;
  constructor(ttlMs: number, maxItems: number, now: () => number = Date.now) {
    this.ttlMs = ttlMs;
    this.maxItems = maxItems;
    this.now = now;
  }

  get<T>(key: string): T | undefined {
    const it = this.items.get(key);
    if (!it) return undefined;
    if (this.now() >= it.expiresAt) {
      this.items.delete(key);
      return undefined;
    }
    return it.value as T;
  }

  set<T>(key: string, value: T): void {
    this.items.delete(key); // reinsere no fim (ordem de inserção = idade)
    this.items.set(key, { value, expiresAt: this.now() + this.ttlMs });
    while (this.items.size > this.maxItems) {
      const oldest = this.items.keys().next().value;
      if (oldest === undefined) break;
      this.items.delete(oldest);
    }
  }

  del(key: string): void {
    this.items.delete(key);
  }

  flushAll(): void {
    this.items.clear();
  }

  get size(): number {
    return this.items.size;
  }
}

/**
 * Mensagens enviadas pelo bot, para o `getMessage` do Baileys. A chave é só o
 * id da mensagem: o pedido de reenvio pode vir com o JID em LID ou em número de
 * telefone, mas o id é o mesmo (aleatório, gerado pelo Baileys).
 */
export class SentMessageStore {
  private readonly cache: TtlCache;
  constructor(ttlMs = 60 * 60_000, maxItems = 500, now?: () => number) {
    this.cache = new TtlCache(ttlMs, maxItems, now);
  }

  record(id: string | null | undefined, message: proto.IMessage | null | undefined): void {
    if (!id || !message) return;
    this.cache.set(id, message);
  }

  /** Função para `getMessage` do Baileys. Nunca lança. */
  get = async (key: WAMessageKey): Promise<proto.IMessage | undefined> => {
    return key.id ? this.cache.get<proto.IMessage>(key.id) : undefined;
  };

  get size(): number {
    return this.cache.size;
  }
}
