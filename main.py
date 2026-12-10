"""SquadStudy API: FastAPI routes, SQLite persistence, Gemini quiz generation.

Run from the backend/ folder:  uvicorn main:app --reload
"""
import json
import logging
import os
import secrets
import sqlite3
import uuid
from contextlib import asynccontextmanager
from datetime import date, timedelta
from pathlib import Path
from typing import Optional

from dotenv import load_dotenv
from fastapi import Depends, FastAPI, File, Form, Header, HTTPException, UploadFile
from fastapi.concurrency import run_in_threadpool
from fastapi.staticfiles import StaticFiles

BACKEND_DIR = Path(__file__).resolve().parent
ROOT_DIR = BACKEND_DIR.parent
load_dotenv(ROOT_DIR / ".env")

from database import get_db, init_db  # noqa: E402
from models import (  # noqa: E402
    AnswerResult, GeneratedQuestion, GenerateQuizResponse, LeaderboardEntry, LoginRequest,
    MaterialOut, QuizQuestionOut, QuizSubmitRequest, QuizSubmitResponse, TargetCompleteResponse,
    TargetCreate, TargetOut, UserOut,
)

log = logging.getLogger("squadstudy")

FRONTEND_DIR = ROOT_DIR / "frontend"
UPLOAD_DIR = BACKEND_DIR / "uploads"
UPLOAD_DIR.mkdir(exist_ok=True)

ALLOWED_EXTENSIONS = {".pdf", ".png", ".jpg", ".jpeg", ".webp", ".txt", ".md"}
MAX_UPLOAD_BYTES = 10 * 1024 * 1024          # 10 MB
MAX_CONTENT_CHARS = 200_000                  # stored note text
MAX_PROMPT_CHARS = 30_000                    # text sent to Gemini
XP_PER_CORRECT = 20
XP_PER_TARGET = 50
QUESTIONS_PER_QUIZ = 5
GEMINI_MODEL = "gemini-2.5-flash"

ROOM_PASSCODE = os.getenv("ROOM_PASSCODE")
if not ROOM_PASSCODE:
    raise RuntimeError("ROOM_PASSCODE is not set. Add it to the .env file at the project root.")


@asynccontextmanager
async def lifespan(_: FastAPI):
    init_db()
    yield


app = FastAPI(title="SquadStudy", version="1.0.0", lifespan=lifespan)


# ======================================================================
# Helpers
# ======================================================================
def passcode_ok(candidate: str) -> bool:
    return secrets.compare_digest(candidate.encode(), ROOM_PASSCODE.encode())


def touch_streak(conn: sqlite3.Connection, username: str) -> None:
    """Update streak: same day = unchanged, consecutive day = +1, gap = reset to 1."""
    row = conn.execute(
        "SELECT streak, last_active_date FROM users WHERE username = ?", (username,)
    ).fetchone()
    today = date.today()
    last = date.fromisoformat(row["last_active_date"]) if row["last_active_date"] else None
    if last == today:
        return
    streak = row["streak"] + 1 if last == today - timedelta(days=1) else 1
    conn.execute(
        "UPDATE users SET streak = ?, last_active_date = ? WHERE username = ?",
        (streak, today.isoformat(), username),
    )


def award_xp(conn: sqlite3.Connection, username: str, amount: int) -> int:
    touch_streak(conn, username)
    if amount:
        conn.execute("UPDATE users SET xp = xp + ? WHERE username = ?", (amount, username))
    return conn.execute("SELECT xp FROM users WHERE username = ?", (username,)).fetchone()["xp"]


def current_user(
    x_username: str = Header(..., alias="X-Username"),
    x_room_passcode: str = Header(..., alias="X-Room-Passcode"),
) -> dict:
    """Every protected route requires the username + shared passcode headers."""
    if not passcode_ok(x_room_passcode):
        raise HTTPException(401, "Invalid room passcode")
    with get_db() as conn:
        row = conn.execute("SELECT * FROM users WHERE username = ?", (x_username,)).fetchone()
    if not row:
        raise HTTPException(401, "Unknown user, please log in again")
    return dict(row)


