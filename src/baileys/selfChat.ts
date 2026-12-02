import { isJidGroup, jidNormalizedUser } from "baileys";

/** Identidade do número conectado (sock.user): JID de telefone e, na v7, também o LID. */
export interface SelfIdentity {
  id?: string | null;
  lid?: string | null;
}

/** JIDs do chat "Mensagem para você" do número conectado, sem o sufixo de aparelho (":12"). */
export function selfChatJids(user: SelfIdentity | null | undefined): Set<string> {
  const out = new Set<string>();
  for (const jid of [user?.id, user?.lid]) {
    if (!jid) continue;
    const n = jidNormalizedUser(jid);
    if (n && !isJidGroup(n)) out.add(n);
  }
  return out;
}

/**
 * Conversas autorizadas do canal Baileys: os grupos de BAILEYS_GROUP_JIDS e,
 * SÓ no modo de teste (BAILEYS_SELF_TEST=1), o chat do número conectado
 * consigo mesmo. Nenhuma outra conversa direta é aceita.
 *
 * Usado nas três barreiras (filtro de entrada, StickerBot e envio do
 * BaileysChat), para que as três concordem sobre o que é permitido.
 * A identidade é lida a cada consulta: o socket só a conhece depois de
 * conectar, e ela continua válida após reconexões.
 */
export class ChatAllowlist {
  readonly groups: ReadonlySet<string>;
  readonly selfTest: boolean;
  private readonly user: () => SelfIdentity | null | undefined;

  constructor(groups: ReadonlySet<string>, opts: { selfTest: boolean; user: () => SelfIdentity | null | undefined }) {
    this.groups = groups;
    this.selfTest = opts.selfTest;
    this.user = opts.user;
  }

  isSelfChat(jid: string): boolean {
    return this.selfTest && !!jid && selfChatJids(this.user()).has(jidNormalizedUser(jid));
  }

  /** JID de telefone do próprio número (identificação do remetente nos jobs). */
  selfJid(): string | undefined {
    const id = this.user()?.id;
    return id ? jidNormalizedUser(id) : undefined;
  }

  has(jid: string): boolean {
    return this.groups.has(jid) || this.isSelfChat(jid);
  }
}
