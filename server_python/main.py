import logging
import sqlite3
from contextlib import asynccontextmanager, closing

from fastapi import FastAPI, Request
from fastapi.concurrency import run_in_threadpool

from .applications import router as applications_router
from .common import DATABASE_PATH, connect, error, js_length, read_json, timestamp
from .rules import router as rules_router


@asynccontextmanager
async def lifespan(app):
    DATABASE_PATH.parent.mkdir(parents=True, exist_ok=True)
    with closing(connect()) as connection, connection:
        connection.execute("""
            CREATE TABLE IF NOT EXISTS workspaces (
              id INTEGER PRIMARY KEY AUTOINCREMENT,
              name TEXT NOT NULL UNIQUE,
              created_at TEXT NOT NULL,
              updated_at TEXT NOT NULL
            )
        """)
        now = timestamp()
        connection.execute(
            "INSERT OR IGNORE INTO workspaces (name, created_at, updated_at) VALUES (?, ?, ?)",
            ("Northstar Studio", now, now),
        )
        app.state.default_workspace_id = connection.execute(
            "SELECT id FROM workspaces WHERE name = ?", ("Northstar Studio",)
        ).fetchone()["id"]
    yield


app = FastAPI(lifespan=lifespan, docs_url=None, redoc_url=None, openapi_url=None)
app.include_router(applications_router)
app.include_router(rules_router)


@app.exception_handler(Exception)
async def internal_error(request: Request, exc: Exception):
    logging.getLogger(__name__).error(
        "Unhandled API error", exc_info=(type(exc), exc, exc.__traceback__)
    )
    return error(500, "Internal server error.")


def serialize(row):
    return {
        "id": row["id"],
        "name": row["name"],
        "createdAt": row["created_at"],
        "updatedAt": row["updated_at"],
    }


async def read_name(request):
    body, response = await read_json(request)
    if response is not None:
        return None, response
    name = body.get("name") if isinstance(body, dict) else None
    name = name.strip() if isinstance(name, str) else ""
    if not name or js_length(name) > 100:
        return None, error(400, "Workspace name is required and must be 100 characters or fewer.")
    return name, None


@app.get("/api/health")
def health():
    return {"status": "ok"}


@app.get("/api/workspaces")
def list_workspaces():
    with closing(connect()) as connection:
        return [serialize(row) for row in connection.execute("SELECT * FROM workspaces ORDER BY id")]


@app.post("/api/workspaces", status_code=201)
async def create_workspace(request: Request):
    name, response = await read_name(request)
    if response is not None:
        return response
    return await run_in_threadpool(insert_workspace, name)


def insert_workspace(name):
    now = timestamp()
    try:
        with closing(connect()) as connection, connection:
            result = connection.execute(
                "INSERT INTO workspaces (name, created_at, updated_at) VALUES (?, ?, ?)",
                (name, now, now),
            )
            row = connection.execute("SELECT * FROM workspaces WHERE id = ?", (result.lastrowid,)).fetchone()
            return serialize(row)
    except sqlite3.IntegrityError as exc:
        if exc.sqlite_errorcode == sqlite3.SQLITE_CONSTRAINT_UNIQUE:
            return error(409, "A workspace with that name already exists.")
        raise


@app.patch("/api/workspaces/{workspace_id}")
async def rename_workspace(workspace_id: int, request: Request):
    if not await run_in_threadpool(workspace_exists, workspace_id):
        return error(404, "Workspace not found.")
    name, response = await read_name(request)
    if response is not None:
        return response
    return await run_in_threadpool(update_workspace, workspace_id, name)


def workspace_exists(workspace_id):
    with closing(connect()) as connection:
        return connection.execute("SELECT 1 FROM workspaces WHERE id = ?", (workspace_id,)).fetchone() is not None


def update_workspace(workspace_id, name):
    try:
        with closing(connect()) as connection, connection:
            result = connection.execute(
                "UPDATE workspaces SET name = ?, updated_at = ? WHERE id = ?",
                (name, timestamp(), workspace_id),
            )
            if result.rowcount == 0:
                return error(404, "Workspace not found.")
            row = connection.execute("SELECT * FROM workspaces WHERE id = ?", (workspace_id,)).fetchone()
            return serialize(row)
    except sqlite3.IntegrityError as exc:
        if exc.sqlite_errorcode == sqlite3.SQLITE_CONSTRAINT_UNIQUE:
            return error(409, "A workspace with that name already exists.")
        raise
