import json
import logging
import re
from time import time
from typing import Any, Literal

import bcrypt
from fastapi import APIRouter, Depends, Query, HTTPException
from fastapi.responses import JSONResponse
from langchain_core.messages import HumanMessage
from langchain_core.runnables import RunnableConfig
from pydantic import BaseModel, EmailStr, Field
from sqlalchemy import create_engine, text, or_
from sqlalchemy.orm import Session, selectinload

from src.agent.graph import graph
from src.agent.state import State
from src.api.deps import validate_thread_id
from src.core.config import config
from src.core.db import ConversationMessage, Project, ProjectMember, User, get_db
from src.core.models import DatabaseCredentials, Message
from src.core.utils import generate_uuid, normalize_sql_rows
from src.indexer.index import index_database, construct_db_uri

router = APIRouter(prefix="/v1")
logger = logging.getLogger(__name__)

STATE_CACHE_TTL_SECONDS = 3600
STATE_CACHE: dict[str, dict[str, Any]] = {}


class AuthPayload(BaseModel):
    email: EmailStr
    password: str = Field(min_length=1)
    name: str | None = None


class Member(BaseModel):
    email: EmailStr
    role: Literal["owner", "editor", "viewer"]


class ProjectCreatePayload(BaseModel):
    owner_email: EmailStr
    name: str
    mode: Literal["existing", "supabase", "local"]
    credentials: DatabaseCredentials


class InvitePayload(BaseModel):
    user_email: EmailStr
    invite_email: EmailStr
    role: Literal["owner", "editor", "viewer"]


class ExecuteSQLRequest(BaseModel):
    query: str


class PersistedChatMessage(BaseModel):
    id: str
    role: Literal["assistant", "user"]
    content: str
    sql_query: str | None = None
    rows: list[dict] | None = None
    created_at: str


def index_database_or_raise(database_uri: str, thread_id: str) -> tuple[str, Any]:
    database_summary, database_structure = index_database(database_uri, thread_id)
    if isinstance(database_structure, str) and database_structure.startswith("Error:"):
        raise HTTPException(status_code=400, detail={"error": database_structure})
    return database_summary, database_structure


def serialize_project(project: Project) -> dict:
    return {
        "id": project.id,
        "name": project.name,
        "mode": project.mode,
        "owner_email": project.owner_email,
        "members": [
            {"email": member.email, "role": member.role}
            for member in sorted(project.members, key=lambda item: item.id)
        ],
        "thread_id": project.thread_id,
        "schema": project.schema,
        "credentials": project.credentials,
        "current_sql": project.current_sql,
        "last_result": project.last_result,
        "messages": [
            {
                "id": message.id,
                "role": message.role,
                "content": message.content,
                "sql_query": message.sql_query,
                "rows": message.rows,
                "created_at": message.created_at.isoformat(),
            }
            for message in sorted(project.messages, key=lambda item: item.created_at)
        ],
    }


def hash_password(password: str) -> str:
    return bcrypt.hashpw(password.encode("utf-8"), bcrypt.gensalt()).decode("utf-8")


def verify_password(password: str, password_hash: str) -> bool:
    return bcrypt.checkpw(password.encode("utf-8"), password_hash.encode("utf-8"))


def save_message(
    db: Session,
    *,
    project: Project,
    role: Literal["assistant", "user"],
    content: str,
    sql_query: str | None = None,
    rows: list[dict] | None = None,
) -> ConversationMessage:
    message = ConversationMessage(
        id=generate_uuid(),
        project_id=project.id,
        thread_id=project.thread_id,
        role=role,
        content=content,
        sql_query=sql_query,
        rows=rows,
    )
    db.add(message)
    db.flush()
    return message


def get_project_by_thread_id(db: Session, thread_id: str) -> Project | None:
    return db.query(Project).filter(Project.thread_id == thread_id).first()


def extract_json(text: str):
    try:
        return json.loads(text)
    except Exception:
        pass

    text = text.replace("```json", "").replace("```", "")

    match = re.search(r"\{.*\}", text, re.DOTALL)
    if match:
        try:
            return json.loads(match.group())
        except Exception:
            pass

    return None


