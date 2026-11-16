import json
import math
import sqlite3
from contextlib import closing
from datetime import datetime, timedelta

from fastapi import APIRouter, Request
from fastapi.concurrency import run_in_threadpool

from .common import ApiError, connect, error, js_length, read_json, timestamp, unique_constraint, valid_letter_code
from .input_sources import import_input_configuration
from .rule_packages import import_package, serialize_letter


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
    with closing(connect()) as connection, connection:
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
    with closing(connect()) as connection, connection:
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


@router.delete("/api/applications/{application_id}")
async def delete_application(application_id: int, request: Request):
    source_ids = await run_in_threadpool(remove_application, application_id)
    if source_ids is None:
        return error(404, "Application not found.")
    request.app.state.input_sources.cancel_sources(source_ids)
    return {"deleted": 1}


def remove_application(application_id):
    with closing(connect()) as connection, connection:
        connection.execute("BEGIN IMMEDIATE")
        if connection.execute("SELECT id FROM applications WHERE id = ?", (application_id,)).fetchone() is None:
            return None
        source_ids = [row["id"] for row in connection.execute(
            "SELECT id FROM secondary_file_sources WHERE application_id = ?", (application_id,)
        )]
        connection.execute("DELETE FROM applications WHERE id = ?", (application_id,))
        return source_ids


@router.get("/api/applications/{application_id}/letters")
def list_application_letters(application_id: int):
    with closing(connect()) as connection:
        if connection.execute("SELECT id FROM applications WHERE id = ?", (application_id,)).fetchone() is None:
            return error(404, "Application not found.")
        rows = connection.execute(
            "SELECT * FROM application_letters WHERE application_id = ? ORDER BY code", (application_id,)
        )
        return [serialize_letter(row) for row in rows]


@router.post("/api/applications/{application_id}/letters", status_code=201)
async def create_application_letter(application_id: int, request: Request):
    body, response = await read_json(request)
    if response is not None:
        return response
    with closing(connect()) as connection, connection:
        if connection.execute("SELECT id FROM applications WHERE id = ?", (application_id,)).fetchone() is None:
            return error(404, "Application not found.")
        body = body if isinstance(body, dict) else {}
        name = body.get("name")
        name = name.strip() if isinstance(name, str) else ""
        code = body.get("code")
        code = code.strip().upper() if isinstance(code, str) else ""
        if not name or js_length(name) > 100 or not valid_letter_code(code):
            return error(400, "Enter a letter name (up to 100 characters) and a code containing 1-32 letters, numbers, underscores, or hyphens.")
        now = timestamp()
        try:
            cursor = connection.execute(
                """INSERT INTO application_letters (application_id, name, code, created_at, updated_at)
                   VALUES (?, ?, ?, ?, ?)""",
                (application_id, name, code, now, now),
            )
        except sqlite3.IntegrityError as exc:
            if unique_constraint(exc):
                return error(409, "That letter code is already configured for this application.")
            raise
        row = connection.execute(
            "SELECT * FROM application_letters WHERE id = ? AND application_id = ?",
            (cursor.lastrowid, application_id),
        ).fetchone()
        return serialize_letter(row)


@router.delete("/api/applications/{application_id}/letters/{letter_id}")
def delete_application_letter(application_id: int, letter_id: int):
    with closing(connect()) as connection, connection:
        connection.execute("BEGIN IMMEDIATE")
        letter = connection.execute(
            "SELECT * FROM application_letters WHERE id = ? AND application_id = ?",
            (letter_id, application_id),
        ).fetchone()
        if letter is None:
            return error(404, "Letter code not found.")
        used = connection.execute("""
            SELECT COUNT(*) FROM decision_rules r
            LEFT JOIN decision_rule_versions v ON v.rule_id = r.id AND v.version = r.approved_version
            WHERE r.application_id = ? AND (r.letter_code = ? OR v.letter_code = ?)
        """, (application_id, letter["code"], letter["code"])).fetchone()[0]
        if used:
            return error(409, "This letter code is used by rules. Remove the tag from those rules before deleting it.")
        result = connection.execute(
            "DELETE FROM application_letters WHERE id = ? AND application_id = ?", (letter_id, application_id)
        )
        return {"deleted": result.rowcount}