def material_out(row: sqlite3.Row) -> MaterialOut:
    text = row["content_text"] or ""
    return MaterialOut(
        id=row["id"],
        title=row["title"],
        subject=row["subject"],
        content_preview=text[:400],
        has_text=bool(text.strip()),
        file_url=f"/uploads/{row['file_path']}" if row["file_path"] else None,
        uploaded_by=row["uploaded_by"],
        created_at=row["created_at"],
        quiz_count=row["quiz_count"],
    )


def target_out(row: sqlite3.Row, username: str) -> TargetOut:
    completed = json.loads(row["completed_by_json"] or "[]")
    return TargetOut(
        id=row["id"],
        title=row["title"],
        target_type=row["target_type"],
        duration_minutes=row["duration_minutes"],
        assigned_by=row["assigned_by"],
        completed_by=completed,
        completed_by_me=username.lower() in {c.lower() for c in completed},
    )


def extract_pdf_text(path: Path) -> str:
    try:
        from pypdf import PdfReader
        reader = PdfReader(str(path))
        text = "\n".join((page.extract_text() or "") for page in reader.pages)
        return text.strip()[:MAX_CONTENT_CHARS]
    except Exception as exc:  # corrupt / encrypted / scanned PDFs
        log.warning("PDF text extraction failed for %s: %s", path.name, exc)
        return ""


def call_gemini(title: str, subject: str, text: str) -> list[GeneratedQuestion]:
    """Blocking call to Gemini; returns exactly QUESTIONS_PER_QUIZ validated questions."""
    api_key = os.getenv("GEMINI_API_KEY")
    if not api_key:
        raise HTTPException(503, "Quiz generation is unavailable: GEMINI_API_KEY is not set")

    from google import genai
    from google.genai import types

    prompt = (
        f"You are a tutor writing a practice quiz for students.\n"
        f"Material title: {title}\nSubject: {subject}\n\n"
        f"Write exactly {QUESTIONS_PER_QUIZ} multiple-choice questions that test understanding "
        f"of the study material below. Rules:\n"
        f"- Each question has exactly 4 distinct, plausible options.\n"
        f"- Exactly one option is correct; correct_index is its 0-based position (0-3).\n"
        f"- Vary the position of the correct answer across questions.\n"
        f"- Base every question only on the material. Do not number the options.\n\n"
        f"--- STUDY MATERIAL ---\n{text}\n--- END ---"
    )

    try:
        client = genai.Client(api_key=api_key)
        response = client.models.generate_content(
            model=GEMINI_MODEL,
            contents=prompt,
            config=types.GenerateContentConfig(
                response_mime_type="application/json",
                response_schema=list[GeneratedQuestion],
                temperature=0.4,
            ),
        )
        raw = json.loads(response.text or "[]")
    except HTTPException:
        raise
    except Exception as exc:
        log.exception("Gemini request failed")
        raise HTTPException(502, f"AI quiz generation failed: {exc.__class__.__name__}") from exc

    valid: list[GeneratedQuestion] = []
    for item in raw if isinstance(raw, list) else []:
        try:
            q = GeneratedQuestion.model_validate(item)
        except Exception:
            continue
        options = [str(o).strip() for o in q.options]
        if (
            q.question.strip()
            and len(options) == 4
            and all(options)
            and len({o.lower() for o in options}) == 4
            and 0 <= q.correct_index <= 3
        ):
            valid.append(GeneratedQuestion(question=q.question.strip(), options=options,
                                           correct_index=q.correct_index))

    if len(valid) < QUESTIONS_PER_QUIZ:
        raise HTTPException(502, "The AI returned an incomplete quiz. Try generating again.")
    return valid[:QUESTIONS_PER_QUIZ]


# ======================================================================
# Auth
# ======================================================================
@app.post("/api/login", response_model=UserOut)
def login(body: LoginRequest):
    if not passcode_ok(body.room_passcode):
        raise HTTPException(401, "Wrong room passcode")
    with get_db() as conn:
        conn.execute("INSERT OR IGNORE INTO users (username) VALUES (?)", (body.username,))
        touch_streak(conn, body.username)
        row = conn.execute("SELECT * FROM users WHERE username = ?", (body.username,)).fetchone()
    return UserOut(**dict(row))


# ======================================================================
# Materials
# ======================================================================
MATERIAL_SELECT = """
    SELECT m.*, (SELECT COUNT(*) FROM quizzes q WHERE q.material_id = m.id) AS quiz_count
    FROM materials m
"""