def extract_table_names_from_schema(schema_snapshot: str | None) -> list[str]:
    schema = schema_snapshot or ""

    names = re.findall(
        r"Table name:\s*([a-zA-Z_][a-zA-Z0-9_]*)",
        schema,
        re.IGNORECASE,
    )

    summary_match = re.search(
        r"Main tables:\s*([^.\n]+)",
        schema,
        re.IGNORECASE,
    )

    if summary_match:
        names.extend(
            item.strip().strip(",")
            for item in summary_match.group(1).split(",")
            if item.strip() and item.strip() != "..."
        )

    unique_names = []
    seen = set()

    for name in names:
        lowered = name.lower()
        if lowered not in seen:
            seen.add(lowered)
            unique_names.append(name)

    return unique_names


def infer_fallback_sql(user_message: str, schema_snapshot: str | None) -> str | None:
    normalized = user_message.lower().strip()
    tables = extract_table_names_from_schema(schema_snapshot)

    if not tables:
        return None

    intent_markers = (
        "give me all",
        "show me all",
        "show all",
        "select all",
        "list all",
        "get all",
        "all",
        "покажи все",
        "покажи всех",
        "выведи все",
        "выведи всех",
        "все",
        "всех",
    )

    if not any(marker in normalized for marker in intent_markers):
        return None

    for table in tables:
        table_lower = table.lower()

        variants = {
            table_lower,
            table_lower.rstrip("s"),
            f"{table_lower}s",
        }

        for variant in variants:
            if not variant:
                continue

            if re.search(rf"(^|\W){re.escape(variant)}($|\W)", normalized):
                return f"SELECT * FROM {table};"

    return None

def cache_project_state(thread_id: str, state: State) -> None:
    STATE_CACHE[thread_id] = {
        "expires_at": time() + STATE_CACHE_TTL_SECONDS,
        "state": State(**state.model_dump()),
    }


def get_cached_project_state(thread_id: str) -> State | None:
    item = STATE_CACHE.get(thread_id)
    if not item:
        return None

    if item["expires_at"] < time():
        STATE_CACHE.pop(thread_id, None)
        return None

    return item["state"]


def project_has_schema_context_column() -> bool:
    table = getattr(Project, "__table__", None)
    return bool(table is not None and "schema_context" in table.columns)


def project_schema_context_is_text_column() -> bool:
    if not project_has_schema_context_column():
        return False

    column = Project.__table__.columns["schema_context"]
    column_type_name = column.type.__class__.__name__.lower()
    return any(token in column_type_name for token in ("text", "char", "string"))


def load_project_schema_context(project: Project) -> Any | None:
    if not project_has_schema_context_column():
        return None

    raw_value = getattr(project, "schema_context", None)
    if raw_value is None:
        return None

    if isinstance(raw_value, str):
        try:
            return json.loads(raw_value)
        except Exception:
            return raw_value

    return raw_value


def save_project_schema_context(project: Project, schema_context: Any) -> None:
    if not project_has_schema_context_column():
        return

    if project_schema_context_is_text_column():
        setattr(project, "schema_context", json.dumps(schema_context, ensure_ascii=False))
        return

    setattr(project, "schema_context", schema_context)


def get_state_value(state: Any, key: str) -> Any:
    if isinstance(state, dict):
        return state.get(key)
    return getattr(state, key, None)


def build_project_state_from_project(project: Project) -> State:
    cached_state = get_cached_project_state(project.thread_id)
    if cached_state:
        return cached_state

    credentials = DatabaseCredentials.model_validate(project.credentials)
    database_uri = construct_db_uri(credentials)
    schema_context = load_project_schema_context(project)

    if not schema_context:
        database_summary, database_structure = index_database_or_raise(database_uri, project.thread_id)
        project.schema = database_summary
        save_project_schema_context(project, database_structure)
        schema_context = database_structure

    state = State(
        database_uri=database_uri,
        database_dialect=credentials.engine,
        schema_context=schema_context,
        messages=[],
    )
    cache_project_state(project.thread_id, state)
    return state


