/**
 * Política de licença: decide se uma faixa pode ser baixada e reenviada no
 * WhatsApp, e se pode ser modificada (conversão/normalização).
 *
 * Aceita: Creative Commons (BY, BY-SA, BY-NC, BY-NC-SA, BY-ND, BY-NC-ND) e
 * CC0/domínio público. O bot não é comercial, então NC é aceita. ND = sem
 * obras derivadas: a faixa é enviada SEM modificação. Licença ausente ou
 * desconhecida é recusada. Arquivo da biblioteca do dono do bot é aceito
 * (o dono declara ter o direito ao colocá-lo lá). Link direto só de site que
 * o administrador colocou na lista (MUSIC_DIRECT_URL_DOMAINS): a liberação
 * é dele.
 */
export type License =
  | { kind: "cc"; code: string; version?: string; url: string; nonCommercial: boolean; noDerivatives: boolean; shareAlike: boolean }
  | { kind: "cc0"; url: string }
  | { kind: "owner" }
  | { kind: "site"; domain: string };

const CC_CODES = new Set(["by", "by-sa", "by-nc", "by-nc-sa", "by-nd", "by-nc-nd"]);

/** Lê a URL de uma licença Creative Commons. Desconhecida → undefined. */
export function parseLicenseUrl(url: string | undefined): License | undefined {
  if (!url) return undefined;
  const u = url.trim().toLowerCase();
  if (/creativecommons\.org\/(publicdomain\/zero|publicdomain\/mark)\//.test(u)) return { kind: "cc0", url: url.trim() };
  const m = /creativecommons\.org\/licenses\/([a-z-]+)\/(\d+(?:\.\d+)?)?/.exec(u);
  if (!m || !CC_CODES.has(m[1]!)) return undefined;
  const code = m[1]!;
  return {
    kind: "cc",
    code,
    ...(m[2] ? { version: m[2] } : {}),
    url: url.trim(),
    nonCommercial: code.includes("nc"),
    noDerivatives: code.includes("nd"),
    shareAlike: code.includes("sa"),
  };
}

/** Pode baixar e reenviar pelo WhatsApp (uso não comercial, com créditos)? */
export function allowsRedistribution(l: License | undefined): boolean {
  return !!l;
}

/** Pode converter/normalizar? (ND: não) */
export function allowsModification(l: License | undefined): boolean {
  return !!l && !(l.kind === "cc" && l.noDerivatives);
}

/** Texto curto da licença para os créditos. */
export function licenseLabel(l: License | undefined): string {
  if (!l) return "licença desconhecida";
  if (l.kind === "owner") return "biblioteca do bot";
  if (l.kind === "site") return `site liberado pelo administrador (${l.domain})`;
  if (l.kind === "cc0") return `CC0 / domínio público (${l.url})`;
  const code = (l.code ?? "").toUpperCase();
  return `CC ${code || "CC"}${l.version ? ` ${l.version}` : ""}${l.url ? ` (${l.url})` : ""}`;
}
