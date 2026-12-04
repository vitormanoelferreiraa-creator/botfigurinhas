Sticker AI 🎬🔊
Bot de WhatsApp que transforma vídeos e GIFs em figurinhas animadas. No canal Baileys, o projeto também suporta o formato experimental de figurinha sonora, no qual o áudio fica associado à própria figurinha.
Atenção: este README descreve o funcionamento documentado do projeto. A funcionalidade de pesquisa e publicação automática de memes (MemeScheduler) aparece no final como uma proposta futura, não como algo já implementado.

1. Visão geral
O Sticker AI recebe um vídeo ou GIF, permite selecionar um trecho e prepara a mídia para envio pelo WhatsApp.

O processamento procura equilibrar três fatores:
- Qualidade visual: preservar detalhes, cores e nitidez.
- Fluidez: manter movimento suficiente para a animação parecer natural.
- Tamanho: respeitar o limite de arquivo aceito pelo WhatsApp.
O trecho de vídeo e o trecho de áudio são extraídos usando a mesma posição inicial e a mesma duração. Assim, quando existe áudio, ele permanece sincronizado com a animação.
Canais de entrega
Canal	O que entrega	Situação documentada
Baileys	Figurinha sonora em uma única mensagem	Implementação experimental; validação em aparelhos de destinatários ainda necessária
WhatsApp Cloud API	Figurinha WebP animada e áudio separado como nota de voz	Modo alternativo utilizado pelo projeto


O Baileys é uma integração não oficial. Seu uso pode contrariar os Termos do WhatsApp e gerar risco de bloqueio da conta. O README recomenda utilizar somente um número secundário dedicado.
2. Como o processamento funciona
O motor de mídia é separado da comunicação com o WhatsApp. Isso significa que ele recebe os arquivos, processa vídeo e áudio e produz um pacote validado, sem precisar saber como esse pacote será enviado.

Fluxo simplificado:
Vídeo ou GIF recebido
        |
        v
Seleção do trecho
        |
        +----------------------+
        |                      |
        v                      v
Processamento da imagem    Extração do áudio
        |                      |
        v                      v
Animação WebP              Áudio OGG/Opus
        |                      |
        +----------+-----------+
                   |
                   v
          Validação do pacote
                   |
                   v
          Serviço de entrega
                   |
          +--------+--------+
          |                 |
          v                 v
        Baileys          Cloud API
Componentes do motor de mídia
- SegmentSelector: interpreta a legenda do vídeo e determina qual trecho será utilizado.
- AnimationProcessor: converte o trecho selecionado em uma animação WebP.
- EncodeRatePlanner: escolhe combinações de FPS e qualidade com base em estimativas e no tamanho real das tentativas.
- stickerFrameFilter: aplica o enquadramento escolhido e adapta a imagem ao quadro de 512×512.
- AudioExtractor: extrai o áudio correspondente ao mesmo trecho do vídeo.
- AudioProcessor: prepara o áudio em OGG/Opus, ajustando volume e transições.
- SoundStickerComposer: coordena o processamento da imagem e do áudio e monta o pacote final.
- StickerValidator: verifica se os arquivos realmente atendem aos critérios técnicos.
- QualityMeter: pode calcular métricas SSIM e PSNR para comparar o resultado com o original.
3. Seleção do trecho
O usuário pode escolher o trecho por meio da legenda enviada junto com o vídeo.
Legenda	Trecho selecionado
Sem legenda	Do segundo 0 até o limite configurado
3	Começa no segundo 3 e utiliza até 10 segundos
1:05	Começa em 1 minuto e 5 segundos e utiliza até 10 segundos
2-6	Utiliza do segundo 2 ao segundo 6
2 a 6	Mesmo comportamento de 2-6
de 2 até 6	Mesmo comportamento de 2-6


A duração máxima é controlada por MAX_SEGMENT_SECONDS, documentada com padrão de 10 segundos.
4. Como o bot controla a qualidade
O WhatsApp impõe limites para figurinhas animadas. Por isso, o Sticker AI não pode simplesmente exportar todos os vídeos com a mesma qualidade e quantidade de quadros.

