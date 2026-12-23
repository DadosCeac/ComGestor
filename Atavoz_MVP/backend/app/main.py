import base64
import mimetypes
import os
import sqlite3
import uuid
from datetime import datetime, timedelta, timezone
from functools import lru_cache
from pathlib import Path

import jwt
import requests
from dotenv import load_dotenv
from fastapi import Depends, FastAPI, File, Form, Header, HTTPException, UploadFile
from fastapi.responses import FileResponse
from fastapi.middleware.cors import CORSMiddleware
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel

ROOT = Path(__file__).resolve().parents[1]
STATIC_DIR = ROOT / "static"
DATA_DIR = ROOT / "data"
AUDIO_DIR = DATA_DIR / "audio"
DB_PATH = DATA_DIR / "atavoz.sqlite3"
load_dotenv(ROOT / ".env")
AUDIO_DIR.mkdir(parents=True, exist_ok=True)

app = FastAPI(title="Atavoz API", version="0.1.0")
allowed_origins = [
    origin.strip()
    for origin in os.getenv(
        "ATAVOZ_ALLOWED_ORIGINS",
        "http://127.0.0.1:5500,http://localhost:5500,http://127.0.0.1:8000,http://localhost:8000",
    ).split(",")
    if origin.strip()
]
app.add_middleware(
    CORSMiddleware,
    allow_origins=allowed_origins,
    allow_credentials=False,
    allow_methods=["GET", "POST", "OPTIONS"],
    allow_headers=["Authorization", "Content-Type"],
)
app.mount("/static", StaticFiles(directory=STATIC_DIR), name="static")


def connect():
    con = sqlite3.connect(DB_PATH)
    con.row_factory = sqlite3.Row
    return con


def initialize():
    with connect() as con:
        con.execute("""
            CREATE TABLE IF NOT EXISTS meetings (
                id TEXT PRIMARY KEY,
                title TEXT NOT NULL,
                organizer TEXT,
                created_at TEXT NOT NULL,
                audio_file TEXT NOT NULL,
                transcript TEXT,
                status TEXT NOT NULL,
                google_event_id TEXT
            )
        """)
        meeting_columns = {
            row["name"] for row in con.execute("PRAGMA table_info(meetings)").fetchall()
        }
        if "google_event_id" not in meeting_columns:
            con.execute("ALTER TABLE meetings ADD COLUMN google_event_id TEXT")
        if "user_id" not in meeting_columns:
            con.execute("ALTER TABLE meetings ADD COLUMN user_id TEXT")
        con.execute("""
            CREATE TABLE IF NOT EXISTS meeting_ai_results (
                id TEXT PRIMARY KEY,
                meeting_id TEXT NOT NULL,
                user_id TEXT NOT NULL,
                request_type TEXT NOT NULL,
                question TEXT,
                result TEXT NOT NULL,
                created_at TEXT NOT NULL
            )
        """)
        con.execute("""
            CREATE TABLE IF NOT EXISTS google_events (
                id TEXT PRIMARY KEY,
                meeting_id TEXT,
                summary TEXT NOT NULL,
                description TEXT,
                start_at TEXT,
                end_at TEXT,
                html_link TEXT,
                updated_at TEXT
            )
        """)
        con.execute("""
            CREATE TABLE IF NOT EXISTS google_oauth (
                id INTEGER PRIMARY KEY CHECK (id = 1),
                access_token TEXT,
                refresh_token TEXT,
                expires_at REAL,
                token_type TEXT,
                scope TEXT,
                email TEXT
            )
        """)
        con.execute("""
            CREATE TABLE IF NOT EXISTS google_oauth_states (
                state TEXT PRIMARY KEY,
                created_at REAL NOT NULL
            )
        """)


initialize()


@lru_cache(maxsize=2)
def get_whisper_model(model_name: str, device: str, compute_type: str):
    from faster_whisper import WhisperModel

    return WhisperModel(
        model_name,
        device=device,
        compute_type=compute_type,
    )


def get_whisper_configuration():
    model_name = os.getenv("WHISPER_MODEL", "small").strip() or "small"
    device = os.getenv("WHISPER_DEVICE", "cpu").strip().lower() or "cpu"
    compute_type = os.getenv("WHISPER_COMPUTE_TYPE", "int8").strip().lower() or "int8"
    language = os.getenv("WHISPER_LANGUAGE", "pt").strip() or "pt"
    return model_name, device, compute_type, language


