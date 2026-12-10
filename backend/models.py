"""Pydantic schemas for request/response validation."""
from typing import Literal, Optional

from pydantic import BaseModel, Field, model_validator


# ---------- Auth / users ----------
class LoginRequest(BaseModel):
    username: str = Field(min_length=2, max_length=30, pattern=r"^[A-Za-z0-9_.\-]+$")
    room_passcode: str = Field(min_length=1, max_length=128)


class UserOut(BaseModel):
    id: int
    username: str
    xp: int
    streak: int
    last_active_date: Optional[str] = None


class LeaderboardEntry(BaseModel):
    rank: int
    username: str
    xp: int
    streak: int


# ---------- Materials ----------
class MaterialOut(BaseModel):
    id: int
    title: str
    subject: str
    content_preview: str
    has_text: bool
    file_url: Optional[str] = None
    uploaded_by: str
    created_at: str
    quiz_count: int


# ---------- Quizzes ----------
class GeneratedQuestion(BaseModel):
    """Shape Gemini must return (kept constraint-free so it maps cleanly to a Gemini schema)."""
    question: str
    options: list[str]
    correct_index: int


class QuizQuestionOut(BaseModel):
    id: int
    material_id: int
    question: str
    options: list[str]  # correct answer is never sent to the client


class GenerateQuizResponse(BaseModel):
    material_id: int
    created: int
    questions: list[QuizQuestionOut]


class AnswerIn(BaseModel):
    quiz_id: int
    selected_index: int = Field(ge=0, le=3)


class QuizSubmitRequest(BaseModel):
    material_id: int
    answers: list[AnswerIn] = Field(min_length=1, max_length=100)


class AnswerResult(BaseModel):
    quiz_id: int
    selected_index: int
    correct_index: int
    correct: bool


class QuizSubmitResponse(BaseModel):
    score: int
    total: int
    xp_awarded: int
    new_xp: int
    results: list[AnswerResult]


# ---------- Targets ----------
class TargetCreate(BaseModel):
    title: str = Field(min_length=1, max_length=120)
    target_type: Literal["topic", "timer"]
    duration_minutes: Optional[int] = Field(default=None, ge=1, le=600)

    @model_validator(mode="after")
    def check_duration(self):
        self.title = self.title.strip()
        if not self.title:
            raise ValueError("Title cannot be blank")
        if self.target_type == "timer" and self.duration_minutes is None:
            raise ValueError("Timer targets need duration_minutes")
        if self.target_type == "topic":
            self.duration_minutes = None
        return self


class TargetOut(BaseModel):
    id: int
    title: str
    target_type: Literal["topic", "timer"]
    duration_minutes: Optional[int]
    assigned_by: str
    completed_by: list[str]
    completed_by_me: bool


class TargetCompleteResponse(BaseModel):
    target: TargetOut
    xp_awarded: int
    new_xp: int