O projeto utiliza o EncodeRatePlanner para escolher uma combinação de FPS e qualidade que caiba no tamanho permitido.
Enquadramento
A configuração STICKER_FIT define como o vídeo será colocado no quadrado de 512×512:
- encaixe (padrão): mantém o vídeo inteiro visível e centralizado. As áreas que não são ocupadas pelo vídeo ficam transparentes.
- corte: amplia o vídeo para preencher o quadrado, removendo partes das bordas quando necessário.
O modo de encaixe pode gerar arquivos menores porque áreas transparentes ou sem conteúdo visual podem exigir menos dados para codificação. O espaço economizado pode ser utilizado para melhorar FPS ou qualidade, conforme as decisões do codificador.
Ajuste de FPS e qualidade
O planejador considera FPS de 15, 12, 10 ou 8 e procura manter qualidade libwebp de pelo menos 20 nas condições descritas pelo projeto. Ele prevê o tamanho, executa a codificação e confere o tamanho real do arquivo.

O README documenta até seis tentativas, normalmente duas ou três nos testes.
Vídeos com muito movimento
Vídeos com movimento intenso podem gerar arquivos maiores. Quando a combinação mínima prevista não cabe no limite, o sistema pode reduzir a duração do trecho, com mínimo documentado de seis segundos.

Se ainda assim for necessário, o sistema aceita FPS ou qualidade menores. O motivo da redução é registrado no job.json, no campo limitedBy.

Conteúdos que não podem ser processados dentro das condições previstas devem gerar um erro explícito, em vez de serem apresentados como sucesso.
5. Processamento do áudio e sincronização
O áudio é extraído do mesmo intervalo usado para gerar a animação.

O fluxo documentado é:
1. Extrair o áudio do trecho selecionado.
2. Converter para WAV mono a 48 kHz durante o processamento intermediário.
3. Preparar o áudio final em OGG/Opus mono.
4. Ajustar o loudness para −16 LUFS e aplicar pequenos fades.
5. Comparar a duração do áudio com a duração da animação.
Se o áudio original terminar antes do vídeo, o sistema pode completar o restante com silêncio. O validador rejeita diferenças de sincronização superiores a 250 ms; o README relata diferenças próximas de 1 ms nos testes.

Se o vídeo não tiver áudio ou o áudio estiver mudo, o bot envia somente a figurinha e informa essa condição.
6. Validação dos arquivos
O StickerValidator não confia apenas na extensão do arquivo ou no resultado declarado pelo FFmpeg. Ele analisa os dados gerados para verificar critérios como:
- Formato WebP e estrutura real do arquivo.
- Dimensões de 512×512.
- Tamanho máximo documentado de 500 KB.
- Duração dentro do limite configurado.
- Duração mínima dos quadros de 8 ms.
- Integridade do áudio OGG/Opus.
- Sincronização entre animação e áudio.
O pacote só deve seguir para entrega depois de passar pelas validações aplicáveis.
7. Métricas e histórico de processamento
Cada processamento gera um job.json com informações sobre a execução.

Entre os dados documentados estão:
- Parâmetros utilizados pelo FFmpeg.
- Resolução e FPS do vídeo original.
- Trecho selecionado.
- Tentativas de codificação, com FPS, qualidade, tamanho e tempo.
- Metadados da animação.
- Metadados do áudio.
- Hash SHA-256.
- Identificadores das mensagens enviadas (wamid), quando aplicável.
- Status de envio e entrega recebidos pelos webhooks.
A opção STICKER_QUALITY_METRICS=1 habilita o cálculo de SSIM e PSNR. O README informa que essa medição pode acrescentar aproximadamente cinco segundos de processamento e consumir cerca de 150 MB de memória por figurinha.
8. Entrega pelo WhatsApp
O projeto utiliza uma abstração de entrega chamada SoundStickerDeliveryProvider. O motor de mídia produz um SoundStickerPackage, e o serviço de entrega escolhe o provider adequado ao canal.
Baileys
No canal Baileys, o projeto implementa uma estrutura experimental de figurinha sonora em uma única mensagem. A implementação utiliza patches no processo de codificação do protocolo porque os campos necessários não estão disponíveis no schema padrão do Baileys 7.0.0-rc14, conforme a documentação do projeto.

O envio verifica os bytes da mensagem antes de publicar. Se a estrutura esperada ou o áudio estiverem ausentes, a mensagem não deve ser enviada como se fosse uma figurinha sonora válida.

Importante: o teste no celular do próprio bot não comprova que o áudio será reproduzido nos aparelhos dos outros participantes. É necessário testar com outro membro do grupo.
Cloud API
A documentação do projeto registra que a Cloud API não oferece um endpoint público para enviar a figurinha com áudio embutido. Por isso, o canal utiliza o modo alternativo: figurinha WebP animada e áudio como nota de voz relacionada à figurinha.