def transcribe_audio_file(audio_path: Path) -> str:
    api_key = os.getenv("GEMINI_API_KEY", "").strip()
    if api_key and audio_path.stat().st_size <= 18 * 1024 * 1024:
        mime_type = "audio/webm" if audio_path.suffix.lower() == ".webm" else (mimetypes.guess_type(audio_path.name)[0] or "audio/webm")
        audio_data = base64.b64encode(audio_path.read_bytes()).decode("ascii")
        response = requests.post(
            f"https://generativelanguage.googleapis.com/v1beta/models/{os.getenv('GEMINI_MODEL', 'gemini-3.8-flash')}:generateContent",
            headers={"x-goog-api-key": api_key, "Content-Type": "application/json"},
            json={
                "contents": [{"parts": [
                    {"text": "Transcreva integralmente este audio em portugues do Brasil. Preserve nomes e siglas. Retorne somente o texto falado, sem resumo nem comentarios."},
                    {"inlineData": {"mimeType": mime_type, "data": audio_data}},
                ]}],
            },
            timeout=600,
        )
        if not response.ok:
            raise RuntimeError("Gemini nao conseguiu transcrever o audio.")
        parts = response.json().get("candidates", [{}])[0].get("content", {}).get("parts", [])
        transcript = " ".join(part.get("text", "") for part in parts).strip()
        if transcript:
            return transcript
        raise RuntimeError("Gemini retornou uma transcricao vazia.")
    model_name, device, compute_type, language = get_whisper_configuration()
    model = get_whisper_model(model_name, device, compute_type)
    segments, _ = model.transcribe(
        str(audio_path),
        language=language,
        vad_filter=True,
    )
    return " ".join(part.text.strip() for part in segments).strip()


def clerk_configuration():
    publishable_key = os.getenv("CLERK_PUBLISHABLE_KEY", "").strip()
    frontend_api_url = os.getenv("CLERK_FRONTEND_API_URL", "").strip().rstrip("/")
    if publishable_key and not frontend_api_url:
        try:
            encoded_domain = publishable_key.split("_", 2)[2]
            padding = "=" * (-len(encoded_domain) % 4)
            frontend_api_url = (
                "https://" + base64.urlsafe_b64decode(encoded_domain + padding)
                .decode("utf-8").rstrip("$")
            )
        except (IndexError, ValueError, UnicodeDecodeError):
            raise HTTPException(500, "CLERK_PUBLISHABLE_KEY está inválida.")
    return (
        publishable_key,
        frontend_api_url,
        os.getenv("CLERK_SECRET_KEY", "").strip(),
    )


@lru_cache(maxsize=2)
def get_jwks_client(jwks_url: str):
    return jwt.PyJWKClient(jwks_url)


def require_clerk_user(authorization: str | None = Header(default=None)):
    publishable_key, frontend_api_url, _ = clerk_configuration()
    if not publishable_key or not frontend_api_url:
        raise HTTPException(503, "Configure as chaves do Clerk no backend/.env.")
    if not authorization or not authorization.startswith("Bearer "):
        raise HTTPException(401, "Faça login no Atavoz.")

    token = authorization.removeprefix("Bearer ").strip()
    issuers = {
        frontend_api_url.rstrip("/"),
        os.getenv("COMGESTOR_CLERK_FRONTEND_API_URL", "").strip().rstrip("/"),
    }
    try:
        unverified = jwt.decode(
            token,
            options={"verify_signature": False, "verify_aud": False},
        )
        issuer = str(unverified.get("iss", "")).rstrip("/")
        if issuer not in issuers or not issuer:
            raise jwt.InvalidIssuerError("Issuer Clerk nÃ£o configurado")
        signing_key = get_jwks_client(
            f"{issuer}/.well-known/jwks.json"
        ).get_signing_key_from_jwt(token)
        claims = jwt.decode(
            token,
            signing_key.key,
            algorithms=["RS256"],
            issuer=issuer,
            options={"verify_aud": False},
        )
    except (
        jwt.PyJWTError,
        jwt.PyJWKClientError,
        requests.RequestException,
    ) as exc:
        raise HTTPException(401, "Sessão Clerk inválida ou expirada.") from exc

    authorized_parties = {
        origin.strip()
        for origin in os.getenv(
            "CLERK_AUTHORIZED_PARTIES",
            "http://127.0.0.1:5500,http://localhost:5500,http://127.0.0.1:8000,http://localhost:8000",
        ).split(",")
        if origin.strip()
    }
    if claims.get("azp") and claims["azp"] not in authorized_parties:
        raise HTTPException(401, "Origem da sessão Clerk não autorizada.")
    user_id = claims.get("sub")
    if not user_id:
        raise HTTPException(401, "Sessão Clerk sem identificador de usuário.")
    return user_id