@router.post("/auth/register")
def register_user(payload: AuthPayload, db: Session = Depends(get_db)):
    email = payload.email.lower()
    existing_user = db.query(User).filter(User.email == email).first()
    if existing_user:
        raise HTTPException(status_code=400, detail="User already exists")

    user = User(
        id=generate_uuid(),
        email=email,
        password_hash=hash_password(payload.password),
        name=payload.name or email.split("@")[0],
    )
    db.add(user)
    db.commit()

    return {"id": user.id, "email": user.email, "name": user.name}


@router.post("/auth/login")
def login_user(payload: AuthPayload, db: Session = Depends(get_db)):
    email = payload.email.lower()
    user = db.query(User).filter(User.email == email).first()
    if not user or not verify_password(payload.password, user.password_hash):
        raise HTTPException(status_code=401, detail="Invalid email or password")
    return {"id": user.id, "email": user.email, "name": user.name}


@router.get("/projects")
def list_projects(user_email: EmailStr = Query(...), db: Session = Depends(get_db)):
    email = user_email.lower()
    projects = (
        db.query(Project)
        .options(selectinload(Project.members), selectinload(Project.messages))
        .outerjoin(ProjectMember, ProjectMember.project_id == Project.id)
        .filter(or_(Project.owner_email == email, ProjectMember.email == email))
        .order_by(Project.created_at.desc())
        .all()
    )

    unique_projects = []
    seen_ids = set()
    for project in projects:
        if project.id in seen_ids:
            continue
        seen_ids.add(project.id)
        unique_projects.append(project)

    return {"projects": [serialize_project(project) for project in unique_projects]}


@router.post("/projects")
def create_project(payload: ProjectCreatePayload, db: Session = Depends(get_db)):
    owner_email = payload.owner_email.lower()
    owner = db.query(User).filter(User.email == owner_email).first()
    if not owner:
        raise HTTPException(status_code=400, detail="Owner is not registered")

    credentials = payload.credentials
    thread_id = generate_uuid()
    database_uri = construct_db_uri(credentials)

    database_summary, database_structure = index_database_or_raise(database_uri, thread_id)

    state_to_save = State(
        database_uri=database_uri,
        database_dialect=credentials.engine,
        schema_context=database_structure,
        messages=[],
    )

    graph.invoke(
        state_to_save,
        config=RunnableConfig(
            configurable={
                "thread_id": thread_id,
                "recursion_limit": 1,
                "init": True,
            },
        ),
    )
    cache_project_state(thread_id, state_to_save)

    project = Project(
        id=generate_uuid(),
        name=payload.name,
        mode=payload.mode,
        owner_email=owner_email,
        thread_id=thread_id,
        schema=database_summary,
        credentials=credentials.model_dump(),
        current_sql="-- SQL generated in this project will appear here",
    )
    save_project_schema_context(project, database_structure)

    db.add(project)
    db.flush()

    db.add(ProjectMember(project_id=project.id, email=owner_email, role="owner"))

    save_message(
        db,
        project=project,
        role="assistant",
        content="Welcome! Ask me anything about this specific database project, and I will generate SQL for this database only.",
    )
    save_message(
        db,
        project=project,
        role="assistant",
        content=f"Connected to project database.\n\nSchema snapshot:\n{database_summary}",
    )

    db.commit()
    db.refresh(project)

    project = (
        db.query(Project)
        .options(selectinload(Project.members), selectinload(Project.messages))
        .filter(Project.id == project.id)
        .first()
    )

    return serialize_project(project)


@router.post("/projects/connection-test")
def test_project_connection(credentials: DatabaseCredentials):
    database_uri = construct_db_uri(credentials)
    try:
        engine = create_engine(database_uri, pool_pre_ping=True)
        with engine.connect() as conn:
            conn.execute(text("SELECT 1"))
    except Exception as exc:
        raise HTTPException(status_code=400, detail={"error": f"Connection failed: {exc}"}) from exc

    return {"status": "ok"}


