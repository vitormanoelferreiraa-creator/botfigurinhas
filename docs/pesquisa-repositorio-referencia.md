# Pesquisa: repositório de referência `yusufadji/whatsapp-sticker-generator`

Data: 2026-12-04 · Etapa: pesquisa e auditoria (nada foi alterado no Sticker AI)

**Conclusão:** o projeto externo não tem nenhuma técnica de qualidade que o Sticker AI não faça melhor, e o algoritmo adaptativo dele tem um bug grave, confirmado rodando o ffmpeg. As melhorias reais para o nosso projeto estão nos pontos já levantados no benchmark (enquadramento, duração × orçamento e a política `LONG_MOTION`). Desse repositório só vale a pena testar um parâmetro do encoder.

Os testes usaram o ffmpeg 6.1.1 do próprio projeto (`ffmpeg-static`), numa pasta temporária fora do repositório.

---

## 1. Arquitetura do projeto externo

O projeto tem 760 linhas de Python em três arquivos:

| Arquivo | Papel |
|---|---|
| `main.py` (479 linhas) | Interface gráfica: arrastar e soltar, prévia dos quadros, seletor de trecho, botão de lote, log e cancelamento |
| `src/video_processor.py` | `get_video_duration`, `extract_video_frames` e `render_sticker`, que concentra todo o algoritmo |
| `src/helpers.py` | `run_proc_and_wait` (chama o ffmpeg sem mostrar a saída), `fmt_ts` e `check_ffmpeg` |

- **Dependências:** OpenCV, NumPy, Pillow, tkinterdnd2 e o FFmpeg instalado no sistema.
- **Ausências:** não há áudio, metadados EXIF, testes nem validação do WebP gerado.
- **Changelog:** a v2.0.0 é de 30/04/2026, e as três versões têm essa mesma data.

## 2. Fluxo completo de processamento

1. **Entrada:** o arquivo solto na janela é lido inteiro pelo OpenCV e todos os quadros ficam na memória (`video_processor.py:28-52`). Um vídeo 1080p de 1 minuto ocupa cerca de 11 GB.
2. **Trecho:** é escolhido pelo índice do quadro dividido por `CAP_PROP_FPS` (`main.py:260-261`). A conta erra em vídeos com fps variável e não há limite de 10 s. No modo lote, o vídeo inteiro é usado (`main.py:345-346`).
3. **Comando** (`video_processor.py:106-112`):
   ```
   ffmpeg -y -i IN -ss S -to E -vf "crop='min(iw,ih)':'min(iw,ih)',scale=512:512,fps=30"
          -c:v libwebp -loop 0 -lossless 0 -qscale Q -an OUT
   ```
   - **Busca:** o `-ss` vem depois do `-i`, então o ffmpeg decodifica desde o início do vídeo a cada tentativa. O corte fica preciso, mas é lento.
   - **Corte:** é sempre quadrado e centralizado. Os pixels não quadrados (SAR) são ignorados.
   - **Redimensionamento:** usa o bicúbico padrão do ffmpeg.
   - **FPS:** fixo em 30 e aplicado depois do scale, então todos os quadros da fonte são redimensionados antes de serem descartados.
   - **Encoder:** é o `libwebp` (estático) em vez do `libwebp_anim`. Cada quadro é uma imagem completa e independente (150 de 150 quadros inteiros no teste). Ficou cerca de 9% maior que o `libwebp_anim` no mesmo teste.
   - **Cor:** a imagem entra em yuv420p direto no libwebp. Fontes em BT.709 (vídeo HD) ficam com a cor deslocada, o problema já documentado em `stickerFrame.ts:363-365` (cerca de 11 dB de PSNR).
   - **Qualidade:** o único controle é o `-qscale`, que funciona como `-quality`: 20 gerou 734 KB, 60 gerou 1.257 KB e 90 gerou 2.324 KB.
4. **Tamanho:** é medido com `os.path.getsize`. O limite fixo é 500 KB (`main.py:18`).
5. **Erros e temporários:** a saída do ffmpeg é descartada, então não há diagnóstico. No cancelamento, o processo recebe `terminate()` sem espera, e no Windows o arquivo ainda aberto pode ficar no disco. O nome de saída usa um timestamp com precisão de segundos, então dois arquivos do lote podem se sobrescrever.

## 3. Como funciona a "Adaptive Quality Search" (`video_processor.py:93-219`)