def get_google_access_token(user_id: str):
    _, _, secret_key = clerk_configuration()
    if not secret_key:
        raise HTTPException(503, "Configure CLERK_SECRET_KEY no backend/.env.")
    response = requests.get(
        f"https://api.clerk.com/v1/users/{user_id}/oauth_access_tokens/google",
        headers={"Authorization": f"Bearer {secret_key}"},
        timeout=20,
    )
    if not response.ok:
        raise HTTPException(
            502,
            "Clerk não conseguiu obter o token Google. Verifique a conexão e tente novamente.",
        )
    tokens = response.json().get("data", [])
    if not tokens or not tokens[0].get("token"):
        raise HTTPException(
            409,
            "Conecte sua conta Google no perfil Clerk para usar a Agenda.",
        )
    token = tokens[0]
    required_scope = "https://www.googleapis.com/auth/calendar.events"
    if required_scope not in token.get("scopes", []):
        raise HTTPException(
            403,
            "A conexão Google ainda não concedeu acesso aos eventos do Calendar. "
            "Abra o perfil Clerk e reconecte o Google para autorizar esse acesso.",
        )
    return token["token"]


def create_google_event(access_token: str, title: str, description: str = ""):
    now = datetime.now(timezone.utc)
    end = (now + timedelta(hours=1)).isoformat().replace("+00:00", "Z")
    start = now.isoformat().replace("+00:00", "Z")
    response = requests.post(
        "https://www.googleapis.com/calendar/v3/calendars/primary/events",
        headers={
            "Authorization": f"Bearer {access_token}",
            "Content-Type": "application/json",
        },
        json={
            "summary": title,
            "description": description,
            "start": {"dateTime": start},
            "end": {"dateTime": end},
        },
        timeout=20,
    )
    if not response.ok:
        raise HTTPException(502, "O Google Agenda recusou a criação do evento.")
    return response.json()


def fetch_google_events(access_token: str, time_min: str, time_max: str | None = None):
    params = {
        "timeMin": time_min,
        "singleEvents": "true",
        "orderBy": "startTime",
        "maxResults": 50,
    }
    if time_max:
        params["timeMax"] = time_max
    response = requests.get(
        "https://www.googleapis.com/calendar/v3/calendars/primary/events",
        headers={"Authorization": f"Bearer {access_token}"},
        params=params,
        timeout=20,
    )
    if not response.ok:
        raise HTTPException(
            502,
            "Falha ao consultar o Google Agenda. Reconecte sua conta e tente novamente.",
        )
    events = []
    for item in response.json().get("items", []):
        if item.get("status") == "cancelled":
            continue
        start = item.get("start", {})
        end = item.get("end", {})
        events.append({
            "id": item["id"],
            "summary": item.get("summary") or "Reunião",
            "description": item.get("description"),
            "start_at": start.get("dateTime") or start.get("date"),
            "end_at": end.get("dateTime") or end.get("date"),
            "html_link": item.get("htmlLink"),
            "attendees": [
                attendee["email"] for attendee in item.get("attendees", [])
                if attendee.get("email")
            ],
        })
    return events


@app.get("/")
def index():
    return FileResponse(STATIC_DIR / "index.html")


@app.get("/api/health")
def health():
    return {"status": "ok", "service": "atavoz"}


@app.get("/api/config")
def public_config():
    publishable_key, frontend_api_url, _ = clerk_configuration()
    return {
        "clerk_enabled": bool(publishable_key and frontend_api_url),
        "clerk_publishable_key": publishable_key,
        "clerk_frontend_api_url": frontend_api_url,
    }