@app.get("/api/materials", response_model=list[MaterialOut])
def list_materials(user: dict = Depends(current_user)):
    with get_db() as conn:
        rows = conn.execute(MATERIAL_SELECT + " ORDER BY m.created_at DESC, m.id DESC").fetchall()
    return [material_out(r) for r in rows]


@app.post("/api/materials", response_model=MaterialOut, status_code=201)
async def create_material(
    title: str = Form(..., max_length=120),
    subject: str = Form(..., max_length=60),
    content_text: str = Form(""),
    file: Optional[UploadFile] = File(None),
    user: dict = Depends(current_user),
):
    title, subject, content_text = title.strip(), subject.strip(), content_text.strip()
    if not title or not subject:
        raise HTTPException(422, "Title and subject are required")
    if len(content_text) > MAX_CONTENT_CHARS:
        raise HTTPException(413, f"Notes are too long (max {MAX_CONTENT_CHARS:,} characters)")

    stored_name: Optional[str] = None
    if file is not None and file.filename:
        ext = Path(file.filename).suffix.lower()
        if ext not in ALLOWED_EXTENSIONS:
            raise HTTPException(415, f"Unsupported file type. Allowed: {', '.join(sorted(ALLOWED_EXTENSIONS))}")
        data = await file.read(MAX_UPLOAD_BYTES + 1)
        if len(data) > MAX_UPLOAD_BYTES:
            raise HTTPException(413, "File is larger than 10 MB")
        if not data:
            raise HTTPException(422, "Uploaded file is empty")
        stored_name = f"{uuid.uuid4().hex}{ext}"
        dest = UPLOAD_DIR / stored_name
        dest.write_bytes(data)

        # Fill content_text from the file when the user didn't paste any notes
        if not content_text:
            if ext == ".pdf":
                content_text = await run_in_threadpool(extract_pdf_text, dest)
            elif ext in {".txt", ".md"}:
                content_text = data.decode("utf-8", errors="ignore")[:MAX_CONTENT_CHARS]

    if not content_text and not stored_name:
        raise HTTPException(422, "Add some notes or attach a file")

    with get_db() as conn:
        cur = conn.execute(
            "INSERT INTO materials (title, subject, content_text, file_path, uploaded_by) VALUES (?, ?, ?, ?, ?)",
            (title, subject, content_text, stored_name, user["username"]),
        )
        row = conn.execute(MATERIAL_SELECT + " WHERE m.id = ?", (cur.lastrowid,)).fetchone()
    return material_out(row)


@app.post("/api/materials/{material_id}/generate-quiz", response_model=GenerateQuizResponse)
async def generate_quiz(material_id: int, user: dict = Depends(current_user)):
    with get_db() as conn:
        mat = conn.execute("SELECT * FROM materials WHERE id = ?", (material_id,)).fetchone()
    if not mat:
        raise HTTPException(404, "Material not found")
    text = (mat["content_text"] or "").strip()
    if len(text) < 80:
        raise HTTPException(422, "This material doesn't have enough text to build a quiz. Add notes to it first.")

    questions = await run_in_threadpool(
        call_gemini, mat["title"], mat["subject"], text[:MAX_PROMPT_CHARS]
    )

    out: list[QuizQuestionOut] = []
    with get_db() as conn:
        for q in questions:
            cur = conn.execute(
                "INSERT INTO quizzes (material_id, question, options_json, correct_index, created_by) "
                "VALUES (?, ?, ?, ?, ?)",
                (material_id, q.question, json.dumps(q.options), q.correct_index, user["username"]),
            )
            out.append(QuizQuestionOut(id=cur.lastrowid, material_id=material_id,
                                       question=q.question, options=q.options))
    return GenerateQuizResponse(material_id=material_id, created=len(out), questions=out)


# ======================================================================
# Quizzes
# ======================================================================
@app.get("/api/quizzes/{material_id}", response_model=list[QuizQuestionOut])
def get_quiz(material_id: int, user: dict = Depends(current_user)):
    with get_db() as conn:
        rows = conn.execute(
            "SELECT id, material_id, question, options_json FROM quizzes WHERE material_id = ? ORDER BY id",
            (material_id,),
        ).fetchall()
    return [
        QuizQuestionOut(id=r["id"], material_id=r["material_id"], question=r["question"],
                        options=json.loads(r["options_json"]))
        for r in rows
    ]


