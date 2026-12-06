/**
 * HTTP mínimo do módulo (fetch nativo, sem dependências): só a busca no
 * catálogo. Downloads de arquivo passam sempre pelo SafeDownloader. O `fetch` é
 * injetável para os testes. Nenhuma URL é logada aqui (podem conter chaves).
 */
import { HttpError } from "./errors.ts";

export type FetchLike = (url: string, init?: { signal?: AbortSignal }) => Promise<Response>;

export async function fetchJson<T>(fetchFn: FetchLike, url: string, signal?: AbortSignal): Promise<T> {
  const res = await fetchFn(url, signal ? { signal } : undefined);
  if (!res.ok) throw new HttpError(res.status, `HTTP ${res.status}`);
  return (await res.json()) as T;
}