@app.get("/api/google/status")
def google_status(user_id: str = Depends(require_clerk_user)):
    _, _, secret_key = clerk_configuration()
    if not secret_key:
        return {
            "configured": False,
            "connected": False,
            "message": "Configure CLERK_SECRET_KEY para consultar a conexão Google.",
        }
    try:
        get_google_access_token(user_id)
    except HTTPException as exc:
        if exc.status_code in (403, 409):
            return {
                "configured": True,
                "connected": False,
                "message": exc.detail,
            }
        raise
    return {
        "configured": True,
        "connected": True,
    }


@app.get("/api/google/events")
def google_events(
    time_min: str | None = None,
    time_max: str | None = None,
    user_id: str = Depends(require_clerk_user),
):
    access_token = get_google_access_token(user_id)
    return fetch_google_events(
        access_token,
        time_min or datetime.now(timezone.utc).isoformat(),
        time_max,
    )


@app.post("/api/google/events/sync")
def sync_google_events(user_id: str = Depends(require_clerk_user)):
    access_token = get_google_access_token(user_id)
    return fetch_google_events(
        access_token,
        datetime.now(timezone.utc).isoformat(),
    )


@app.post("/api/meetings")
async def create_meeting(
    title: str = Form(...),
    organizer: str = Form(""),
    create_google_event_for_meeting: bool = Form(False),
    user_id: str = Depends(require_clerk_user),
    audio: UploadFile = File(...)
):
    title = title.strip()
    if not title:
        raise HTTPException(400, "Informe o título da reunião.")
    if not audio.content_type or not (
        audio.content_type.startswith("audio/") or
        audio.content_type == "application/octet-stream"
    ):
        raise HTTPException(400, "O arquivo enviado não parece ser um áudio.")

    google_token = (
        get_google_access_token(user_id)
        if create_google_event_for_meeting else None
    )
    meeting_id = str(uuid.uuid4())
    extension = Path(audio.filename or "meeting.webm").suffix or ".webm"
    destination = AUDIO_DIR / f"{meeting_id}{extension}"
    data = await audio.read()

    if not data:
        raise HTTPException(400, "O áudio está vazio.")
    if len(data) > 100 * 1024 * 1024:
        raise HTTPException(413, "O limite de envio é 100 MB.")

    destination.write_bytes(data)
    transcript = None
    status = "audio_saved"

    # A transcrição é opcional. Se faster-whisper não estiver instalado,
    # o áudio permanece salvo e poderá ser transcrito em uma etapa posterior.
    try:
        transcript = transcribe_audio_file(destination)
        status = "transcribed" if transcript else "audio_saved"
    except ImportError:
        status = "audio_saved_transcription_not_installed"
    except Exception as exc:
        print(f"Transcrição não concluída: {exc}")
        status = "audio_saved_transcription_error"

    created_at = datetime.now(timezone.utc).isoformat()
    google_event = None
    if google_token:
        try:
            google_event = create_google_event(
                google_token,
                title,
                f"Reunião criada pelo Atavoz. Responsável: {organizer.strip() or 'não informado'}",
            )
        except HTTPException:
            destination.unlink(missing_ok=True)
            raise

    with connect() as con:
        con.execute("""
            INSERT INTO meetings
            (id, title, organizer, created_at, audio_file, transcript, status, user_id)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        """, (
            meeting_id, title, organizer.strip(), created_at,
            destination.name, transcript, status, user_id
        ))

    google_event_id = google_event["id"] if google_event else None
    if google_event_id:
        with connect() as con:
            con.execute(
                "UPDATE meetings SET google_event_id = ? WHERE id = ?",
                (google_event_id, meeting_id),
            )

    return {
        "id": meeting_id,
        "title": title,
        "created_at": created_at,
        "status": status,
        "transcript": transcript,
        "google_event_id": google_event_id,
    }


@app.get("/api/meetings")
def list_meetings(user_id: str = Depends(require_clerk_user)):
    with connect() as con:
        rows = con.execute("""
            SELECT id, title, organizer, created_at, transcript, status
            FROM meetings WHERE user_id = ? ORDER BY created_at DESC
        """, (user_id,)).fetchall()
    return [dict(row) for row in rows]


