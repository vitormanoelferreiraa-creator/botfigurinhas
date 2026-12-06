/**
 * Download protegido contra SSRF: um link nunca faz o bot acessar a rede
 * interna (localhost, rede privada, metadados da nuvem 169.254.169.254...).
 *
 * Regras, conferidas em CADA salto (inclusive nos redirecionamentos):
 *  - só https, porta padrão, sem usuário/senha no link;
 *  - o host não pode ser um IP escrito direto; precisa ser um domínio da
 *    lista recebida (o próprio domínio ou subdomínio dele);
 *  - o DNS é resolvido por nós DENTRO da conexão (opção `lookup`): se
 *    qualquer endereço for privado ou reservado, a conexão nem abre. Como o
 *    socket usa exatamente o endereço conferido, trocar o DNS entre a
 *    conferência e a conexão (DNS rebinding) não funciona;
 *  - no máximo 3 redirecionamentos, seguidos à mão;
 *  - resposta 200 com Content-Type de áudio (ou octet-stream) e tamanho
 *    dentro do limite (Content-Length e contagem dos bytes);
 *  - os primeiros bytes precisam ter a assinatura de um áudio. Se não
 *    tiverem, o download para ali, sem baixar o resto.
 */
import { request as httpsRequest, type RequestOptions } from "node:https";
import type { ClientRequest, IncomingMessage } from "node:http";
import { lookup as dnsLookup } from "node:dns/promises";
import { BlockList, isIP, type LookupFunction } from "node:net";
import { open, rm } from "node:fs/promises";
import { silentLogger, type Logger } from "../util/logger.ts";
import { HttpError, MusicError } from "./errors.ts";
import { sniffAudioFormat } from "./MusicValidator.ts";

export interface ResolvedAddress {
  address: string;
  family: 4 | 6;
}
export type Resolver = (host: string) => Promise<ResolvedAddress[]>;
export type RequestFn = (url: URL, opts: RequestOptions, cb: (res: IncomingMessage) => void) => ClientRequest;

const systemResolver: Resolver = async (host) => (await dnsLookup(host, { all: true, verbatim: true })).map((a) => ({ address: a.address, family: a.family === 6 ? 6 : 4 }));

/**
 * Faixas que nunca podem ser acessadas (RFC 6890 e afins). Uma lista por
 * família: o BlockList compara IPv4 também com as regras IPv6 de IPv4
 * mapeado (::ffff:0:0/96), o que bloquearia todo IPv4 numa lista só.
 */
const BLOCKED_V4 = new BlockList();
const BLOCKED_V6 = new BlockList();
for (const [net, prefix] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16], ["172.16.0.0", 12],
  ["192.0.0.0", 24], ["192.0.2.0", 24], ["192.88.99.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15],
  ["198.51.100.0", 24], ["203.0.113.0", 24], ["224.0.0.0", 4], ["240.0.0.0", 4],
] as const) BLOCKED_V4.addSubnet(net, prefix, "ipv4");
for (const [net, prefix] of [
  ["::", 128], ["::1", 128],
  // IPv4 dentro de IPv6 (mapeado, compatível, NAT64): bloqueados inteiros.
  ["::ffff:0:0", 96], ["::", 96], ["64:ff9b::", 96], ["64:ff9b:1::", 48],
  ["100::", 64], ["2001::", 32], ["2001:db8::", 32], ["2002::", 16],
  ["fc00::", 7], ["fe80::", 10], ["fec0::", 10], ["ff00::", 8],
] as const) BLOCKED_V6.addSubnet(net, prefix, "ipv6");

/** Endereço privado, local, reservado ou inválido? */
export function isBlockedAddress(ip: string): boolean {
  const fam = isIP(ip);
  if (!fam) return true;
  return fam === 4 ? BLOCKED_V4.check(ip, "ipv4") : BLOCKED_V6.check(ip, "ipv6");
}

