# Sticker AI 🤖

**Bot de WhatsApp para criação e processamento de figurinhas animadas.**

O Sticker AI é um bot desenvolvido em Node.js e TypeScript que automatiza a criação de figurinhas a partir de vídeos enviados pelo WhatsApp. O projeto utiliza processamento de mídia para transformar arquivos recebidos em figurinhas otimizadas e busca oferecer uma experiência simples, rápida e automatizada dentro das conversas.

---

## 🎯 Objetivo do projeto

O objetivo do Sticker AI é transformar o WhatsApp em uma ferramenta de criação de figurinhas, permitindo que os usuários enviem vídeos e recebam versões convertidas e processadas diretamente na conversa.

O projeto também possui um módulo de música, desenvolvido para pesquisar faixas, identificar correspondências e preparar arquivos de áudio para envio, respeitando as permissões de utilização do conteúdo.

## ✨ Funcionalidades

### Figurinhas animadas

- Recebimento de vídeos pelo WhatsApp.
- Seleção de trechos específicos do vídeo.
- Conversão de vídeos em figurinhas animadas.
- Redimensionamento e otimização de mídia.
- Processamento para atender aos limites de tamanho e formato do WhatsApp.
- Envio automático da figurinha gerada.

### Seleção de trechos

O usuário pode indicar qual parte do vídeo deseja transformar em figurinha.

Exemplos de entradas:

| Entrada | Comportamento |
|---|---|
| `3` | Seleciona um trecho conforme a lógica de segmentação |
| `1:05` | Indica uma posição específica no vídeo |
| `2-6` | Solicita um intervalo de tempo |

### Processamento de áudio

O projeto possui uma arquitetura dedicada ao processamento de áudio, incluindo:

- Pesquisa e identificação de faixas.
- Comparação de títulos, artistas e versões.
- Preparação e conversão de arquivos de áudio.
- Validação de formato, duração e tamanho.
- Integração com o envio de áudio pelo WhatsApp.

### Integração com WhatsApp

A comunicação é realizada por meio do Baileys, permitindo:

- Conexão com uma conta do WhatsApp.
- Recebimento e interpretação de mensagens.
- Envio de figurinhas e arquivos de áudio.
- Reações às mensagens.
- Marcação de mensagens como lidas.
- Respostas vinculadas à mensagem original.

## 🛠️ Tecnologias utilizadas

| Tecnologia | Finalidade |
|---|---|
| Node.js | Ambiente de execução |
| TypeScript | Desenvolvimento e tipagem |
| Baileys | Integração com WhatsApp |
| FFmpeg | Processamento e conversão de mídia |
| FFprobe | Análise técnica de arquivos de mídia |
| Vitest | Testes automatizados |
| npm | Gerenciamento de dependências |
| Git | Controle de versão |

## 🏗️ Arquitetura

O projeto utiliza uma organização modular, separando responsabilidades para facilitar manutenção, testes e evolução.

Principais áreas:

```text
src/
├── baileys/       # Integração e comunicação com WhatsApp
├── bot/           # Fluxo de mensagens e regras do bot
├── delivery/      # Entrega dos arquivos gerados
├── domain/        # Regras e modelos do domínio
├── media/         # Processamento de vídeos e mídias
├── music/         # Pesquisa e processamento de áudio
├── storage/       # Gerenciamento de arquivos
└── util/          # Utilitários e diagnósticos
```

A arquitetura procura manter as regras de negócio independentes das ferramentas externas. Dessa forma, os módulos podem evoluir sem exigir alterações em todo o sistema.

## 🚀 Instalação

### Pré-requisitos

- Node.js instalado.
- npm instalado.
- FFmpeg e FFprobe disponíveis no ambiente.
- Conta do WhatsApp para realizar a conexão.

### Clonar o repositório

```bash
git clone https://github.com/vitormanoelferreiraa-creator/botfigurinhas.git
```

Entrar na pasta:

```bash
cd botfigurinhas
```

Instalar as dependências:

```bash
npm install
```

### Configuração

Configure as variáveis de ambiente conforme o arquivo `.env.example` disponibilizado no projeto.

As configurações podem incluir:

- Porta de execução.
- Limites de processamento simultâneo.
- Tempo de retenção dos arquivos temporários.
- Limites de duração dos vídeos.
- Configurações de conexão com o WhatsApp.

Não compartilhe tokens, credenciais ou arquivos de sessão.

## ▶️ Inicialização

Para iniciar o bot pelo modo Baileys, utilize o script correspondente configurado no `package.json`.

```bash
npm run start:baileys
```

A disponibilidade desse comando depende da configuração atual dos scripts do projeto.

## 🧪 Testes

O projeto possui testes automatizados para verificar o comportamento de seus módulos.

Para executar a suíte de testes:

```bash
npm test
```

Para verificar os tipos TypeScript, caso o script esteja configurado:

```bash
npm run typecheck
```

## 📁 Gerenciamento de arquivos

O sistema utiliza diretórios de trabalho para processar os arquivos recebidos e gerar os resultados.

Os arquivos temporários devem possuir uma política de retenção e limpeza, evitando acúmulo desnecessário de vídeos, áudios e mídias processadas.

## 🔐 Segurança e boas práticas

O projeto busca adotar práticas como:

- Validação dos arquivos recebidos.
- Limitação de tamanho e duração.
- Controle de processamento simultâneo.
- Tratamento de erros.
- Cancelamento de tarefas quando necessário.
- Proteção de credenciais e sessões.
- Limpeza de arquivos temporários.
- Testes automatizados dos componentes.

Os conteúdos de áudio e vídeo utilizados devem possuir autorização ou permissões adequadas para download, processamento e distribuição.

## 🗺️ Evolução do projeto

O Sticker AI está em desenvolvimento contínuo.

Entre as frentes de evolução estão:

- Aprimoramento da qualidade das figurinhas.
- Otimização do processamento de mídia.
- Evolução do módulo de música.
- Melhorias no gerenciamento de tarefas.
- Aumento da confiabilidade da conexão com WhatsApp.
- Expansão da cobertura de testes.
- Melhorias de desempenho e escalabilidade.

## 👨‍💻 Desenvolvimento

Projeto desenvolvido com foco em arquitetura modular, automação, processamento de mídia e integração com serviços de mensagens.

**Repositório:** [Sticker AI — GitHub](https://github.com/vitormanoelferreiraa-creator/botfigurinhas)

---

*Sticker AI — Transformando vídeos em figurinhas, diretamente no WhatsApp.*