O provider nativo permanece indisponível até existir suporte oficial e uma validação real de envio e reprodução.
9. Grupos autorizados e segurança
O canal Baileys deve responder somente nos grupos configurados em BAILEYS_GROUP_JIDS.

O projeto documenta três barreiras de proteção:
1. Filtro de entrada, que verifica o grupo antes de ler ou processar o conteúdo.
2. allowedChats, utilizado pelo bot para conferir os destinos permitidos.
3. Bloqueio de envio no BaileysChat, que impede a publicação em destinos não autorizados.
Mensagens que não correspondem aos comandos aceitos são ignoradas pelo fluxo de grupos.

A sessão fica em data/baileys-auth/, fora do Git. O QR Code é exibido no terminal, e os logs internos passam por filtros para evitar exposição de credenciais.

Não se deve executar simultaneamente o comando de listagem de grupos e o processo principal do Baileys usando a mesma sessão, pois a sessão aceita apenas uma conexão aberta.
10. Instalação e execução
Requisitos
- Node.js 22.18 ou superior; o projeto também foi testado com Node 24.
- FFmpeg e FFprobe, fornecidos pelas dependências ffmpeg-static e ffprobe-static.
- Credenciais e configurações correspondentes ao canal que será utilizado.
Para apontar para outros binários, o projeto documenta as variáveis FFMPEG_PATH e FFPROBE_PATH.
Preparação
npm install
cp .env.example .env
Preencha o .env com as configurações e credenciais necessárias.
Testes e verificação de tipos
npm test
npm run typecheck
Processamento local, sem WhatsApp
npm run cli -- meu-video.mp4 --start 2 --out ./saida
O comando gera, conforme documentado:
- saida/sticker.webp
- saida/audio.ogg
- saida/job.json
Inicialização do canal Baileys
Para listar os grupos e obter seus JIDs:
npm run baileys:groups
Depois, configure os JIDs autorizados em BAILEYS_GROUP_JIDS e inicie:
npm run start:baileys
Teste no próprio número
Com BAILEYS_SELF_TEST=1, é possível testar no chat “Mensagem para você”. Envie um vídeo com a legenda .sfig.

O bot utiliza o mesmo pipeline de mídia e retorna a figurinha no próprio chat, acompanhada de um relatório técnico. Esse modo libera somente a conversa consigo mesmo; não libera conversas com outras pessoas.
11. Estrutura do projeto
A estrutura documentada separa responsabilidades:
src/
├── app.ts                 # Composição dos serviços
├── server.ts              # Webhook e endpoints HTTP
├── config.ts              # Configurações
├── domain/                # Tipos e entidades do domínio
├── media/                 # Processamento de vídeo, imagem e áudio
├── delivery/              # Interfaces e providers de entrega
├── whatsapp/              # Integração com Cloud API
├── storage/               # Persistência dos jobs
├── bot/                   # Lógica de atendimento e fila
└── baileys/               # Integração adicional com grupos

scripts/
├── baileys-groups.ts      # Lista grupos e JIDs
├── process-local.ts       # Processamento local
└── smoke-send.ts          # Teste real de envio

test/                      # Testes automatizados
A estrutura é ilustrativa e deve ser conferida com os arquivos existentes no repositório antes de qualquer alteração.
12. Configurações relevantes
Variável	Finalidade
MAX_SEGMENT_SECONDS	Duração máxima do trecho
STICKER_FIT	Define encaixe ou corte
STICKER_QUALITY_METRICS	Habilita métricas SSIM/PSNR
FFMPEG_PATH	Caminho alternativo para o FFmpeg
FFPROBE_PATH	Caminho alternativo para o FFprobe
BAILEYS_GROUP_JIDS	Lista de grupos autorizados
BAILEYS_SELF_TEST	Habilita o modo de teste no próprio número
BAILEYS_SOUND_STICKER	Controla o modo de figurinha sonora
BAILEYS_ALLOW_FROM_ME	Controla o tratamento de mensagens enviadas pelo próprio número
MAX_CONCURRENT_JOBS	Limita jobs simultâneos
RETENTION_HOURS	Período de retenção de dados de jobs


Consulte o .env.example e o código atual para confirmar todos os valores padrão e as opções disponíveis.
13. Proposta futura: publicação automática de memes
Esta seção descreve uma funcionalidade planejada. Ela não deve ser considerada implementada apenas por aparecer neste README.
Objetivo
Adicionar ao Sticker AI um módulo autônomo que pesquise memes em fontes configuradas, selecione conteúdos adequados, transforme-os em figurinhas sonoras e publique nos grupos autorizados em horários definidos.