/** Normaliza um domínio da lista ("Exemplo.com." → "exemplo.com"); undefined se inválido. */
export function normalizeDomain(d: string): string | undefined {
  const s = d.trim().toLowerCase().replace(/\.$/, "");
  return /^(?=.{1,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(s) ? s : undefined;
}

/** Domínio da lista que cobre o host (ele mesmo ou subdomínio); undefined = fora da lista. */
export function matchDomain(host: string, domains: readonly string[]): string | undefined {
  const h = host.toLowerCase().replace(/\.$/, "");
  return domains.find((d) => h === d || h.endsWith(`.${d}`));
}

const AUDIO_TYPES = /^(audio\/[a-z0-9.+-]+|application\/ogg|application\/octet-stream|binary\/octet-stream)$/;
const REDIRECTS = new Set([301, 302, 303, 307, 308]);
const MAX_REDIRECTS = 3;
const SNIFF_BYTES = 12;

export interface SafeDownloaderOptions {
  logger?: Logger;
  /** Os demais só existem para os testes (servidor local em http). */
  resolve?: Resolver;
  isBlocked?: (ip: string) => boolean;
  request?: RequestFn;
  protocols?: readonly string[];
  /** Portas aceitas; "" = porta padrão do protocolo. */
  ports?: readonly string[];
}

export interface DownloadResult {
  bytes: number;
  /** Domínio da lista que autorizou o link pedido. */
  domain: string;
  contentType: string;
}

const notAllowed = (why: string) => new MusicError("URL_NOT_ALLOWED", why);

export class SafeDownloader {
  private readonly log: Logger;
  private readonly resolve: Resolver;
  private readonly isBlocked: (ip: string) => boolean;
  private readonly request: RequestFn;
  private readonly protocols: readonly string[];
  private readonly ports: readonly string[];

  constructor(opts: SafeDownloaderOptions = {}) {
    this.log = opts.logger ?? silentLogger;
    this.resolve = opts.resolve ?? systemResolver;
    this.isBlocked = opts.isBlocked ?? isBlockedAddress;
    this.request = opts.request ?? ((url, o, cb) => httpsRequest(url, o, cb));
    this.protocols = opts.protocols ?? ["https:"];
    this.ports = opts.ports ?? [""];
  }

  /** Confere um link contra as regras e a lista; devolve o domínio que o autoriza. */
  check(raw: string | URL, domains: readonly string[]): { url: URL; domain: string } {
    let url: URL;
    try {
      url = raw instanceof URL ? raw : new URL(raw);
    } catch {
      throw notAllowed("link inválido");
    }
    if (!this.protocols.includes(url.protocol)) throw notAllowed("protocolo não permitido");
    if (url.username || url.password) throw notAllowed("link com usuário/senha");
    if (!this.ports.includes(url.port)) throw notAllowed("porta não permitida");
    const host = url.hostname.replace(/^\[|\]$/g, "");
    if (isIP(host)) throw notAllowed("IP direto no link");
    const domain = matchDomain(host, domains);
    if (!domain) throw notAllowed("domínio fora da lista");
    return { url, domain };
  }

  /** Baixa `raw` para `destPath` seguindo as regras acima. Lança MusicError/HttpError. */
  async download(raw: string, destPath: string, maxBytes: number, domains: readonly string[], signal?: AbortSignal): Promise<DownloadResult> {
    const first = this.check(raw, domains);
    let url = first.url;
    for (let hop = 0; ; hop++) {
      const res = await this.get(url, signal);
      if (REDIRECTS.has(res.statusCode ?? 0)) {
        res.resume();
        const loc = res.headers.location;
        if (!loc) throw new HttpError(502, "redirecionamento sem destino");
        if (hop >= MAX_REDIRECTS) throw notAllowed("redirecionamentos demais");
        let next: URL;
        try {
          next = new URL(loc, url);
        } catch {
          throw notAllowed("redirecionamento inválido");
        }
        try {
          url = this.check(next, domains).url;
        } catch (e) {
          // Só o host (vem do servidor, não do pedido) para ajustar a lista.
          this.log.warn("download: redirecionamento recusado", { host: next.hostname, reason: (e as Error).message });
          throw e;
        }
        continue;
      }
      return this.save(res, destPath, maxBytes, first.domain);
    }
  }

  private get(url: URL, signal?: AbortSignal): Promise<IncomingMessage> {
    let blocked: MusicError | undefined;
    const lookup: LookupFunction = (hostname, options, cb) => {
      this.resolve(hostname).then(
        (all) => {
          const bad = all.length === 0 || all.some((a) => this.isBlocked(a.address));
          if (bad) {
            blocked = notAllowed(all.length === 0 ? "domínio sem endereço" : "domínio aponta para endereço interno");
            (cb as (e: Error) => void)(blocked);
            return;
          }
          const fam = options.family === 4 || options.family === 6 ? options.family : 0;
          const usable = fam ? all.filter((a) => a.family === fam) : all;
          if (options.all) (cb as (e: null, a: ResolvedAddress[]) => void)(null, usable);
          else (cb as (e: null, a: string, f: number) => void)(null, usable[0]!.address, usable[0]!.family);
        },
        (e: unknown) => (cb as (e: Error) => void)(e instanceof Error ? e : new Error(String(e))),
      );
    };
    return new Promise((resolve, reject) => {
      const req = this.request(
        url,
        {
          method: "GET",
          agent: false,
          lookup,
          headers: { "user-agent": "sticker-bot-music/1.0", accept: "audio/*, application/octet-stream;q=0.8" },
          ...(signal ? { signal } : {}),
        },
        resolve,
      );
      req.on("error", (e) => reject(blocked ?? e));
      req.end();
    });
  }

  private async save(res: IncomingMessage, destPath: string, maxBytes: number, domain: string): Promise<DownloadResult> {
    const status = res.statusCode ?? 0;
    if (status !== 200) {
      res.resume();
      throw new HttpError(status, `HTTP ${status}`);
    }
    const contentType = String(res.headers["content-type"] ?? "").split(";")[0]!.trim().toLowerCase();
    if (!AUDIO_TYPES.test(contentType)) {
      res.destroy();
      throw new MusicError("INVALID_AUDIO", `Content-Type não é de áudio: ${contentType || "ausente"}`);
    }
    const declared = Number(res.headers["content-length"]);
    if (Number.isFinite(declared) && declared > maxBytes) {
      res.destroy();
      throw new MusicError("TOO_LARGE", `arquivo de ${declared} bytes acima do limite`);
    }
    const fh = await open(destPath, "w");
    let total = 0;
    let head: Buffer = Buffer.alloc(0);
    let sniffed = false;
    const sniff = () => {
      sniffed = true;
      if (!sniffAudioFormat(head)) throw new MusicError("INVALID_AUDIO", "assinatura de áudio desconhecida");
    };
    try {
      for await (const chunk of res as AsyncIterable<Buffer>) {
        total += chunk.byteLength;
        if (total > maxBytes) throw new MusicError("TOO_LARGE", "download passou do limite");
        if (!sniffed) {
          head = Buffer.concat([head, chunk]).subarray(0, SNIFF_BYTES);
          if (head.length >= SNIFF_BYTES) sniff();
        }
        await fh.write(chunk);
      }
      if (total === 0) throw new HttpError(502, "arquivo vazio");
      if (!sniffed) sniff();
    } catch (e) {
      res.destroy();
      await fh.close().catch(() => {});
      await rm(destPath, { force: true }).catch(() => {});
      throw e;
    }
    await fh.close();
    return { bytes: total, domain, contentType };
  }
}