@router.post("/projects/{project_id}/reconnect")
def reconnect_project(project_id: str, user_email: EmailStr = Query(...), db: Session = Depends(get_db)):
    email = user_email.lower()
    project = (
        db.query(Project)
        .options(selectinload(Project.members))
        .filter(Project.id == project_id)
        .first()
    )
    if not project:
        raise HTTPException(status_code=404, detail="Project not found")

    member_emails = {member.email for member in project.members}
    if email != project.owner_email and email not in member_emails:
        raise HTTPException(status_code=403, detail="You do not have access to this project")

    try:
        credentials = DatabaseCredentials.model_validate(project.credentials)
        database_uri = construct_db_uri(credentials)
        database_summary, database_structure = index_database_or_raise(database_uri, project.thread_id)

        state_to_save = State(
            database_uri=database_uri,
            database_dialect=credentials.engine,
            schema_context=database_structure,
            messages=[],
        )

        graph.invoke(
            state_to_save,
            config=RunnableConfig(
                configurable={
                    "thread_id": project.thread_id,
                    "recursion_limit": 1,
                    "init": True,
                },
            ),
        )
        cache_project_state(project.thread_id, state_to_save)

        project.schema = database_summary
        save_project_schema_context(project, database_structure)
        db.commit()
    except HTTPException:
        raise
    except Exception as exc:
        logger.exception("Reconnect failed for project_id=%s thread_id=%s", project.id, project.thread_id)
        raise HTTPException(status_code=500, detail="Reconnect failed due to internal server error") from exc

    project = (
        db.query(Project)
        .options(selectinload(Project.members), selectinload(Project.messages))
        .filter(Project.id == project.id)
        .first()
    )
    return serialize_project(project)


@router.post("/projects/{project_id}/invite")
def invite_to_project(project_id: str, payload: InvitePayload, db: Session = Depends(get_db)):
    invite_email = payload.invite_email.lower()
    actor_email = payload.user_email.lower()

    invited_user = db.query(User).filter(User.email == invite_email).first()
    if not invited_user:
        raise HTTPException(status_code=400, detail="Invited user is not registered")

    project = (
        db.query(Project)
        .options(selectinload(Project.members), selectinload(Project.messages))
        .filter(Project.id == project_id)
        .first()
    )
    if not project:
        raise HTTPException(status_code=404, detail="Project not found")

    actor_membership = next((member for member in project.members if member.email == actor_email), None)
    if actor_email != project.owner_email and (not actor_membership or actor_membership.role != "owner"):
        raise HTTPException(status_code=403, detail="Only owners can invite members")

    existing_membership = next((member for member in project.members if member.email == invite_email), None)
    if not existing_membership:
        db.add(ProjectMember(project_id=project.id, email=invite_email, role=payload.role))
        db.commit()

    project = (
        db.query(Project)
        .options(selectinload(Project.members), selectinload(Project.messages))
        .filter(Project.id == project_id)
        .first()
    )

    return serialize_project(project)


@router.get("/test")
def test_connection():
    return {"status": "ok", "message": "Backend is reachable"}


@router.post("/conversation/init")
def init_conversation(credentials: DatabaseCredentials, use_test_db: bool = Query(default=False)):
    if use_test_db:
        credentials = DatabaseCredentials(
            engine=config.test_db_engine,
            host=config.test_db_host,
            port=config.test_db_port,
            username=config.test_db_username,
            password=config.test_db_password,
            database=config.test_db_name,
        )

    thread_id = generate_uuid()
    database_uri = construct_db_uri(credentials)

    database_summary, database_structure = index_database_or_raise(database_uri, thread_id)

    state_to_save = State(
        database_uri=database_uri,
        database_dialect=credentials.engine,
        schema_context=database_structure,
        messages=[],
    )

    graph.invoke(
        state_to_save,
        config=RunnableConfig(
            configurable={
                "thread_id": thread_id,
                "recursion_limit": 1,
                "init": True,
            },
        ),
    )
    cache_project_state(thread_id, state_to_save)

    return {
        "thread_id": thread_id,
        "schema": database_summary,
    }


@router.post("/conversation/{thread_id}/sql")
async def execute_sql(
    req: ExecuteSQLRequest,
    thread_id: str = Depends(validate_thread_id),
    db: Session = Depends(get_db),
):
    query = req.query
    project = db.query(Project).filter(Project.thread_id == thread_id).first()
    if not project:
        raise HTTPException(status_code=404, detail="Project not found for this thread")

    state = build_project_state_from_project(project)
    database_uri = state.database_uri

    try:
        engine = create_engine(database_uri)
        with engine.connect() as conn:
            result = conn.execute(text(query))
            rows = result.mappings().all()
            rows = normalize_sql_rows(rows)
    except Exception as exc:
        logger.exception("SQL execution failed for thread_id=%s", thread_id)
        raise HTTPException(status_code=400, detail=f"SQL execution failed: {exc}") from exc

    project.current_sql = query
    project.last_result = {"query_results": rows}
    db.commit()

    return {"query_results": rows}


