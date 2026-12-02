export interface ParsedCommand {
  matched: boolean;
  /** Texto após o comando, sem espaços nas pontas (ex.: "2-6"). */
  args: string;
}

const NO_MATCH: ParsedCommand = { matched: false, args: "" };

/**
 * Reconhece um comando no INÍCIO do texto, sem diferenciar maiúsculas.
 * O comando precisa terminar o texto ou ser seguido de espaço/quebra de linha:
 *   ".sfig"        → { matched, args: "" }
 *   ".SFIG 2-6"    → { matched, args: "2-6" }
 *   ".sfig\n1:05"  → { matched, args: "1:05" }
 *   ".sfigura"     → não reconhece
 *   "olha .sfig"   → não reconhece
 */
export function parseCommand(text: string | undefined, command: string): ParsedCommand {
  if (!text || !command) return NO_MATCH;
  const t = text.trimStart();
  if (t.slice(0, command.length).toLowerCase() !== command.toLowerCase()) return NO_MATCH;
  const rest = t.slice(command.length);
  if (rest !== "" && !/^\s/.test(rest)) return NO_MATCH;
  return { matched: true, args: rest.trim() };
}