A funcionalidade deverá ser independente do recebimento normal de vídeos. O usuário continuará podendo enviar um vídeo com .sfig enquanto o agendador executa suas próprias tarefas.
Arquitetura conceitual
Sticker AI
│
├── Fluxo normal
│   └── Usuário envia vídeo
│
├── MemeScheduler (proposta)
│   ├── ScheduleManager
│   ├── MemeSourceManager
│   ├── MemeCollector
│   ├── MemeFilter
│   ├── MemeDownloader
│   ├── MemeQueue
│   └── MemePublisher
│
└── Motor de mídia existente
    └── SoundStickerComposer
        ├── AnimationProcessor
        ├── AudioExtractor
        ├── AudioProcessor
        └── StickerValidator
Responsabilidade de cada componente proposto
- ScheduleManager: verifica os horários configurados e inicia uma execução quando necessário.
- MemeSourceManager: mantém a lista de fontes de conteúdo autorizadas e suas configurações.
- MemeCollector: consulta as fontes e identifica publicações que podem ser utilizadas.
- MemeFilter: rejeita conteúdos inválidos, repetidos, inadequados ou incompatíveis com o processamento.
- MemeDownloader: baixa o arquivo de uma fonte aprovada, respeitando limites de tamanho e tempo.
- MemeQueue: controla a ordem das tarefas e impede que a rotina automática consuma todos os recursos do bot.
- MemePublisher: solicita o envio do conteúdo processado para os grupos autorizados, usando a camada de entrega existente.
Fluxo proposto
1. O agendador identifica que chegou um horário de publicação.
2. O coletor consulta as fontes habilitadas.
3. O filtro verifica os resultados e elimina duplicidades.
4. O seletor escolhe um conteúdo elegível.
5. O downloader obtém o arquivo com limites de segurança.
6. O SoundStickerComposer existente processa o vídeo e o áudio.
7. O StickerValidator verifica o resultado.
8. A fila libera a publicação respeitando os limites configurados.
9. O publisher envia a figurinha ao grupo autorizado.
10. O histórico registra a origem, o processamento e o resultado do envio.
Regras importantes
- Utilizar APIs ou fontes cujo acesso e reutilização sejam permitidos.
- Não raspar indiscriminadamente qualquer site.
- Não executar arquivos ou scripts obtidos da internet.
- Validar URLs, redirecionamentos, tipo real do arquivo, tamanho e duração.
- Manter uma lista de fontes aprovadas.
- Evitar memes repetidos, inclusive quando o bot reiniciar.
- Limitar a quantidade de publicações por dia e o intervalo entre elas.
- Permitir ativar e desativar o agendador sem desligar o bot.
- Respeitar os grupos autorizados e os limites de recursos da hospedagem.
- Não modificar o pipeline atual de conversão para implementar a coleta automática.
Exemplo de configuração desejada
Os horários abaixo são apenas ilustrativos:
MEME_SCHEDULER_ENABLED=false
MEME_SCHEDULE=09:00,12:00,18:00,21:00
MEME_MAX_POSTS_PER_DAY=4
MEME_MIN_INTERVAL_MINUTES=120
MEME_TARGET_GROUPS=
MEME_SOURCE_LIST=
Os nomes e formatos definitivos das variáveis deverão ser definidos durante o projeto técnico.
Etapas recomendadas
1. Auditoria: estudar fontes, APIs, permissões e limitações, sem alterar o código.
2. Projeto técnico: definir contratos, persistência, agendamento, limites e integração.
3. Coleta: implementar uma fonte aprovada e testar download seguro.
4. Processamento: reutilizar o SoundStickerComposer e validar os arquivos.
5. Publicação: integrar a fila ao envio Baileys, mantendo as barreiras de autorização.
6. Testes: verificar duplicidade, reinicialização, falhas, consumo de recursos e envio em grupo de teste.
Antes de implementar, deve ser apresentado um plano com os arquivos que serão criados ou modificados. A funcionalidade automática deve permanecer desativada por padrão até ser testada e autorizada.
14. Princípio de evolução do projeto
O Sticker AI deve continuar tendo um único motor responsável por gerar e validar figurinhas.

Novas funcionalidades podem adicionar formas de entrada — como a publicação automática de memes — mas devem reutilizar o processamento e a entrega existentes sempre que isso for tecnicamente adequado.

Dessa forma, o projeto evita duplicação de código, mantém as regras de qualidade em um único lugar e reduz o risco de uma nova funcionalidade prejudicar o funcionamento normal do bot.
