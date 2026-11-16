import json
import math
import sqlite3
from contextlib import closing
from datetime import datetime, timedelta

from fastapi import APIRouter, Request
from fastapi.concurrency import run_in_threadpool

from .common import connect, error, js_length, read_json, timestamp


router = APIRouter()


def updated_label(value):
    date = datetime.fromisoformat(value.replace("Z", "+00:00")).astimezone()
    today = datetime.now().astimezone().date()
    if date.date() == today:
        return f"Today, {date.strftime('%I:%M %p').lstrip('0')}"
    if date.date() == today - timedelta(days=1):
        return "Yesterday"
    return f"{date.strftime('%b')} {date.day}, {date.year}"


def serialize(row):
    metadata = json.loads(row["metadata"])
    if metadata.get("owner") == "Connected application":
        metadata["icon"] = row["name"][:2].upper()
    return {
        "id": row["id"],
        "workspaceId": row["workspace_id"],
        "name": row["name"],
        "category": row["category"],
        "status": row["status"],
        **metadata,
        "metadata": metadata,
        "createdAt": row["created_at"],
        "updatedAt": row["updated_at"],
        "updated": updated_label(row["updated_at"]),
    }


def valid_status(value):
    return value in ("Active", "Pending")


def workspace_number(value):
    if value is None:
        return None
    try:
        number = float(value)
    except (ValueError, TypeError, OverflowError):
        return None
    if not math.isfinite(number):
        return None
    return number


@router.get("/api/applications")
def list_applications(workspaceId: str | None = None):
    with closing(connect()) as connection:
        if workspaceId:
            number = workspace_number(workspaceId)
            rows = connection.execute(
                "SELECT * FROM applications WHERE workspace_id = ? ORDER BY id", (number,)
            )
        else:
            rows = connection.execute("SELECT * FROM applications ORDER BY id")
        return [serialize(row) for row in rows]


@router.post("/api/applications", status_code=201)
async def create_application(request: Request):
    body, response = await read_json(request)
    if response is not None:
        return response
    return await run_in_threadpool(insert_application, body, request.app.state.default_workspace_id)


def insert_application(body, default_workspace_id):
    body = body if isinstance(body, dict) else {}
    name = body.get("name")
    name = name.strip() if isinstance(name, str) else ""
    category = body.get("category")
    category = category.strip() if isinstance(category, str) else ""
    status = body.get("status")
    status = "Active" if status is None else status
    invalid = "Provide a valid workspace, application name, category, and status."
    if not name or js_length(name) > 100 or not category or js_length(category) > 60 or not valid_status(status):
        return error(400, invalid)
    with closing(connect()) as connection:
        workspace_id = body.get("workspaceId")
        if workspace_id is None:
            workspace_id = default_workspace_id
        else:
            workspace_id = workspace_number(workspace_id)
        if connection.execute("SELECT id FROM workspaces WHERE id = ?", (workspace_id,)).fetchone() is None:
            return error(400, invalid)
        metadata = {
            "owner": body["owner"].strip() if isinstance(body.get("owner"), str) else "Connected application",
            "icon": name[:2].upper(),
            "color": "green",
            "members": 0,
        }
        if isinstance(body.get("metadata"), dict):
            metadata.update(body["metadata"])
        now = timestamp()
        try:
            with connection:
                result = connection.execute(
                    """INSERT INTO applications
                       (name, category, status, metadata, created_at, updated_at, workspace_id)
                       VALUES (?, ?, ?, ?, ?, ?, ?)""",
                    (name, category, status, json.dumps(metadata, ensure_ascii=False), now, now, workspace_id),
                )
                row = connection.execute("SELECT * FROM applications WHERE id = ?", (result.lastrowid,)).fetchone()
                return serialize(row)
        except sqlite3.IntegrityError as exc:
            if exc.sqlite_errorcode == sqlite3.SQLITE_CONSTRAINT_UNIQUE:
                return error(409, "An application with that name already exists.")
            raise


@router.patch("/api/applications/{application_id}")
async def edit_application(application_id: int, request: Request):
    body, response = await read_json(request)
    if response is not None:
        return response
    return await run_in_threadpool(update_application, application_id, body)


def update_application(application_id, body):
    body = body if isinstance(body, dict) else {}
    with closing(connect()) as connection:
        try:
            with connection:
                connection.execute("BEGIN IMMEDIATE")
                current = connection.execute("SELECT * FROM applications WHERE id = ?", (application_id,)).fetchone()
                if current is None:
                    return error(404, "Application not found.")
                name = body.get("name", current["name"])
                name = name.strip() if isinstance(name, str) else ""
                category = body.get("category")
                category = current["category"] if category is None else category
                status = body.get("status")
                status = current["status"] if status is None else status
                if (not name or js_length(name) > 100 or not isinstance(category, str)
                        or not category.strip() or js_length(category) > 60 or not valid_status(status)):
                    return error(400, "Provide a valid application name, category, and status.")
                metadata = json.loads(current["metadata"])
                if isinstance(body.get("metadata"), dict):
                    metadata.update(body["metadata"])
                if name != current["name"]:
                    metadata["icon"] = name[:2].upper()
                connection.execute(
                    "UPDATE applications SET name = ?, category = ?, status = ?, metadata = ?, updated_at = ? WHERE id = ?",
                    (name, category.strip(), status, json.dumps(metadata, ensure_ascii=False), timestamp(), application_id),
                )
                row = connection.execute("SELECT * FROM applications WHERE id = ?", (application_id,)).fetchone()
                return serialize(row)
        except sqlite3.IntegrityError as exc:
            if exc.sqlite_errorcode == sqlite3.SQLITE_CONSTRAINT_UNIQUE:
                return error(409, "An application with that name already exists.")
            raise
