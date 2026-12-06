# Requisitos do comando `.msc` e decisão de escalabilidade

> **Atualização 05/12/2026: a seção 1 está superada.** O `.msc` está em `src/music/` (só local, sem commit). Requisitos atuais:
> - sucesso **somente** quando o áudio é baixado, validado e enviado;
> - fontes: biblioteca local → **Openverse** (única fonte externa de catálogo, sem chave; acervos Jamendo e Wikimedia Commons, licença conferida por faixa) → links diretos de sites liberados, com anti-SSRF. A integração direta com a API do Jamendo foi **removida** em 05/12/2026;
> - **sem YouTube** (nem download, nem link) e sem yt-dlp;
> - sem fonte autorizada, o bot responde "não foi possível obter a música".
>
> Para ligar: `MUSIC_ENABLED=1` (sem chave). As demais variáveis estão em `src/music/config.ts` e no README.

Registro da conversa de 29/11/2026. **Nada disso foi implementado ainda.** Cada mudança será apresentada e só será aplicada com autorização.

---

## 1. Comando `.msc`: busca de música no YouTube

**Objetivo:** a pessoa manda `.msc <nome da música>` no grupo e o bot devolve a música.

**Viabilidade:** sim, tecnicamente funciona.
- **Ressalva:** baixar o áudio do YouTube fere os Termos de Uso do YouTube, e a maioria das músicas tem direitos autorais.
- O risco de bloqueio é do número do bot.
- **O usuário escolheu a RF5a (enviar o áudio) e assumiu esse risco.**

### Requisitos funcionais

| # | Requisito |
|---|---|
| RF1 | **Comando:** texto começando com `.msc` seguido do nome (ex.: `.msc Evidências Chitãozinho`) dispara a busca. `.msc` sozinho responde com a ajuda. |
| RF2 | **Onde funciona:** só nos grupos autorizados (`BAILEYS_GROUP_JIDS`), com as mesmas três barreiras da figurinha. |
| RF3 | **Busca:** busca no YouTube e pega o primeiro resultado que seja música, ignorando lives e vídeos longos. |
| RF4 | **Confirmação:** reage com ⏳ e responde com título, canal e duração antes de enviar. |
| RF5 | **Entrega: RF5a (escolhida).** Áudio OGG/Opus enviado no grupo, respondendo ao pedido. A RF5b (só o link) foi descartada. |
| RF6 | **Limites:** duração máxima configurável (sugestão: 10 min) e arquivo de até 16 MB. Acima disso, responde com o motivo. |
| RF7 | **Sem resultado ou erro:** mensagem clara ("não achei essa música"), sem travar o bot. |

### Requisitos não funcionais

| # | Requisito |
|---|---|
| RNF1 | **Tecnologia:** `yt-dlp` para buscar e baixar, `ffmpeg-static` (já existente) para converter. |
| RNF2 | **Fila:** usa o mesmo limite de 2 tarefas simultâneas da figurinha, com tempo limite de download. |
| RNF3 | **Privacidade:** sem chave de API ou caminhos de mídia nos logs. Arquivos temporários apagados depois do envio. |
| RNF4 | **Abuso:** limite de pedidos por pessoa (sugestão: 3 por minuto). |
| RNF5 | **Isolamento:** módulo separado, sem mexer em `src/media/` nem no fluxo da figurinha. |
| RNF6 | **Testes:** testes do comando, com busca e download simulados, e de limites e erros. Os testes atuais continuam intactos. |

**Critério de aceite:** quem pede manda `.msc <música>` no grupo e recebe, **no celular dele**, a música certa, que toca.

### Decisão pendente antes de implementar

Como instalar o `yt-dlp`:

- **Executável manual (recomendado):**
  - o usuário baixa o `yt-dlp.exe` do site oficial e informa o caminho em `YTDLP_PATH` no `.env`;
  - dá mais controle e é fácil de atualizar quando o YouTube muda algo, o que acontece com frequência.
- **Pacote npm `yt-dlp-exec`:**
  - instala com `npm install`;
  - baixa um executável durante a instalação.

---

## 2. Escalabilidade

### Como está hoje

| Item | Situação | Onde |
|---|---|---|
| Assíncrono | Sim. O Node atende mensagens sem bloquear, e o `ffmpeg` roda em processos separados, com tempo limite. | `src/media/ffmpeg.ts` |
| Fila | Sim, **em memória**: um semáforo deixa no máximo 2 vídeos processando ao mesmo tempo (`MAX_CONCURRENT_JOBS`). Os outros esperam na ordem de chegada. | `src/util/Semaphore.ts`, `src/bot/StickerBot.ts` |
| Estado dos jobs | Em disco, um JSON por job em `data/jobs/`. | `src/storage/JobRepository.ts` |
| Escala horizontal | **Não.** Um processo, uma máquina, sem fila externa. | — |

### Limites conhecidos

- **Se o bot reiniciar, a fila se perde.** Quem estava esperando precisa pedir de novo.
- **Só escala verticalmente:** mais `MAX_CONCURRENT_JOBS` numa máquina com mais CPU.
- **Uma sessão do Baileys aceita uma conexão por vez.** Não dá para ter dois bots com o mesmo número.
- **Aviso de fila incompleto:** o aviso só aparece quando já há alguém esperando, então o 3º pedido não recebe o aviso.

### Decisão (29/11/2026)

- **Não escalar agora.** A fila em memória com 2 vagas atende o volume atual.
- A evolução futura é horizontal: **fila persistente (ex.: Redis) e workers separados**.
  - **1 servidor** mantém a conexão do WhatsApp e põe as tarefas na fila;
  - **N servidores de worker** puxam as tarefas da fila e processam vídeos e músicas.
  - **Não precisa de balanceador de carga:** os workers puxam da fila sozinhos. O balanceador só seria necessário para requisições que chegam de fora, como os webhooks da Cloud API.
- Vale migrar quando houver muitos grupos ou pedidos simultâneos, ou quando o `.msc` começar a disputar as 2 vagas com a figurinha.

**Prioridade:** implementar o `.msc` primeiro. Escala depois.
