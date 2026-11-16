import base64
import os
import re
from contextlib import closing
from pathlib import Path

from fastapi import APIRouter, Request
from fastapi.concurrency import run_in_threadpool

from .common import ApiError, ROOT, connect, error, read_json, timestamp
from .file_storage import resolve_output_directory, write_file_atomically


router = APIRouter()
MAX_OUTPUT_BYTES = 6_000_000
CONTENT_TYPES = {
    "application/json",
    "text/csv",
    "application/xml",
    "application/vnd.apache.arrow.file",
}


def _application_exists(application_id):
    with closing(connect()) as connection:
        return connection.execute("SELECT 1 FROM applications WHERE id = ?", (application_id,)).fetchone() is not None


def _default_output_path(application_id):
    return f"application-{application_id}"


def _validate_output_path(value):
    if not isinstance(value, str):
        raise ApiError("Provide a relative execution output folder.")
    value = value.strip()
    segments = value.split("/")
    if (not value or len(value) > 512 or value.startswith("/")
            or "\\" in value or re.match(r"^[A-Za-z]:", value)
            or any(segment in ("", ".", "..") or any(ord(char) < 32 for char in segment) for segment in segments)):
        raise ApiError("Use a relative execution output folder without empty or parent-directory segments.")
    return value


def _configured_output_path(application_id):
    with closing(connect()) as connection:
        row = connection.execute(
            "SELECT output_path FROM application_execution_settings WHERE application_id = ?",
            (application_id,),
        ).fetchone()
    return row["output_path"] if row else _default_output_path(application_id)


def _validate_output(body):
    file_name = body.get("fileName")
    if (not isinstance(file_name, str) or not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._-]{0,254}", file_name)
            or file_name in (".", "..")):
        raise ApiError("Output file names may contain only letters, numbers, dots, underscores, and hyphens.")
    content_type = body.get("contentType")
    if not isinstance(content_type, str):
        raise ApiError("Choose a supported output file format.")
    content_type = content_type.split(";", 1)[0].strip().lower()
    if content_type not in CONTENT_TYPES:
        raise ApiError("Choose a supported output file format.")
    encoded_content = body.get("contentBase64")
    if not isinstance(encoded_content, str):
        raise ApiError("Output file content is required.")
    try:
        content = base64.b64decode(encoded_content, validate=True)
    except (ValueError, base64.binascii.Error):
        raise ApiError("Output file content is invalid.") from None
    if not content or len(content) > MAX_OUTPUT_BYTES:
        raise ApiError("Output files must be between 1 byte and 6 MB.")
    return file_name, content_type, content


def _write_execution_output(application_id, file_name, content):
    root = Path(os.environ.get("EXECUTION_OUTPUT_DIRECTORY", ROOT / "data" / "execution-exports")).expanduser()
    output_path = _configured_output_path(application_id)
    root_path, target = resolve_output_directory(
        root,
        output_path,
        symlink_error="Execution output folders cannot contain symbolic links.",
        confinement_error="Execution output must remain under the dedicated execution folder.",
        unavailable_error="The configured execution output folder is unavailable.",
    )
    write_file_atomically(
        target,
        file_name,
        content,
        unavailable_error="The execution output file could not be saved.",
    )
    return str((target / file_name).relative_to(root_path))


@router.get("/api/applications/{application_id}/execution-settings")
def get_execution_settings(application_id: int):
    if not _application_exists(application_id):
        return error(404, "Application not found.")
    with closing(connect()) as connection:
        row = connection.execute(
            "SELECT output_path, updated_at FROM application_execution_settings WHERE application_id = ?",
            (application_id,),
        ).fetchone()
    if row is None:
        return {"outputPath": _default_output_path(application_id), "updatedAt": None, "isDefault": True}
    return {"outputPath": row["output_path"], "updatedAt": row["updated_at"], "isDefault": False}


@router.put("/api/applications/{application_id}/execution-settings")
async def save_execution_settings(application_id: int, request: Request):
    if not _application_exists(application_id):
        return error(404, "Application not found.")
    body, response = await read_json(request)
    if response is not None:
        return response
    if not isinstance(body, dict):
        raise ApiError("Execution settings must be an object.")
    output_path = _validate_output_path(body.get("outputPath"))
    now = timestamp()
    with closing(connect()) as connection, connection:
        connection.execute(
            """INSERT INTO application_execution_settings (application_id, output_path, updated_at)
               VALUES (?, ?, ?)
               ON CONFLICT(application_id) DO UPDATE SET output_path = excluded.output_path,
                 updated_at = excluded.updated_at""",
            (application_id, output_path, now),
        )
    return {"outputPath": output_path, "updatedAt": now, "isDefault": False}


@router.post("/api/applications/{application_id}/execution-output")
async def save_execution_output(application_id: int, request: Request):
    if not _application_exists(application_id):
        return error(404, "Application not found.")
    body, response = await read_json(request)
    if response is not None:
        return response
    if not isinstance(body, dict):
        raise ApiError("Execution output request must be an object.")
    if "credentials" in body:
        raise ApiError("Execution output uses its dedicated server folder and does not accept remote credentials.")
    file_name, content_type, content = _validate_output(body)
    location = await run_in_threadpool(_write_execution_output, application_id, file_name, content)
    return {"fileName": file_name, "contentType": content_type, "location": location}
