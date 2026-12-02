# Validação da figurinha sonora (campo 26) — registro

Data: 26/11/2026

## Contexto

- **Referência:** o repositório [DavidRamirez206/whatsapp-sound-sticker-bot](https://github.com/DavidRamirez206/whatsapp-sound-sticker-bot), arquivo `src/sticker-audio-patch.js`.
- **Afirmação do repositório:** uma figurinha sonora é um `StickerMessage` com um `AudioMessage` completo no campo protobuf 26 (tag 210). Esse campo não existe no schema do Baileys 7.0.0-rc14.
- **Como o repositório envia a figurinha:**
  1. Envolve `proto.Message.StickerMessage.encode` para acrescentar o campo 26, registrado pelo `fileSha256` da figurinha.
  2. Sobe o áudio e a figurinha com `prepareWAMessageMedia`.
  3. Monta a mensagem com `generateWAMessageFromContent`.
  4. Confere o campo 26 nos bytes codificados.
  5. Envia uma única mensagem com `relayMessage`.
- **Compatibilidade com o nosso build:**
  - O patch funciona, porque `WAProto/index.js:36187` chama `$root.proto.Message.StickerMessage.encode` dinamicamente.
  - O pacote `audio-decode` não está instalado, então a forma de onda precisa ser calculada com ffmpeg.

## Etapa 1: inspetor (feito)

- `src/baileys/rawProto.ts`: leitor de protobuf sem schema. Analisa figurinhas e oculta URLs, chaves e hashes.
- `scripts/baileys-inspect.ts` (`npm run baileys:inspect`):
  - Só lê mensagens, sem enviar nada.
  - Atende apenas os grupos autorizados.
  - Usa a mesma sessão do bot, então o bot precisa estar parado.
- `test/rawProto.test.ts`: 7 testes. Resultado: 90/90 testes (83 originais intactos) e verificação de tipos sem erros.

## Primeira captura (26/11/2026 03:46 UTC)

Figurinha `AC7862111D14B139E144BB40A9BA2DD5`, no grupo autorizado:

- WebP **estático**, 749×750 px, 14 244 bytes (`isAnimated = 0`).
- **Sem campo 26.**
- Único campo fora do schema: `#24 varint = 0`.
- `contextInfo` (#17) traz um sub-campo #74 com um varint e um hash.
- Veredito: figurinha comum, **formato não confirmado**.

Falta saber se essa era a figurinha comum (controle) ou a figurinha sonora.

## Próximo passo

1. Com o inspetor rodando, enviar no grupo uma figurinha que **toca som no celular** (criada no app beta com o recurso).
2. Se o campo 26 for confirmado (AudioMessage válido, áudio baixável e com hash correto), implementar a integração:
   - patch no `encode`;
   - `BaileysChat.sendSoundSticker` com validação antes do envio;
   - `BaileysSoundStickerProvider` com mensagem única;
   - testes;
   - correção do README.
3. Se o campo 26 não for confirmado, não implementar o envio único. A entrega continua sendo figurinha + nota de voz.
4. A funcionalidade só será considerada concluída depois de confirmar que o som toca no WhatsApp.

## Observações

- O `package.json` ganhou `@whiskeysockets/baileys`. A dependência não foi adicionada pelo assistente e não é usada pelo código.
- Há três arquivos vazios na raiz (`node`, `npm`, `sticker-ai@0.1.0`). Nada foi removido.

## Etapa 2: envio em mensagem única (28/11/2026, opção B autorizada)

Implementado com o formato da referência, **ainda não validado no aparelho**. Fica desligado por padrão; para ligar, defina `BAILEYS_SOUND_STICKER=1`.

- `src/baileys/stickerAudioPatch.ts`: patch no `StickerMessage.encode` (campo 26, tag 210).
- `src/baileys/waveform.ts`: forma de onda de 64 barras, calculada com o ffmpeg.
- `BaileysChat.sendSoundSticker`:
  - sobe o áudio e a figurinha;
  - **confere o campo 26 nos bytes antes do envio**;
  - envia uma única mensagem com `relayMessage`.
- `BaileysSoundStickerProvider`:
  - com áudio, envia a figurinha sonora;
  - sem áudio, envia a figurinha comum;
  - se o envio falhar, devolve o erro, **sem enviar a nota de voz em separado**.
- Com a flag ligada, o provider de figurinha + nota de voz não é registrado.
- Testes: 14 novos. Total de 104/104, com os 90 anteriores intactos.

`supportsNativeSoundSticker` continua `false` até o teste real confirmar que o som toca.

## Etapa 4: validação no aparelho (28/11/2026), concluída ✅

- Job `0108c057…`:
  - trecho de 19 s com áudio, entregue com `baileys/sound-sticker` no modo `native_sound_sticker`;
  - **uma única mensagem** (`3EB057BEE787495EB249F7`), com Opus de 105 KB e WebP de 370 KB.
- Confirmado pelo usuário no grupo:
  - a figurinha aparece com o **ícone de som**;
  - o **áudio toca ao tocar nela**.
- Com isso, o campo 26 (tag 210) foi validado na prática.
- Mudanças no código:
  - `supportsNativeSoundSticker` agora é `true`;
  - `BAILEYS_SOUND_STICKER` fica ligado por padrão;
  - o README foi atualizado.

## Correção (29/11/2026): a validação de 28/11 estava incompleta ❌

- **O que aconteceu:** o som tocava só no **celular do bot**, que é quem envia. Quem pediu (e um segundo amigo) recebia figurinha **sem som**. Quando a figurinha era salva e reenviada pelo app, tocava para todos.
- **Diagnóstico:** o inspetor foi ampliado para registrar qualquer mensagem (inclusive o que sai do celular do bot). Ele capturou 5 figurinhas sonoras reenviadas pelo app, todas com a mesma forma:
  ```
  Message
   ├─ #35  messageContextInfo
   └─ #134 envelope → #1 Message → #26 StickerMessage → #26 AudioMessage
  ```
  - o áudio do app não tem `ptt` nem forma de onda;
  - o campo #134 não existe no schema do Baileys (nem no `master` do GitHub, que vai até 114).
- **Causa:** o bot mandava a figurinha direto no `#26` (formato do repositório de referência), sem o envelope `#134`. Sem ele, o app de quem recebe trata como figurinha comum.
- **Correção:**
  - envelope `#134` gravado por patch no `Message.encode`;
  - áudio sem `ptt` e sem forma de onda;
  - conferência antes do envio exige o envelope.
- **Status:** `supportsNativeSoundSticker` volta a `false` até o som tocar **no celular de quem pediu**.
- **Também corrigido:** o filtro do inspetor deixava visível um caminho de mídia no formato `/o1/…`; agora oculta qualquer caminho que comece com `/`.