- **Primeiro passo acima do limite:** usa `q = q / (tamanho/alvo)^0.6`. É uma heurística sem base: o comentário diz que o fator é 0,8, e o código usa 0,6.
- **Passos seguintes:** faz uma secante linear entre as duas últimas tentativas inseridas no dicionário. Não usa um intervalo garantido entre "cabe" e "não cabe".
- **Abaixo de 480 KB:** sobe de 2 em 2 ou pela secante. Os 480 KB estão fixos no código e não acompanham o `target_size`.
- **Parada:** termina se a qualidade cair entre 480 e 500 KB, se repetir uma qualidade já tentada ou após 40 iterações.
- **Melhor resultado:** guarda só o número da qualidade. O arquivo é sobrescrito a cada tentativa (o comentário da linha 142 confirma).

**Análise matemática.** O tamanho cresce de forma aproximadamente exponencial com a qualidade, com ln(tamanho) quase linear. Para uma curva assim:
- **Extrapolando** a partir de dois pontos acima do alvo, a secante linear erra para menos e o arquivo continua grande demais, o que gera iterações extras.
- **Interpolando** dentro do intervalo, ela é conservadora.

A busca sempre termina, porque as qualidades são inteiras, não se repetem e há o teto de 40 iterações. Mas não há garantia de chegar à melhor qualidade. O nosso modelo em ln(tamanho) (`EncodeRatePlanner.ts:320-332`) é o correto para essa curva.

## 4. Bugs e limitações confirmados

**Bug 1, crítico: `cmd[-5] = str(best_quality)` (linha 208).** Contando do fim da lista:

| Índice | Valor |
|---|---|
| `-1` | `OUT` |
| `-2` | `-an` |
| `-3` | Q |
| `-4` | `-qscale` |
| `-5` | **o valor de `-lossless`** |

O código altera o valor do `-lossless`, não a qualidade. Reproduzido com o comando exato:

```
Value 55.000000 for parameter 'lossless' out of range [0 - 1]
Error while opening encoder ...  → rc=127, arquivo final = 0 bytes
```

- O código ignora o código de saída e retorna sucesso com `best_size_kb`. No modo lote, a verificação `size_kb > 500` usa esse mesmo valor informado e não pega a falha.
- Se `best_quality == 1`, o comando vira `-lossless 1` e o resultado é um arquivo sem perdas de 8,2 MB, tratado como sucesso.

**Bug 2:** a condição `current_quality != best_quality` compara a próxima qualidade planejada, não a última codificada:
- Regera o arquivo (e o destrói pelo bug 1) quando a última codificação já era a melhor.
- Deixa de regerar quando o arquivo no disco é a tentativa grande demais.

**Simulação.** O controle da busca foi portado para Python com lógica idêntica, trocando o ffmpeg por um modelo de tamanho com ruído; 20 mil casos. A distribuição de entrada é suposição, então os números são ilustrativos:

| Resultado | Frequência |
|---|---|
| Sucesso direto (480–500 KB) | 32,6% |
| Sai do loop sem regerar | 31,2% (dos quais ~8,5% entregam o arquivo grande demais) |
| Falha, não coube nem em q=1 | 28,3% (o vídeo inteiro a 30 fps) |
| **Arquivo de 0 bytes por causa do bug 1** | **7,8%** (em 79% desses, a última codificação já era a melhor) |

Codificações por figurinha: média de 4,2, p95 de 7 e máximo de 16, cada uma a 30 fps.

## 5. Comparação com o Sticker AI

**O que o nosso projeto já faz melhor:**

| Aspecto | Externo | Sticker AI |
|---|---|---|
| Busca | 1D (só qualidade), secante linear | 2D (fps × qualidade), modelo log-linear medido, piso de qualidade |
| Melhor versão | Regera o arquivo (com bug) | Cada tentativa tem arquivo próprio e a melhor é **renomeada**, sem recodificar (`AnimationProcessor.ts:131-139`) |
| Encoder | `libwebp`, só quadros inteiros | `libwebp_anim`, com diferenças entre quadros |
| Cor e redimensionamento | yuv420p direto e bicúbico | RGBA com lanczos (`stickerFrame.ts:361-374`) |
| Duração | Sem limite | 10 s, com redução explícita (`SoundStickerComposer.ts:153-169`) |
| Validação | Só o tamanho | Parse RIFF: dimensões, quadros, duração, quadro ≥ 8 ms e sincronia com o áudio (`StickerValidator.ts`) |
| Busca no vídeo | `-ss` depois do `-i` (lento) | `-ss` antes do `-i`, mesmo corte do áudio (`AnimationProcessor.ts:95-97`) |
| Erros | Saída descartada | stderr guardado, timeout com SIGKILL, `StickerError` com mensagem ao usuário |

**Compressão repetida:** não existe no nosso pipeline.
- **Vídeo:** sai da fonte direto para o WebP, com uma única geração com perdas por tentativa.
- **Áudio:** vai da fonte para WAV PCM (sem perdas) e depois para Opus, também uma única geração com perdas.

