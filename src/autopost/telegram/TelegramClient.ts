/**
 * Cliente mínimo da Bot API oficial do Telegram (só leitura de pacotes de
 * figurinhas). O token vai na URL da API, então NENHUMA URL é logada nem
 * incluída em mensagens de erro.
 */

export type FetchLike = (url: string, init?: { signal?: AbortSignal }) => Promise<Response>;

export interface TelegramSticker {
  file_id: string;
  file_unique_id: string;
  width: number;
  height: number;
  is_animated: boolean;
  is_video: boolean;
}

export interface TelegramStickerSet {
  name: string;
  title: string;
  stickers: TelegramSticker[];
}

export class TelegramError extends Error {
  readonly status: number | undefined;
  constructor(message: string, status?: number) {
    super(message);
    this.name = "TelegramError";
    this.status = status;
  }
}

const API = "https://api.telegram.org";

export interface TelegramClientOptions {
  token: string;
  fetch?: FetchLike;
  timeoutMs?: number;
  /** Tamanho máximo de um arquivo baixado (padrão 1 MB; figurinha estática tem até 512 KB). */
  maxFileBytes?: number;
}

export class TelegramClient {
  private readonly token: string;
  private readonly fetchFn: FetchLike;
  private readonly timeoutMs: number;
  private readonly maxFileBytes: number;

  constructor(o: TelegramClientOptions) {
    if (!/^\d+:[\w-]{20,}$/.test(o.token)) throw new TelegramError("TELEGRAM_BOT_TOKEN com formato inválido");
    this.token = o.token;
    this.fetchFn = o.fetch ?? ((url, init) => fetch(url, init));
    this.timeoutMs = o.timeoutMs ?? 20_000;
    this.maxFileBytes = o.maxFileBytes ?? 1024 * 1024;
  }

  /** Requisição sem vazar o token: erros de rede viram uma mensagem genérica. */
  private async request(url: string, what: string): Promise<Response> {
    let res: Response;
    try {
      res = await this.fetchFn(url, { signal: AbortSignal.timeout(this.timeoutMs) });
    } catch (e) {
      const name = (e as Error)?.name === "TimeoutError" ? "tempo esgotado" : "falha de rede";
      throw new TelegramError(`Telegram ${what}: ${name}`);
    }
    return res;
  }

  private async call<T>(method: string, params: Record<string, string>): Promise<T> {
    const qs = new URLSearchParams(params).toString();
    const res = await this.request(`${API}/bot${this.token}/${method}?${qs}`, method);
    let body: { ok?: boolean; result?: T; description?: string; error_code?: number };
    try {
      body = (await res.json()) as typeof body;
    } catch {
      throw new TelegramError(`Telegram ${method}: resposta inválida (HTTP ${res.status})`, res.status);
    }
    if (!body.ok || body.result === undefined) {
      const desc = String(body.description ?? "erro").replaceAll(this.token, "<token>").slice(0, 200);
      throw new TelegramError(`Telegram ${method}: ${desc}`, body.error_code ?? res.status);
    }
    return body.result;
  }

  getStickerSet(name: string): Promise<TelegramStickerSet> {
    return this.call<TelegramStickerSet>("getStickerSet", { name });
  }

  /** Baixa o arquivo para a memória (nunca para o disco), com limite de tamanho. */
  async downloadFile(fileId: string): Promise<Buffer> {
    const file = await this.call<{ file_path?: string; file_size?: number }>("getFile", { file_id: fileId });
    if (!file.file_path || !/^[\w./-]+$/.test(file.file_path)) throw new TelegramError("Telegram getFile: caminho de arquivo inválido");
    if ((file.file_size ?? 0) > this.maxFileBytes) throw new TelegramError("Telegram: arquivo grande demais");
    const res = await this.request(`${API}/file/bot${this.token}/${file.file_path}`, "download");
    if (!res.ok) throw new TelegramError(`Telegram download: HTTP ${res.status}`, res.status);
    const declared = Number(res.headers.get("content-length") ?? 0);
    if (declared > this.maxFileBytes) throw new TelegramError("Telegram: arquivo grande demais");
    const data = Buffer.from(await res.arrayBuffer());
    if (data.length > this.maxFileBytes) throw new TelegramError("Telegram: arquivo grande demais");
    return data;
  }
}

/** Aceita o nome do pacote ou o link t.me/addstickers/<nome>. */
export function parsePackName(input: string): string | undefined {
  const s = input.trim();
  const m = /^(?:https?:\/\/)?(?:t\.me|telegram\.me)\/addstickers\/([A-Za-z0-9_]+)\/?$/i.exec(s);
  const name = m ? m[1]! : s;
  return /^[A-Za-z0-9_]{1,64}$/.test(name) ? name : undefined;
}