@app.post("/api/meetings/{meeting_id}/transcribe")
def transcribe_saved_meeting(
    meeting_id: str,
    user_id: str = Depends(require_clerk_user),
):
    with connect() as con:
        row = con.execute(
            "SELECT audio_file, transcript FROM meetings WHERE id = ? AND user_id = ?",
            (meeting_id, user_id),
        ).fetchone()
    if not row:
        raise HTTPException(404, "Reunião não encontrada.")
    if row["transcript"]:
        return {"status": "transcribed", "transcript": row["transcript"]}

    audio_root = AUDIO_DIR.resolve()
    audio_path = (audio_root / row["audio_file"]).resolve()
    if audio_path.parent != audio_root:
        raise HTTPException(500, "Caminho do áudio inválido.")
    if not audio_path.is_file():
        raise HTTPException(404, "Arquivo de áudio não encontrado.")

    try:
        transcript = transcribe_audio_file(audio_path)
    except ImportError as exc:
        with connect() as con:
            con.execute(
                "UPDATE meetings SET status = ? WHERE id = ? AND user_id = ?",
                ("audio_saved_transcription_not_installed", meeting_id, user_id),
            )
        raise HTTPException(
            503,
            "faster-whisper não está instalado neste servidor.",
        ) from exc
    except Exception as exc:
        print(f"Falha ao transcrever reunião {meeting_id}: {exc}")
        with connect() as con:
            con.execute(
                "UPDATE meetings SET status = ? WHERE id = ? AND user_id = ?",
                ("audio_saved_transcription_error", meeting_id, user_id),
            )
        raise HTTPException(
            500,
            "Não foi possível transcrever o áudio. Tente novamente.",
        ) from exc

    status = "transcribed" if transcript else "audio_saved"
    with connect() as con:
        con.execute(
            "UPDATE meetings SET transcript = ?, status = ? WHERE id = ? AND user_id = ?",
            (transcript or None, status, meeting_id, user_id),
        )
    return {
        "status": status,
        "transcript": transcript or None,
        "message": None if transcript else "Nenhuma fala foi detectada no áudio.",
    }


@app.get("/api/meetings/{meeting_id}/audio")
def get_audio(
    meeting_id: str,
    user_id: str = Depends(require_clerk_user),
):
    with connect() as con:
        row = con.execute(
            "SELECT audio_file FROM meetings WHERE id = ? AND user_id = ?",
            (meeting_id, user_id),
        ).fetchone()
    if not row:
        raise HTTPException(404, "Reunião não encontrada.")
    path = AUDIO_DIR / row["audio_file"]
    if not path.exists():
        raise HTTPException(404, "Arquivo de áudio não encontrado.")
    return FileResponse(path)


@app.get("/api/meetings/{meeting_id}")
def get_meeting(
    meeting_id: str,
    user_id: str = Depends(require_clerk_user),
):
    with connect() as con:
        row = con.execute("""
            SELECT id, title, organizer, created_at, transcript, status
            FROM meetings WHERE id = ? AND user_id = ?
        """, (meeting_id, user_id)).fetchone()
    if not row:
        raise HTTPException(404, "Reunião não encontrada.")
    return dict(row)

class MeetingAIRequest(BaseModel):
    kind: str
    question: str | None = None


MEETING_AI_PROMPTS = {
    "summary_short": "Crie um resumo curto em ate cinco topicos.",
    "summary_detailed": "Crie um resumo detalhado dividido por temas, encaminhamentos e pendencias.",
    "summary_citations": "Crie um resumo detalhado com citacoes curtas e literais para sustentar as afirmacoes. Nao invente tempos.",
    "actions": "Liste itens de acao e indique responsavel ou prazo somente quando estiverem explicitos. Marque os ausentes como nao definidos.",
    "decisions": "Liste somente decisoes tomadas, separando-as de sugestoes e assuntos em aberto.",
    "highlights": "Liste os principais destaques em topicos curtos.",
    "tasks": "Converta encaminhamentos em tarefas. Nao invente responsaveis nem prazos.",
    "slides": "Prepare um roteiro de cinco a oito slides com titulo e pontos principais baseados apenas na transcricao.",
}