@router.post("/conversation/{thread_id}")
async def chat(
    msg: Message,
    thread_id: str = Depends(validate_thread_id),
    stream: bool = Query(default=False),
    db: Session = Depends(get_db),
):
    content = msg.content

    cfg = RunnableConfig(
        configurable={
            "thread_id": thread_id,
            "recursion_limit": 1,
        },
    )

    project = get_project_by_thread_id(db, thread_id)
    if not project:
        raise HTTPException(status_code=404, detail="Project not found for this thread")

    save_message(db, project=project, role="user", content=content)
    db.flush()

    sql_query = None
    rows = None
    chat_text = "I hit an internal error while processing this request. Please retry. If it keeps happening, reconnect this project database."
    status_code = 200

    try:
        base_state = build_project_state_from_project(project)

        quick_sql = infer_fallback_sql(content, project.schema)
        if quick_sql:
            engine = create_engine(base_state.database_uri)
            with engine.connect() as conn:
                result = conn.execute(text(quick_sql))
                rows = normalize_sql_rows(result.mappings().all())

            sql_query = quick_sql
            chat_text = "Done ✅ I generated and executed SQL. Check the result panel."
        else:
            response = graph.invoke(
                State(
                    database_uri=base_state.database_uri,
                    database_dialect=base_state.database_dialect,
                    schema_context=base_state.schema_context,
                    messages=[HumanMessage(content=content)],
                ),
                config=cfg,
            )

            response_messages = get_state_value(response, "messages") or []
            if not response_messages:
                raise ValueError("Model returned empty messages.")

            ai_content = response_messages[-1].content
            parsed = extract_json(ai_content)

            if not parsed:
                raise ValueError(f"Invalid JSON from model:\n{ai_content}")

            sql_query = parsed.get("sql_query")
            mismatch = parsed.get("mismatch")

            if sql_query:
                database_uri = get_state_value(response, "database_uri") or base_state.database_uri
                if not database_uri:
                    raise ValueError("Database connection context is missing for this project.")

                engine = create_engine(database_uri)
                with engine.connect() as conn:
                    result = conn.execute(text(sql_query))
                    rows = normalize_sql_rows(result.mappings().all())

                chat_text = "Done ✅ I generated and executed SQL. Check the result panel."
            else:
                chat_text = mismatch or "I could not generate SQL for this request."

    except Exception:
        logger.exception("Chat request failed for thread_id=%s", thread_id)
        sql_query = infer_fallback_sql(content, project.schema)
        rows = None

        if sql_query:
            try:
                state = build_project_state_from_project(project)
                engine = create_engine(state.database_uri)
                with engine.connect() as conn:
                    result = conn.execute(text(sql_query))
                    rows = normalize_sql_rows(result.mappings().all())
                chat_text = "I had a model error, but I executed a safe fallback SQL query. Check the result panel."
            except Exception:
                logger.exception("Fallback SQL execution failed for thread_id=%s", thread_id)
                chat_text = "I hit an internal error while processing this request. Please retry. If it keeps happening, reconnect this project database."
                sql_query = None
        else:
            chat_text = "I hit an internal error while processing this request. Please retry. If it keeps happening, reconnect this project database."
            sql_query = None

    save_message(
        db,
        project=project,
        role="assistant",
        content=chat_text,
        sql_query=sql_query,
        rows=rows,
    )
    if sql_query:
        project.current_sql = sql_query
    if rows is not None:
        project.last_result = {"query_results": rows}
    db.commit()

    return JSONResponse(
        {
            "chat_id": thread_id,
            "data": [
                {
                    "role": "assistant",
                    "content": chat_text,
                    "sql_query": sql_query,
                    "rows": rows,
                }
            ],
        },
        status_code=status_code,
    )