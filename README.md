# Sticker AI 🎬🔊

Bot de WhatsApp que transforma vídeos em **figurinhas animadas com o som original**.

O usuário manda um vídeo (ou GIF) → o bot recorta até **10 s sincronizados** (`MAX_SEGMENT_SECONDS`, padrão 10 = máximo do WhatsApp) de imagem e áudio →
devolve a figurinha:
- **Canal Baileys (grupo):** uma **figurinha sonora** numa única mensagem. O áudio vai embutido e toca ao tocar
  na figurinha. Formato igual ao do app (29/11/2026); **teste no celular de quem pede ainda pendente**.
- **Cloud API:** **figurinha WebP animada** + **som original como nota de voz**, ligada à figurinha.

---

## ⚠️ Status da figurinha sonora nativa na Cloud API (verificado em 25/11/2026)

| Item | Situação |
|---|---|
| Figurinhas com som no app do WhatsApp | Em **beta** (Android 2.26.41.3+), criadas pelo próprio usuário no app |
| Endpoint público na **Cloud API** para enviar figurinha com áudio | **Não existe.** A doc de [Sticker messages](https://developers.facebook.com/documentation/business-messaging/whatsapp/messages/sticker-messages/) só aceita `sticker: { id \| link }` de um WebP; o [changelog](https://developers.facebook.com/documentation/business-messaging/whatsapp/changelog) não menciona o recurso |
| O que a Cloud API entrega hoje | **Modo alternativo**: figurinha animada + nota de voz (OGG/Opus, `voice: true`) respondendo à figurinha |
| Suporte nativo declarado na Cloud API | **Não.** O `NativeSoundStickerProvider` existe, mas se declara indisponível |
| Canal Baileys | **Em validação.** Figurinha sonora em mensagem única, no formato do app (seção 4) |

O canal da Cloud API **não usa APIs privadas** e **não simula sucesso**. Ele só vai declarar suporte nativo
quando houver uma integração oficial (ver "Ativar o modo nativo no futuro"). A figurinha sonora existe só no
canal Baileys, que não é oficial.

---

## Como funciona

```
WhatsApp ──webhook──▶ server.ts ──▶ StickerBot
                                      │ 1. baixa o vídeo (Cloud API /media)
                                      ▼
                         SoundStickerComposer  (motor de mídia — não sabe nada de entrega)
                          ├─ SegmentSelector     trecho ≤ 10 s (legenda "3", "1:05", "2-6")
                          ├─ AnimationProcessor  WebP animado 512×512, ≤ 500 KB (executa as codificações)
                          │   └─ EncodeRatePlanner  decide fps/qualidade pelo tamanho medido (lógica pura)
                          ├─ stickerFrameFilter  enquadramento único 512×512 (STICKER_FIT: encaixe | corte)
                          ├─ AudioExtractor      MESMO trecho → WAV mono 48 kHz (+ detecção de silêncio)
                          ├─ AudioProcessor      OGG/Opus mono, loudness −16 LUFS, micro-fades
                          ├─ StickerValidator    parse real do WebP/Ogg: tamanho, dimensão, ≤ 10 s, quadros ≥ 8 ms, sincronia
                          └─ QualityMeter        SSIM/PSNR contra o original (opcional: STICKER_QUALITY_METRICS=1)
                                      │ SoundStickerPackage
                                      ▼
                         StickerDeliveryService ──▶ SoundStickerDeliveryProvider (interface)
                                                     ├─ NativeSoundStickerProvider       (indisponível)
                                                     └─ SeparateStickerAndAudioProvider  (ativo)
```

- **Sincronia:** animação e áudio usam o mesmo `-ss/-t`. Se o áudio original acabar antes do
  vídeo, ele é completado com silêncio. O validador recusa diferenças acima de 250 ms
  (nos testes a diferença fica em ~1 ms).
- **Limites do WhatsApp** (github.com/WhatsApp/stickers): 512×512, ≤ 500 KB, ≤ 10 s, quadros ≥ 8 ms.
- **Enquadramento (`STICKER_FIT`)**, sempre em 512×512:
  - `encaixe` (padrão): o vídeo aparece **inteiro**, centralizado, com fundo transparente, como as
    primeiras figurinhas e o criador de figurinhas do WhatsApp. Nas medições, a área transparente
    deixou o arquivo 28–45% menor (pouco ou médio movimento), e o bot usa essa sobra para subir fps e qualidade.
  - `corte` (backup): amplia até preencher o quadrado e corta as bordas do vídeo.
    Para voltar: `STICKER_FIT=corte` no `.env` e reinicie o bot.
- **Qualidade x tamanho:** o `EncodeRatePlanner` escolhe o fps mais alto (15, 12, 10 ou 8) que
  ainda mantém qualidade libwebp ≥ 20. Ele prevê o tamanho com um modelo medido e confere cada tentativa
  (no máximo 6; nos testes, 2 ou 3). A imagem fica sempre em 512 px cheios.
  Esse critério foi o que maximizou o SSIM contra o original a 30 fps (nitidez + fluidez) em
  conteúdos de pouco, médio e muito movimento.
- **Muito movimento:** se nem 8 fps com qualidade 20 cabem em 10 s, o trecho é reduzido só até
  onde cabe (calculado pelo custo medido por segundo), com **no mínimo 6 s**. Abaixo disso, a
  figurinha sai com 6 s e aceita fps (8 ou 6) e qualidade menores. Áudio e vídeo são refeitos juntos
  e a figurinha é enviada sem mensagem extra; a redução fica registrada no `job.json` (`limitedBy`)
  e no relatório 🧪. Conteúdo impossível (ruído puro) recebe erro explícito.
- **Métricas:** `job.json` registra os parâmetros do ffmpeg, as tentativas (fps, qualidade, tamanho, tempo)
  e a resolução/fps de origem. Com `STICKER_QUALITY_METRICS=1`, registra também SSIM/PSNR
  (custa ~5 s e ~150 MB de memória por figurinha).
- **ProcessingJob:** cada job salva `job.json` com os metadados de **animação** e de **áudio**
  separados (tamanho, duração, quadros, fps, canais, pico em dB, sha256 etc.), o trecho
  escolhido, os `wamid` enviados e os **status reais** que chegam pelo webhook
  (sent/delivered/read/failed).
- **Áudio mudo ou ausente:** envia só a figurinha e avisa o usuário.

## Requisitos

- Node.js ≥ 22.18 (roda TypeScript direto, sem build). Testado com o 24.
- ffmpeg/ffprobe vêm pelo npm (`ffmpeg-static`, `ffprobe-static`). Para usar outros binários,
  defina `FFMPEG_PATH` / `FFPROBE_PATH`.

```bash
npm install
cp .env.example .env    # preencha as credenciais
npm test                # 83 testes (unidade + integração com vídeos reais gerados pelo ffmpeg)
npm run typecheck
```

## Uso

### 1. Testar o motor localmente (sem WhatsApp)

```bash
npm run cli -- meu-video.mp4 --start 2 --out ./saida
# gera saida/sticker.webp, saida/audio.ogg e saida/job.json
```

### 2. Rodar o bot

1. No [Meta for Developers](https://developers.facebook.com/), crie um app com o produto WhatsApp e pegue
   `WHATSAPP_ACCESS_TOKEN` (de preferência um token permanente de *System User*),
   `WHATSAPP_PHONE_NUMBER_ID` e o `WHATSAPP_APP_SECRET`.
2. `npm start` (porta `PORT`, padrão 3000).
3. Exponha a porta com HTTPS (ex.: `cloudflared tunnel --url http://localhost:3000` ou ngrok).
4. Em **WhatsApp → Configuração → Webhook**, use a URL `https://SEU-HOST/webhook` e o
   `WHATSAPP_VERIFY_TOKEN`, e assine o campo **messages**.
5. `GET /health` mostra o provider ativo e `nativeSoundStickers: false`.

### 3. Teste real de envio (critério de aceitação)

```bash
npm run smoke:send -- meu-video.mp4 --to 5511999999999
```

> O destinatário precisa ter mandado uma mensagem para o número do bot nas **últimas 24 h**
> (janela de atendimento). Sem isso, a Meta recusa mensagens livres.

O script envia de verdade, imprime os `wamid` e um checklist para conferir no aparelho.
O aceite da API **não prova a entrega**: a confirmação vem do aparelho e dos webhooks de status.

### 4. Integração adicional via Baileys (grupo)

> ⚠️ O **Baileys não é oficial** e usar a conta assim viola os Termos do WhatsApp. O número pode ser
> banido. Use **somente um número secundário dedicado**. A Cloud API continua disponível e independente.

O bot responde **apenas nos grupos autorizados**, a vídeos cuja legenda começa com `.sfig`:

1. No `.env`, deixe `BAILEYS_GROUP_JIDS` vazio por enquanto e rode:
   ```bash
   npm run baileys:groups
   ```
   Escaneie o QR Code com o WhatsApp **do número do bot** (Aparelhos conectados → Conectar aparelho).
   O script lista os grupos e os JIDs (`…@g.us`).
2. Copie o JID para `BAILEYS_GROUP_JIDS` (vários grupos: separados por vírgula).
3. Rode `npm run start:baileys`.

No grupo:

| Mensagem | O que acontece |
|---|---|
| vídeo/GIF com legenda `.sfig` | **figurinha sonora** (uma mensagem, o som toca ao tocar nela), citando o vídeo. Sem áudio: figurinha comum |
| `.sfig 3`, `.sfig 1:05`, `.sfig 2-6` | escolhe o trecho (até 10 s) |
| texto `.sfig` | ajuda |
| qualquer outra coisa | ignorada (sem leitura, download ou resposta) |

Garantias:
- **Três barreiras de grupo:** o filtro de entrada (que valida o grupo antes de ler o conteúdo), o `allowedChats`
  do bot e o bloqueio de envio no `BaileysChat`. Nada é enviado para outro grupo ou conversa.
- **Figurinha sonora nativa** (`native_sound_sticker`):
  - Mesmo formato que o app do WhatsApp envia (capturado em 29/11/2026 com `npm run baileys:inspect`):
    `Message #134 (envelope) → #1 Message → #26 StickerMessage → #26 AudioMessage` (OGG/Opus, sem ptt e sem
    forma de onda). Os campos #134 e #26 da figurinha ficam fora do schema do Baileys 7.0.0-rc14 e são gravados
    por patches no `encode` (`src/baileys/stickerAudioPatch.ts`).
  - Sem o envelope #134 o som toca só no celular do bot; quem recebe vê figurinha comum (erro de 28/11/2026).
  - O bot confere os bytes antes de enviar. Sem o envelope ou sem o áudio, nada é enviado.
  - Não há envio separado de áudio como alternativa.
  - `BAILEYS_SOUND_STICKER=0` volta ao modo figurinha + nota de voz.
- **Sessão protegida:** a sessão fica em `data/baileys-auth/` (fora do git). O QR vai só para o terminal, e os logs
  internos do Baileys passam por um filtro que repassa apenas texto, nunca chaves ou credenciais.
- **Uma conexão por vez:** não rode `baileys:groups` junto com `start:baileys`, porque a mesma sessão aceita só
  uma conexão aberta.
- **Sessão desconectada no celular:** apague `data/baileys-auth/` e leia o QR de novo.

### Modo de teste no próprio número (`BAILEYS_SELF_TEST=1`)

Para testar sem incomodar o grupo: abra no celular do bot a conversa **"Mensagem para você"**
(seu próprio número) e mande um vídeo com a legenda `.sfig` (aceita os mesmos trechos: `.sfig 2-8`).

- O vídeo passa pelo **mesmo pipeline** dos grupos (mesmo bot, composer e entrega).
- A figurinha volta **no mesmo chat**, seguida de um **relatório 🧪** com trecho, duração, quadros, fps,
  resolução, tamanho, diferença áudio/animação e tentativas de codificação. Com
  `STICKER_QUALITY_METRICS=1`, o relatório inclui SSIM/PSNR.
- Só o chat do número **consigo mesmo** é liberado. Conversas com outras pessoas continuam bloqueadas.
  Nos grupos, mensagens do próprio número continuam dependendo de `BAILEYS_ALLOW_FROM_ME`.
- **Sem loop:** só mensagens novas (`notify`) são processadas, e todo id enviado pelo bot é registrado
  e descartado se voltar como eco. As respostas nunca começam com o comando, e cada id é processado uma vez.
- O som de figurinha sonora tocar **no seu próprio celular** não prova que toca para os outros
  membros do grupo (histórico de 28/11/2026). Confirme no grupo, com outra pessoa.

## Comandos na legenda do vídeo

| Legenda | Trecho |
|---|---|
| *(vazia)* | 0 s → 10 s |
| `3` | 3 s → 13 s |
| `1:05` | 1min05 → 1min15 |
| `2-6`, `2 a 6`, `de 2 até 6` | 2 s → 6 s |

## Ativar o modo nativo no futuro

Basta implementar o provider, sem mexer no motor de mídia:

1. Meta publica o endpoint e o formato oficial de figurinha com áudio.
2. Implemente `deliver()` em `src/delivery/NativeSoundStickerProvider.ts` usando o
   `SoundStickerPackage` (WebP e OGG já prontos e validados). Ajuste o `AnimationProcessor`
   ou o `AudioProcessor` se o formato exigir outros limites.
3. Rode o `smoke:send` e confirme no aparelho que **o áudio toca ao tocar no ícone de som**.
4. Só então faça `availability()` retornar `available: true, supportsNativeSoundSticker: true`.
   O `StickerDeliveryService` passa a preferir o nativo automaticamente
   (a ordem dos providers está em `src/app.ts`).

## Estrutura

```
src/
  app.ts                         composition root
  server.ts                      HTTP: /webhook (verificação + HMAC) e /health
  config.ts
  domain/types.ts                ProcessingJob, AnimationMetadata, AudioMetadata, SoundStickerPackage
  media/                         motor de mídia (independente de entrega)
  delivery/                      SoundStickerDeliveryProvider + implementações + serviço
  whatsapp/                      CloudApiClient (somente endpoints públicos) e parser de webhook
  storage/JobRepository.ts       jobs em data/jobs/<id>/ (limpeza após RETENTION_HOURS)
  bot/StickerBot.ts              conversa com o usuário, fila, deduplicação, reações ⏳ ✅ ❌
  baileys/                       integração adicional: inbound, BaileysChat, provider, conexão, app
  baileys-main.ts                entrada do canal Baileys (npm run start:baileys)
scripts/baileys-groups.ts        lista os grupos do número do bot
scripts/process-local.ts         CLI local
scripts/smoke-send.ts            teste real de envio
test/                            node:test
```

## Segurança e robustez

- Assinatura `X-Hub-Signature-256` validada em tempo constante e corpo limitado a 1 MB.
- O token só é enviado a hosts da Meta ao baixar mídia, e o tamanho é limitado (20 MB).
- ffmpeg roda sem shell, com timeout.
- Webhooks duplicados são ignorados, e há no máximo `MAX_CONCURRENT_JOBS` jobs de mídia em paralelo.
- `POST /messages` **não** é repetido em erro ambíguo (5xx/rede), para não duplicar mensagens.
  Só é repetido em recusa explícita por limite de taxa. Uploads e GETs têm retry com backoff.
- O vídeo original é apagado logo após o processamento.
#   b o t f i g u r i n h a s  
 #   b o t f i g u r i n h a s  
 