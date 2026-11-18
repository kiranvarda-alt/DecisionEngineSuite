import logging
import os
import sqlite3
from contextlib import asynccontextmanager, closing

from fastapi import FastAPI, Request
from fastapi.concurrency import run_in_threadpool
from fastapi.responses import JSONResponse

from .applications import router as applications_router
from .common import ApiError, connect, error, js_length, read_json, timestamp
from .database import initialize_database
from .rules import router as rules_router
from .ai_routes import router as ai_router
from .copilot import stop_copilot
from .input_sources import InputSourceManager, router as input_sources_router
from .execution_outputs import router as execution_outputs_router
from .execution_history import router as execution_history_router
from .output_adapters import router as output_adapters_router
from .runtime_api import router as runtime_api_router


@asynccontextmanager
async def lifespan(app):
    app.state.default_workspace_id = initialize_database()
    app.state.input_sources = InputSourceManager(os.environ.get("SECONDARY_SOURCE_DIRECTORY"))
    try:
        yield
    finally:
        await app.state.input_sources.stop()
        await stop_copilot()


app = FastAPI(lifespan=lifespan, docs_url=None, redoc_url=None, openapi_url=None)
app.include_router(applications_router)
app.include_router(rules_router)
app.include_router(ai_router)
app.include_router(input_sources_router)
app.include_router(execution_outputs_router)
app.include_router(execution_history_router)
app.include_router(output_adapters_router)
app.include_router(runtime_api_router)


@app.exception_handler(Exception)
async def internal_error(request: Request, exc: Exception):
    if isinstance(exc, ApiError):
        body = {"error": str(exc)}
        if exc.conflicts is not None:
            body["conflicts"] = exc.conflicts
        if exc.application_conflict:
            body["applicationConflict"] = True
        return JSONResponse(status_code=exc.status, content=body)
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


@app.api_route("/api/{path:path}", methods=["GET", "POST", "PUT", "PATCH", "DELETE"])
def api_route_not_found(path: str):
    return error(404, "Route not found.")