@router.post("/api/import-application", status_code=201)
async def import_application(request: Request):
    body, response = await read_json(request)
    if response is not None:
        return response
    body = body if isinstance(body, dict) else {}
    details = body.get("application")
    details = details if isinstance(details, dict) else {}
    name = details.get("name")
    name = name.strip() if isinstance(name, str) else ""
    category = details.get("category")
    category = category.strip() if isinstance(category, str) else ""
    status = details.get("status")
    workspace_id = body.get("workspaceId")
    if isinstance(workspace_id, float):
        valid_workspace_number = math.isfinite(workspace_id) and workspace_id.is_integer()
    else:
        valid_workspace_number = isinstance(workspace_id, int) and not isinstance(workspace_id, bool)
    if valid_workspace_number:
        valid_workspace_number = abs(workspace_id) <= 9_007_199_254_740_991
        workspace_id = int(workspace_id)
    metadata = details.get("metadata")
    letters = details.get("letters", [])
    if not isinstance(letters, list) or len(letters) > 500:
        return error(400, "The application letter configuration is invalid.")
    normalized_letters = []
    seen_letters = set()
    for letter in letters:
        if not isinstance(letter, dict):
            return error(400, "The application letter configuration is invalid.")
        letter_name = letter.get("name")
        code = letter.get("code")
        if (not isinstance(letter_name, str) or not letter_name.strip() or js_length(letter_name) > 100
                or not valid_letter_code(code) or code in seen_letters):
            return error(400, "The application letter configuration is invalid.")
        seen_letters.add(code)
        normalized_letters.append((letter_name.strip(), code))
    with closing(connect()) as connection:
        if (not valid_workspace_number
                or connection.execute("SELECT id FROM workspaces WHERE id = ?", (workspace_id,)).fetchone() is None
                or not name or js_length(name) > 100 or not category or js_length(category) > 60
                or not valid_status(status)
                or ("metadata" in details and not isinstance(metadata, dict))):
            return error(400, "Provide a valid workspace, application name, category, status, and metadata.")
        package = body.get("package")
        if isinstance(package, dict) and package.get("formatVersion") == 1 and isinstance(package.get("rules"), list):
            package = {
                **package,
                "formatVersion": 2,
                "rules": [{
                    "ruleUid": rule.get("ruleUid") if isinstance(rule, dict) else None,
                    "version": rule.get("version") if isinstance(rule, dict) else None,
                    "approvedVersion": rule.get("version") if isinstance(rule, dict) else None,
                    "active": False,
                    "createdAt": rule.get("createdAt") if isinstance(rule, dict) else None,
                    "versions": [rule],
                } for rule in package["rules"]],
            }
        if not isinstance(package, dict):
            return error(400, "Choose a valid rule package.")
        merged_metadata = {
            "owner": "Connected application",
            "icon": name[:2].upper(),
            "color": "green",
            "members": 0,
            **(metadata or {}),
        }
        if name != package.get("sourceApplication"):
            merged_metadata["icon"] = name[:2].upper()
        now = timestamp()
        connection.execute("BEGIN IMMEDIATE")
        try:
            if connection.execute("SELECT id FROM applications WHERE name = ?", (name,)).fetchone():
                raise ApiError("An application with that name already exists.", 409, application_conflict=True)
            cursor = connection.execute(
                """INSERT INTO applications
                   (name, category, status, metadata, created_at, updated_at, workspace_id)
                   VALUES (?, ?, ?, ?, ?, ?, ?)""",
                (name, category, status, json.dumps(merged_metadata, ensure_ascii=False), now, now, workspace_id),
            )
            application_id = cursor.lastrowid
            for letter_name, code in normalized_letters:
                connection.execute(
                    """INSERT INTO application_letters (application_id, name, code, created_at, updated_at)
                       VALUES (?, ?, ?, ?, ?)""",
                    (application_id, letter_name, code, now, now),
                )
            input_manager = request.app.state.input_sources
            scheduled_sources = (
                import_input_configuration(connection, application_id, details["input"], input_manager)
                if "input" in details else []
            )
            imported = import_package(application_id, {**package, "renames": body.get("renames") or {}},
                                       connection=connection, within_transaction=True, allow_empty=True)
            application = serialize(connection.execute(
                "SELECT * FROM applications WHERE id = ?", (application_id,)
            ).fetchone())
            connection.commit()
        except Exception:
            connection.rollback()
            raise
    for source_id in scheduled_sources:
        input_manager.schedule(source_id)
    return {"application": application, **imported}
