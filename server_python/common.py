import json
import math
import os
import re
import sqlite3
from datetime import datetime, timedelta, timezone
from pathlib import Path

from fastapi.responses import JSONResponse


ROOT = Path(__file__).resolve().parent.parent
DATABASE_PATH = Path(os.environ.get("DATABASE_PATH", ROOT / "data" / "applications.sqlite"))
MAX_BODY_SIZE = 10_000_000


class ApiError(Exception):
    def __init__(self, message, status=400, *, conflicts=None, application_conflict=False):
        super().__init__(message)
        self.status = status
        self.conflicts = conflicts
        self.application_conflict = application_conflict


def timestamp():
    return datetime.now(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def timestamp_after(value):
    previous = datetime.fromisoformat(value.replace("Z", "+00:00"))
    if previous.tzinfo is None:
        previous = previous.replace(tzinfo=timezone.utc)
    current = datetime.now(timezone.utc)
    if current <= previous:
        current = previous + timedelta(milliseconds=1)
    return current.isoformat(timespec="milliseconds").replace("+00:00", "Z")


def connect():
    connection = sqlite3.connect(DATABASE_PATH, timeout=10)
    connection.row_factory = sqlite3.Row
    connection.execute("PRAGMA foreign_keys = ON")
    return connection


def error(status, message):
    return JSONResponse(status_code=status, content={"error": message})


def valid_output_root_path(path):
    if not isinstance(path, str) or len(path) > 500:
        return False
    if path and not re.fullmatch(r"[A-Za-z_][A-Za-z0-9_:-]*(?:\[\*\])?(?:\.[A-Za-z_][A-Za-z0-9_:-]*(?:\[\*\])?)*", path):
        return False
    return all(part.removesuffix("[*]") not in {"__proto__", "prototype", "constructor"} for part in path.split("."))


def valid_rule_priority(priority):
    return isinstance(priority, (int, float)) and not isinstance(priority, bool) and math.isfinite(priority) and 1 <= priority <= 1000


def valid_letter_code(code):
    return isinstance(code, str) and re.fullmatch(r"[A-Z0-9][A-Z0-9_-]{0,31}", code) is not None


def js_length(value):
    return len(value.encode("utf-16-le", errors="surrogatepass")) // 2


def reject_json_constant(value):
    raise ValueError(f"Invalid JSON constant: {value}")


async def read_json(request):
    raw = bytearray()
    async for chunk in request.stream():
        raw.extend(chunk)
        if len(raw) > MAX_BODY_SIZE:
            return None, error(413, "Request body is too large.")
    try:
        body = json.loads(raw or b"{}", parse_constant=reject_json_constant)
    except (ValueError, UnicodeDecodeError):
        return None, error(400, "Request body must be valid JSON.")
    return body, None


def json_object(value):
    return isinstance(value, dict)


def unique_constraint(error):
    return isinstance(error, sqlite3.IntegrityError) and error.sqlite_errorcode == sqlite3.SQLITE_CONSTRAINT_UNIQUE