@app.post("/api/quizzes/submit", response_model=QuizSubmitResponse)
def submit_quiz(body: QuizSubmitRequest, user: dict = Depends(current_user)):
    ids = [a.quiz_id for a in body.answers]
    if len(ids) != len(set(ids)):
        raise HTTPException(422, "Each question can only be answered once per submission")

    with get_db() as conn:
        placeholders = ",".join("?" * len(ids))
        rows = conn.execute(
            f"SELECT id, correct_index FROM quizzes WHERE material_id = ? AND id IN ({placeholders})",
            (body.material_id, *ids),
        ).fetchall()
        correct_map = {r["id"]: r["correct_index"] for r in rows}
        if len(correct_map) != len(ids):
            raise HTTPException(422, "Some questions don't belong to this material")

        results = [
            AnswerResult(quiz_id=a.quiz_id, selected_index=a.selected_index,
                         correct_index=correct_map[a.quiz_id],
                         correct=a.selected_index == correct_map[a.quiz_id])
            for a in body.answers
        ]
        score = sum(r.correct for r in results)
        xp = score * XP_PER_CORRECT
        new_xp = award_xp(conn, user["username"], xp)

    return QuizSubmitResponse(score=score, total=len(results), xp_awarded=xp, new_xp=new_xp, results=results)


# ======================================================================
# Targets
# ======================================================================
@app.get("/api/targets", response_model=list[TargetOut])
def list_targets(user: dict = Depends(current_user)):
    with get_db() as conn:
        rows = conn.execute("SELECT * FROM targets ORDER BY id DESC").fetchall()
    return [target_out(r, user["username"]) for r in rows]


@app.post("/api/targets", response_model=TargetOut, status_code=201)
def create_target(body: TargetCreate, user: dict = Depends(current_user)):
    with get_db() as conn:
        cur = conn.execute(
            "INSERT INTO targets (title, target_type, duration_minutes, assigned_by) VALUES (?, ?, ?, ?)",
            (body.title, body.target_type, body.duration_minutes, user["username"]),
        )
        row = conn.execute("SELECT * FROM targets WHERE id = ?", (cur.lastrowid,)).fetchone()
    return target_out(row, user["username"])


@app.post("/api/targets/{target_id}/complete", response_model=TargetCompleteResponse)
def complete_target(target_id: int, user: dict = Depends(current_user)):
    username = user["username"]
    with get_db() as conn:
        conn.execute("BEGIN IMMEDIATE")  # lock so concurrent completions don't clobber the JSON list
        row = conn.execute("SELECT * FROM targets WHERE id = ?", (target_id,)).fetchone()
        if not row:
            raise HTTPException(404, "Target not found")

        completed = json.loads(row["completed_by_json"] or "[]")
        if username.lower() in {c.lower() for c in completed}:
            xp_now = conn.execute("SELECT xp FROM users WHERE username = ?", (username,)).fetchone()["xp"]
            return TargetCompleteResponse(target=target_out(row, username), xp_awarded=0, new_xp=xp_now)

        completed.append(username)
        conn.execute("UPDATE targets SET completed_by_json = ? WHERE id = ?", (json.dumps(completed), target_id))
        new_xp = award_xp(conn, username, XP_PER_TARGET)
        row = conn.execute("SELECT * FROM targets WHERE id = ?", (target_id,)).fetchone()

    return TargetCompleteResponse(target=target_out(row, username), xp_awarded=XP_PER_TARGET, new_xp=new_xp)


# ======================================================================
# Leaderboard
# ======================================================================
@app.get("/api/leaderboard", response_model=list[LeaderboardEntry])
def leaderboard(user: dict = Depends(current_user)):
    with get_db() as conn:
        rows = conn.execute(
            "SELECT username, xp, streak FROM users ORDER BY xp DESC, username COLLATE NOCASE ASC"
        ).fetchall()
    return [LeaderboardEntry(rank=i + 1, username=r["username"], xp=r["xp"], streak=r["streak"])
            for i, r in enumerate(rows)]


# ======================================================================
# Static files (mounted last so /api routes take priority)
# ======================================================================
app.mount("/uploads", StaticFiles(directory=UPLOAD_DIR), name="uploads")
app.mount("/", StaticFiles(directory=FRONTEND_DIR, html=True), name="frontend")