def gemini_text(prompt: str) -> str:
    api_key = os.getenv("GEMINI_API_KEY", "").strip()
    if not api_key:
        raise HTTPException(503, "Configure GEMINI_API_KEY em Atavoz_MVP/backend/.env para ativar transcricao e IA.")
    model = os.getenv("GEMINI_MODEL", "gemini-3.8-flash").strip()
    try:
        response = requests.post(
            f"https://generativelanguage.googleapis.com/v1beta/models/{model}:generateContent",
            headers={"x-goog-api-key": api_key, "Content-Type": "application/json"},
            json={"contents": [{"parts": [{"text": prompt}]}]},
            timeout=120,
        )
    except requests.RequestException as exc:
        raise HTTPException(502, "Nao foi possivel conectar ao Gemini.") from exc
    if not response.ok:
        print(f"Gemini API retornou HTTP {response.status_code}.")
        raise HTTPException(502, "Gemini nao conseguiu analisar a reuniao. Confira a chave e tente novamente.")
    parts = response.json().get("candidates", [{}])[0].get("content", {}).get("parts", [])
    result = "\n".join(part.get("text", "") for part in parts).strip()
    if not result:
        raise HTTPException(502, "Gemini retornou uma resposta vazia.")
    return result


@app.get("/api/meetings/{meeting_id}/ai")
def get_meeting_ai(meeting_id: str, user_id: str = Depends(require_clerk_user)):
    with connect() as con:
        meeting = con.execute("SELECT id FROM meetings WHERE id = ? AND user_id = ?", (meeting_id, user_id)).fetchone()
        if not meeting:
            raise HTTPException(404, "Reuniao nao encontrada.")
        rows = con.execute(
            "SELECT id, request_type, question, result, created_at FROM meeting_ai_results "
            "WHERE meeting_id = ? AND user_id = ? ORDER BY created_at DESC",
            (meeting_id, user_id),
        ).fetchall()
    return [dict(row) for row in rows]


@app.post("/api/meetings/{meeting_id}/ai")
def analyze_meeting(meeting_id: str, payload: MeetingAIRequest, user_id: str = Depends(require_clerk_user)):
    kind = payload.kind.strip()
    question = (payload.question or "").strip()
    if kind not in MEETING_AI_PROMPTS and kind != "ask":
        raise HTTPException(400, "Funcao de IA nao reconhecida.")
    if kind == "ask" and not question:
        raise HTTPException(400, "Escreva uma pergunta sobre a reuniao.")
    with connect() as con:
        meeting = con.execute(
            "SELECT title, audio_file, transcript FROM meetings WHERE id = ? AND user_id = ?",
            (meeting_id, user_id),
        ).fetchone()
    if not meeting:
        raise HTTPException(404, "Reuniao nao encontrada.")
    transcript = meeting["transcript"]
    if not transcript:
        audio_root = AUDIO_DIR.resolve()
        audio_path = (audio_root / meeting["audio_file"]).resolve()
        if audio_path.parent != audio_root or not audio_path.is_file():
            raise HTTPException(404, "Arquivo de audio nao encontrado.")
        try:
            transcript = transcribe_audio_file(audio_path)
        except ImportError as exc:
            raise HTTPException(503, "Instale faster-whisper ou configure GEMINI_API_KEY para transcrever.") from exc
        except Exception as exc:
            raise HTTPException(502, "Nao foi possivel transcrever o audio.") from exc
        with connect() as con:
            con.execute(
                "UPDATE meetings SET transcript = ?, status = ? WHERE id = ? AND user_id = ?",
                (transcript or None, "transcribed" if transcript else "audio_saved", meeting_id, user_id),
            )
    if not transcript:
        raise HTTPException(422, "Nao foi encontrada fala reconhecivel para analisar.")
    instruction = (
        "Responda a pergunta somente com base na transcricao. Se ela nao contiver a resposta, diga isso."
        if kind == "ask" else MEETING_AI_PROMPTS[kind]
    )
    prompt = (
        "Voce e o assistente de atas do ComGestor. Responda em portugues do Brasil. Use apenas a transcricao; "
        "nao invente fatos, nomes, datas, decisoes, tarefas, responsaveis ou prazos. "
        f"{instruction}\n\nReuniao: {meeting['title']}\n\nTranscricao:\n{transcript}"
    )
    if kind == "ask":
        prompt += f"\n\nPergunta:\n{question}"
    result = gemini_text(prompt)
    result_id = str(uuid.uuid4())
    created_at = datetime.now(timezone.utc).isoformat()
    with connect() as con:
        con.execute(
            "INSERT INTO meeting_ai_results (id, meeting_id, user_id, request_type, question, result, created_at) "
            "VALUES (?, ?, ?, ?, ?, ?, ?)",
            (result_id, meeting_id, user_id, kind, question or None, result, created_at),
        )
    return {"id": result_id, "kind": kind, "question": question or None, "result": result, "created_at": created_at}
