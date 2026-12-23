# Atavoz — MVP Web

Primeira entrega do Atavoz: gravação de reuniões pelo navegador, armazenamento local, histórico e transcrição opcional em português com Whisper.

## O que esta versão já faz
- Grava áudio pelo microfone do navegador.
- Registra título, responsável e data da reunião.
- Envia e armazena o áudio no servidor.
- Mantém um histórico das reuniões.
- Pode transcrever o áudio com `faster-whisper` (opcional).

## O que ainda será desenvolvido
- Cadastro de participantes com leitura de texto.
- Separação de falantes (diarização).
- Comparação de características vocais para sugerir a identidade de cada falante.
- Geração de atas com revisão humana.
- Integração com o ComGestor.

**Importante:** esta primeira versão não faz identificação biométrica de pessoas. A separação de falantes e a identificação da pessoa são etapas diferentes. O reconhecimento individual será implementado em uma etapa própria, com consentimento, validação e controles de privacidade.

## Requisitos
- Python 3.10 ou superior.
- Chrome ou Edge atualizado.
- Microfone.
- Para gravar em ambiente publicado, HTTPS. `localhost` funciona sem HTTPS durante o desenvolvimento.

## Instalação no Windows (VS Code)

Abra a pasta `Atavoz_MVP` no VS Code. No terminal:

```powershell
cd backend
py -m venv .venv
.venv\Scripts\activate
pip install -r requirements.txt
uvicorn app.main:app --reload
```

Acesse: http://127.0.0.1:8000

## Login Clerk e Google Agenda

O acesso ao Atavoz é autenticado pelo Clerk. O arquivo `backend/.env` já tem a chave pública da aplicação Atavoz criada no Clerk; preencha `CLERK_SECRET_KEY` com a chave secreta mostrada em **Clerk Dashboard → API keys**. Não compartilhe essa chave nem a coloque no frontend.

### Criar eventos sem OAuth

Sem credenciais OAuth do Google, marque **Preparar evento no Google Agenda ao finalizar** antes de gravar. Após salvar a reunião, o Atavoz abre um link para compor o evento com título, responsável e horário da gravação. Revise e salve no Google Agenda. Essa alternativa não consulta eventos existentes nem salva automaticamente.

Para permitir o uso da Agenda:

1. No Clerk, configure a conexão social Google com credenciais OAuth próprias. As credenciais de desenvolvimento compartilhadas não permitem pedir escopos adicionais nem recuperar o token Google no backend.
2. Crie ou selecione um projeto Google Cloud com permissões para configurar OAuth; habilite Google Calendar API e crie um cliente OAuth do tipo Web.
3. Configure no cliente o URI de redirecionamento indicado pelo Clerk. Cadastre o Client ID e Client Secret diretamente na conexão Google do Clerk, sem colocá-los no código.
4. Adicione o escopo `https://www.googleapis.com/auth/calendar.events`.
5. Entre no Atavoz e, pelo perfil Clerk no canto superior, conecte/reautorize a conta Google. O servidor usa o token Google via Backend API do Clerk para listar e criar eventos.

O usuário atual do Google Cloud não tem permissão para criar projetos nem para administrar credenciais no projeto existente. Um administrador precisa conceder as permissões necessárias ou fornecer um projeto apropriado antes que a Agenda possa ser ativada.

## Transcrição automática local

O Atavoz transcreve localmente com faster-whisper; o PyAV incluído no pacote fornece a decodificação de áudio, sem instalação separada do FFmpeg. Instale as dependências no ambiente virtual do backend:

```powershell
cd backend
.\.venv\Scripts\activate
pip install -r requirements.txt
```

Reinicie o servidor após instalar ou atualizar as dependências. O modelo `small` será baixado na primeira utilização. Os áudios são processados localmente e não são enviados a um serviço de transcrição. Para um computador mais limitado, defina:

```powershell
$env:WHISPER_MODEL="base"
uvicorn app.main:app --reload
```

A primeira transcrição pode demorar. O tempo depende do tamanho do áudio e do computador.
Para transcrever um áudio já salvo, expanda a reunião no histórico e selecione **Transcrever áudio**.

As configurações opcionais são:

```powershell
$env:WHISPER_MODEL="small"        # tiny, base, small, medium ou large-v3
$env:WHISPER_DEVICE="cpu"         # cpu, cuda ou auto
$env:WHISPER_COMPUTE_TYPE="int8"  # int8 é recomendado para CPU
$env:WHISPER_LANGUAGE="pt"
```

## Estrutura

```text
Atavoz_MVP/
├── backend/
│   ├── app/
│   │   └── main.py
│   ├── static/
│   │   ├── index.html
│   │   ├── styles.css
│   │   └── app.js
│   └── requirements.txt
└── README.md
```

## Próximas etapas recomendadas
1. Testar gravação e transcrição com áudios fictícios ou autorizados.
2. Criar cadastro de participantes e tela de leitura do texto de referência.
3. Implementar diarização com pyannote.audio.
4. Implementar embeddings vocais com SpeechBrain e comparação com os cadastros.
5. Gerar ata estruturada e permitir edição/aprovação.
6. Integrar com o ComGestor após conhecer sua API e regras de autenticação.

## Privacidade e segurança antes de um piloto institucional
Áudios e modelos biométricos de voz exigem proteção especial. Antes de usar reuniões reais:
- obter validação institucional, jurídica e do encarregado de dados;
- informar os participantes e obter as autorizações aplicáveis;
- definir finalidade, base legal, prazo de retenção e descarte;
- limitar acessos e registrar operações;
- proteger dados em trânsito e em repouso;
- permitir revisão humana e correção de identificação;
- não tratar uma identificação automática como certeza.

## Integração do Atavoz ao ComGestor e IA Gemini

O widget do ComGestor envia a gravação ao backend do Atavoz. Para transcrever e preparar a ata, configure `GEMINI_API_KEY` no arquivo `backend/.env` com uma chave criada no Google AI Studio. A chave fica somente no backend e não deve ser colocada no navegador nem enviada em mensagens.

O modelo configurado por padrão é `gemini-3.8-flash`. A gravação é transcrita ao ser salva; em seguida a IA gera resumo detalhado e itens de ação. Em **Minhas Atas**, também estão disponíveis resumo curto, resumo com citações, decisões, destaques, tarefas, roteiro de slides e perguntas sobre a reunião.

O backend reconhece a sessão Clerk do ComGestor por `COMGESTOR_CLERK_FRONTEND_API_URL`. O exemplo local usa `https://able-lamb-1561.clerk.accounts.dev`, e autoriza `http://127.0.0.1:5500` e `http://localhost:5500`. Atualize `ATAVOZ_ALLOWED_ORIGINS` e `CLERK_AUTHORIZED_PARTIES` se o ComGestor for servido por outro endereço. Reinicie o Uvicorn depois de alterar o `.env`.

Sem `GEMINI_API_KEY`, o backend ainda pode usar `faster-whisper` se estiver instalado. Sem uma dessas opções, o áudio é salvo, mas a transcrição não é criada.