**Onde perdemos qualidade ou CPU:**
1. **Enquadramento** (já sabido): o modo "encaixe" usa só 56% da área em vídeo 16:9. O externo sempre corta, preenchendo o quadro inteiro. É a principal diferença visual a favor dele, e não tem a ver com o algoritmo.
2. **Orçamento de 10 s** (já sabido): é a causa principal da perda de qualidade.
3. **`LONG_MOTION_RATE_POLICY`** com q0 e o problema de arquivo abaixo do aproveitável (já sabido).
4. **CPU:** cada tentativa decodifica, ajusta o fps e redimensiona a fonte de novo. São até 6 codificações, e mais se houver troca de política ou redução de duração.
5. **CPU:** a cada nova tentativa do composer, o áudio é extraído e codificado de novo (`SoundStickerComposer.ts:145-147`), mesmo quando só a animação estourou o limite. Não afeta a qualidade.

**Parâmetros do FFmpeg:** estão adequados. O `-quality` equivale ao `-qscale`, e o `compression_level 4` já foi medido. Uma opção que não usamos e merece medição é o `cr_threshold`/`cr_size` do libwebp, que não reenvia blocos que quase não mudaram entre quadros. O projeto externo também não usa.

## 6. Técnicas que merecem ser aproveitadas

Nenhum trecho de código. Como ideias:
- **Prévia do quadro ou trecho antes de gerar:** nosso análogo é a legenda com o tempo. Uma prévia em chat é questão de produto, não de qualidade.
- **Mirar perto do limite (96–100%):** já fazemos isso com `targetFill: 0.96`.

## 7. Técnicas que não devem ser copiadas

- **A busca adaptativa** (bugs 1 e 2, secante em espaço linear, 480 KB fixo).
- **Os 30 fps fixos:** gastam o orçamento em fluidez. Nossas medições indicam 8–15 fps.
- **O `libwebp` estático, yuv420p direto e scale bicúbico.**
- **Carregar todos os quadros na memória.** Seria inviável na Discloud.
- **Descartar a saída de erro e ignorar o código de saída do ffmpeg.**

## 8. Possíveis melhorias para o nosso projeto (para discutir; nada implementado)

| # | Ideia | Ganho esperado | Precisa medir? |
|---|---|---|---|
| A | Decisão duração × enquadramento (corte vs encaixe) | Maior ganho visual | Já medido; falta decisão |
| B | Corrigir ou rever a `LONG_MOTION` (q0, arquivo abaixo do aproveitável) | Evita as piores saídas | Sim |
| C | Testar `cr_threshold`/`cr_size` no `libwebp_anim` | Bytes a menos em cenas paradas, que viram mais qualidade | Sim (SSIM com o `QualityMeter`) |
| D | Decodificar e redimensionar uma vez só e reaproveitar nas tentativas | CPU, sem mudar a qualidade | Sim (disco: ~150–300 MB por job em RGBA bruto) |
| E | Não refazer o áudio nas novas tentativas do composer | CPU | Não |

## 9. Dependências, custos e compatibilidade

- **Stack:** Node, TypeScript, ffmpeg-static 6.1.1 e Baileys. Tudo o que vale aproveitar é só parâmetro do ffmpeg ou lógica pura. Nada exige Python, OpenCV ou NumPy, e nada mexe em áudio, Baileys ou autenticação.
- **Custo do externo:** 4 a 7 codificações típicas a 30 fps, com decodificação desde o início do vídeo em cada uma — bem mais pesado que as nossas, no máximo 6 a 8–15 fps. Na Discloud (2 GB, 2 jobs simultâneos), adotar a abordagem dele aumentaria a CPU por figurinha.
- **Licença MIT:** permite reutilizar, modificar e usar comercialmente. A única obrigação é incluir o aviso de copyright ("© 2024 Yusuf Bhaskara Adji") e o texto da licença em cópias ou partes substanciais do código. Ideias e algoritmos reimplementados sem copiar código não geram essa obrigação. Como a recomendação é não copiar código, não há obrigação prática.

## 10. Conclusão técnica

A afirmação do README de que usa "mathematical interpolation to find the highest quality" não se sustenta:
- A interpolação é linear sobre uma relação exponencial.
- Não mantém um intervalo garantido entre "cabe" e "não cabe".
- A restauração da melhor versão está quebrada e, em cerca de 8% dos casos simulados, entrega um arquivo de 0 bytes como sucesso.

O nosso `EncodeRatePlanner` com o `AnimationProcessor` já é superior em modelo, preservação do resultado, encoder, cor e validação. A qualidade visual do Sticker AI depende das decisões de produto já levantadas (duração, enquadramento e política de muito movimento), não de trocar o algoritmo. Os itens C, D e E são otimizações a medir depois.

**Próximo passo:** revisão do usuário e levantamento conjunto dos requisitos.
