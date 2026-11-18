import asyncio
import json
import logging
import os
import re
import sqlite3
import stat
from contextlib import closing
from pathlib import Path

from fastapi import APIRouter, Request

from .common import ApiError, connect, error, js_length, read_json, timestamp, timestamp_after, unique_constraint, valid_output_root_path
from .input_parser import MAX_FILE_BYTES, MAX_RECORDS, describe_fields, read_input_file


router = APIRouter()
logger = logging.getLogger(__name__)


def _field_names(fields):
    return [field if isinstance(field, str) else field["name"] for field in fields]


def serialize_adapter(row):
    records = json.loads(row["records_json"])
    return {
        "id": row["id"],
        "applicationId": row["application_id"],
        "fileName": row["file_name"],
        "format": row["format"],
        "fields": describe_fields(records),
        "records": records,
        "outputRootPaths": json.loads(row["output_root_paths_json"]),
        "outputRootPathBase": row["output_root_path_base"],
        "createdAt": row["created_at"],
    }


def save_input_adapter(connection, application_id, body):
    supported = {"xml", "delimited", "columnar", "json"}
    if (not isinstance(body, dict) or not isinstance(body.get("fileName"), str)
            or not body["fileName"].strip() or js_length(body["fileName"]) > 255
            or body.get("format") not in supported):
        raise ApiError("Provide a file name and a supported input format.")
    records = body.get("records")
    if (not isinstance(records, list) or len(records) > MAX_RECORDS
            or any(not isinstance(record, dict) for record in records)):
        raise ApiError("The uploaded file must contain up to 10,000 parsed records.")
    fields = body.get("fields")
    if not isinstance(fields, list) or not fields:
        raise ApiError("The uploaded file did not produce any fields.")
    if len(fields) > 500:
        raise ApiError(
            f"The uploaded file produced {len(fields)} top-level fields; the limit is 500. "
            "Repeated XML elements are stored as array fields and should not count once per item.",
            413,
        )
    valid_fields = all(
        isinstance(field, str) and 0 < js_length(field) <= 500
        or isinstance(field, dict) and isinstance(field.get("name"), str)
        and 0 < js_length(field["name"]) <= 500 and isinstance(field.get("isArray"), bool)
        for field in fields
    )
    if not valid_fields:
        raise ApiError("Each field must have a name and a valid array indicator.")
    xml = body["format"] == "xml"
    output_paths = body.get("outputRootPaths", []) if xml else []
    root_base = body.get("outputRootPathBase", "") if xml else ""
    if (not isinstance(output_paths, list) or len(output_paths) > 5000
            or any(not isinstance(path, str) or not valid_output_root_path(path) for path in output_paths)
            or not isinstance(root_base, str) or not valid_output_root_path(root_base)):
        raise ApiError("XML root paths must be dot-separated paths of valid element names.")
    cursor = connection.execute(
        """INSERT INTO input_adapters
           (application_id, file_name, format, fields_json, records_json, output_root_paths_json,
            output_root_path_base, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)""",
        (application_id, body["fileName"].strip(), body["format"], json.dumps(fields, ensure_ascii=False),
         json.dumps(records, ensure_ascii=False), json.dumps(output_paths, ensure_ascii=False), root_base, timestamp()),
    )
    return connection.execute(
        "SELECT * FROM input_adapters WHERE id = ?", (cursor.lastrowid,)
    ).fetchone()


def import_input_configuration(connection, application_id, data, manager):
    if not isinstance(data, dict):
        raise ApiError("The application input adapter data is invalid.")
    adapters = data.get("adapters")
    sources = data.get("secondarySources")
    if (not isinstance(adapters, list) or len(adapters) > 100
            or not isinstance(sources, list) or len(sources) > 100):
        raise ApiError("The application input adapter data is invalid.")
    adapter_ids = {}
    for adapter in adapters:
        if (not isinstance(adapter, dict) or not isinstance(adapter.get("key"), int)
                or isinstance(adapter["key"], bool) or adapter["key"] < 0
                or adapter["key"] in adapter_ids):
            raise ApiError("The application input adapter data is invalid.")
        row = save_input_adapter(connection, application_id, adapter)
        adapter_ids[adapter["key"]] = row["id"]

    primary_key = data.get("primaryAdapterKey")
    if primary_key is not None and (
        not isinstance(primary_key, int) or isinstance(primary_key, bool) or primary_key not in adapter_ids
    ):
        raise ApiError("The application primary input adapter reference is invalid.")
    primary_type = data.get("primaryType")
    if primary_type not in (None, "rest_api"):
        raise ApiError("The application primary adapter type is invalid.")
    if primary_key is not None:
        manager.set_primary(
            connection, application_id, adapter_ids[primary_key],
            {"type": primary_type, "hotDirectory": ""} if primary_type else None,
        )
    elif sources:
        raise ApiError("Secondary sources require a primary input adapter.")

    scheduled = []
    now = timestamp()
    for source in sources:
        if not isinstance(source, dict):
            raise ApiError("The application secondary source data is invalid.")
        file_name = source.get("fileName")
        if (not isinstance(file_name, str) or not file_name or file_name != file_name.strip()
                or len(file_name) > 255 or file_name in (".", "..") or "/" in file_name
                or "\\" in file_name or "\0" in file_name):
            raise ApiError("The application secondary source file name is invalid.")
        if source.get("format") not in ("xml", "delimited", "json", "columnar"):
            raise ApiError("The application secondary source format is invalid.")
        records = source.get("records")
        if (not isinstance(records, list) or not records or len(records) > MAX_RECORDS
                or any(not isinstance(record, dict) for record in records)):
            raise ApiError("The application secondary source records are invalid.")
        fields = describe_fields(records)
        if (not fields or len(fields) > 500
                or any(js_length(field["name"]) > 500 for field in fields)):
            raise ApiError("The application secondary source fields are invalid.")
        settings = {
            "name": source.get("name"),
            "fileName": file_name,
            "primaryKey": source.get("primaryKey"),
            "secondaryKey": source.get("secondaryKey"),
            "intervalSeconds": source.get("intervalSeconds"),
        }
        manager._validate_settings(connection, application_id, settings)
        if settings["secondaryKey"] not in _field_names(fields):
            raise ApiError("The application secondary source matching field is invalid.")
        try:
            cursor = connection.execute(
                """INSERT INTO secondary_file_sources
                   (application_id, name, file_name, format, primary_key, secondary_key, interval_seconds,
                    fields_json, records_json, last_success_at, last_checked_at, created_at, updated_at)
                   VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""",
                (application_id, settings["name"], file_name, source["format"], settings["primaryKey"],
                 settings["secondaryKey"], settings["intervalSeconds"], json.dumps(fields),
                 json.dumps(records, ensure_ascii=False), now, now, now, now),
            )
        except sqlite3.IntegrityError as exc:
            if unique_constraint(exc):
                raise ApiError("The application contains duplicate secondary source names.") from exc
            raise
        scheduled.append(cursor.lastrowid)
    return scheduled


def _serialize_source(row):
    records = json.loads(row["records_json"])
    return {
        "id": row["id"],
        "name": row["name"],
        "fileName": row["file_name"],
        "format": row["format"],
        "primaryKey": row["primary_key"],
        "secondaryKey": row["secondary_key"],
        "intervalSeconds": row["interval_seconds"],
        "fields": json.loads(row["fields_json"]),
        "rowCount": len(records),
        "lastSuccessAt": row["last_success_at"],
        "lastCheckedAt": row["last_checked_at"],
        "lastError": row["last_error"],
    }


class InputSourceManager:
    def __init__(self, directory):
        self.directory = directory
        self.tasks = {}
        self.stopped = False
        with closing(connect()) as connection, connection:
            connection.executescript("""
                CREATE TABLE IF NOT EXISTS primary_input_sources (
                  application_id INTEGER PRIMARY KEY REFERENCES applications(id) ON DELETE CASCADE,
                  adapter_id INTEGER NOT NULL REFERENCES input_adapters(id) ON DELETE CASCADE
                );
                CREATE TABLE IF NOT EXISTS secondary_file_sources (
                  id INTEGER PRIMARY KEY AUTOINCREMENT,
                  application_id INTEGER NOT NULL REFERENCES applications(id) ON DELETE CASCADE,
                  name TEXT NOT NULL COLLATE NOCASE,
                  file_name TEXT NOT NULL,
                  format TEXT NOT NULL,
                  primary_key TEXT NOT NULL,
                  secondary_key TEXT NOT NULL,
                  interval_seconds INTEGER NOT NULL CHECK (interval_seconds BETWEEN 5 AND 86400),
                  fields_json TEXT NOT NULL CHECK (json_valid(fields_json)),
                  records_json TEXT NOT NULL CHECK (json_valid(records_json)),
                  last_success_at TEXT NOT NULL,
                  last_checked_at TEXT NOT NULL,
                  last_error TEXT,
                  created_at TEXT NOT NULL,
                  updated_at TEXT NOT NULL,
                  UNIQUE (application_id, name)
                );
            """)
            columns = {row["name"] for row in connection.execute("PRAGMA table_info(primary_input_sources)")}
            if "adapter_type" not in columns:
                connection.execute(
                    "ALTER TABLE primary_input_sources ADD COLUMN adapter_type TEXT CHECK (adapter_type IN ('hot_directory', 'rest_api'))"
                )
            if "hot_directory" not in columns:
                connection.execute(
                    "ALTER TABLE primary_input_sources ADD COLUMN hot_directory TEXT NOT NULL DEFAULT ''"
                )
            rows = connection.execute("SELECT id FROM secondary_file_sources").fetchall()
        for row in rows:
            self.schedule(row["id"], 0)

    def _source(self, connection, source_id, application_id=None):
        if application_id is None:
            return connection.execute("SELECT * FROM secondary_file_sources WHERE id = ?", (source_id,)).fetchone()
        return connection.execute(
            "SELECT * FROM secondary_file_sources WHERE id = ? AND application_id = ?",
            (source_id, application_id),
        ).fetchone()

    def _primary(self, connection, application_id):
        return connection.execute(
            "SELECT * FROM primary_input_sources WHERE application_id = ?", (application_id,)
        ).fetchone()

    def _adapters(self, connection, application_id):
        return connection.execute(
            "SELECT * FROM input_adapters WHERE application_id = ? ORDER BY id DESC", (application_id,)
        ).fetchall()

    def _secondary(self, connection, application_id):
        return connection.execute(
            "SELECT * FROM secondary_file_sources WHERE application_id = ? ORDER BY id", (application_id,)
        ).fetchall()

    def get(self, application_id):
        with closing(connect()) as connection, connection:
            primary = self._primary(connection, application_id)
            return {
                "primaryAdapterId": primary["adapter_id"] if primary else None,
                "primaryType": primary["adapter_type"] if primary else None,
                "hotDirectory": primary["hot_directory"] if primary else "",
                "secondarySources": [_serialize_source(row) for row in self._secondary(connection, application_id)],
                "directoryConfigured": bool(self.directory and os.path.isabs(self.directory)),
            }

    def _validate_settings(self, connection, application_id, body):
        if (not isinstance(body, dict) or not isinstance(body.get("name"), str)
                or not re.fullmatch(r"[A-Za-z][A-Za-z0-9_]{0,63}", body["name"])
                or body["name"].lower() in ("constructor", "prototype")
                or not isinstance(body.get("primaryKey"), str) or not body["primaryKey"]
                or not isinstance(body.get("secondaryKey"), str) or not body["secondaryKey"]
                or not isinstance(body.get("intervalSeconds"), int) or isinstance(body["intervalSeconds"], bool)
                or not 5 <= body["intervalSeconds"] <= 86400):
            raise ApiError("Provide a source name, matching fields, and a refresh interval from 5 to 86400 seconds.")
        selected = self._primary(connection, application_id)
        if selected is None:
            raise ApiError("Choose a primary input sample before adding a secondary source.", 409)
        sample = connection.execute(
            "SELECT fields_json FROM input_adapters WHERE id = ? AND application_id = ?",
            (selected["adapter_id"], application_id),
        ).fetchone()
        if sample is None or body["primaryKey"] not in _field_names(json.loads(sample["fields_json"])):
            raise ApiError("Choose a primary matching field from the primary sample.")

    def _load_file(self, file_name, selected_format):
        if not self.directory or not os.path.isabs(self.directory):
            raise ApiError("SECONDARY_SOURCE_DIRECTORY must be set to an absolute server directory.", 503)
        if (not isinstance(file_name, str) or not file_name.strip() or file_name != file_name.strip()
                or js_length(file_name) > 255 or file_name in (".", "..") or "/" in file_name
                or "\\" in file_name or "\0" in file_name):
            raise ApiError("Enter a file name directly inside the configured source directory.")
        if selected_format not in ("", "xml", "delimited", "json", "columnar"):
            raise ApiError("Choose a supported file format.")
        try:
            root = Path(self.directory).resolve(strict=True)
            if not root.is_dir():
                raise NotADirectoryError
        except (FileNotFoundError, NotADirectoryError, PermissionError):
            raise ApiError("The configured secondary source directory is not available.", 503)
        file_path = root / file_name
        flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0)
        try:
            descriptor = os.open(file_path, flags)
        except OSError as exc:
            if exc.errno in (2, 13, 20, 40):
                raise ApiError("The secondary file is unavailable, inaccessible, or a symbolic link.") from exc
            raise
        try:
            file_stat = os.fstat(descriptor)
            if not stat.S_ISREG(file_stat.st_mode):
                raise ApiError("The secondary source must be a regular file.")
            if file_stat.st_size > MAX_FILE_BYTES:
                raise ApiError("Secondary files must be 5 MB or smaller.")
            chunks = bytearray()
            while len(chunks) <= MAX_FILE_BYTES:
                chunk = os.read(descriptor, min(65536, MAX_FILE_BYTES + 1 - len(chunks)))
                if not chunk:
                    break
                chunks.extend(chunk)
            if len(chunks) > MAX_FILE_BYTES:
                raise ApiError("Secondary files must be 5 MB or smaller.")
            try:
                parsed = read_input_file(file_path, selected_format, bytes(chunks))
            except Exception as exc:
                raise ApiError(f"Secondary file could not be parsed: {exc}") from exc
            if (len(parsed["fields"]) > 500
                    or any(js_length(field["name"]) > 500 for field in parsed["fields"])):
                raise ApiError("Secondary files may contain at most 500 fields, each at most 500 characters.")
            return parsed
        finally:
            os.close(descriptor)

    def set_primary(self, connection, application_id, adapter_id, settings=None):
        if adapter_id is None:
            if self._secondary(connection, application_id):
                raise ApiError("Remove secondary sources before clearing the primary sample.", 409)
            connection.execute("DELETE FROM primary_input_sources WHERE application_id = ?", (application_id,))
            return
        if not isinstance(adapter_id, int) or isinstance(adapter_id, bool):
            raise ApiError("Choose a valid primary sample.")
        sample = connection.execute(
            "SELECT * FROM input_adapters WHERE id = ? AND application_id = ?",
            (adapter_id, application_id),
        ).fetchone()
        if sample is None:
            raise ApiError("Primary sample not found.", 404)
        if settings is not None and settings.get("type") == "rest_api" and sample["format"] not in ("json", "xml"):
            raise ApiError("REST API input supports JSON and XML primary samples only.", 400)
        if settings is not None and (
            not isinstance(settings, dict) or settings.get("type") not in ("hot_directory", "rest_api")
            or settings["type"] == "hot_directory" and (
                not isinstance(settings.get("hotDirectory"), str)
                or settings["hotDirectory"] != settings["hotDirectory"].strip()
                or not os.path.isabs(settings["hotDirectory"]) or js_length(settings["hotDirectory"]) > 2048
                or "\0" in settings["hotDirectory"]
            )
        ):
            raise ApiError("Choose a primary adapter type and provide an absolute server directory for a hot directory.")
        fields = _field_names(json.loads(sample["fields_json"]))
        for source in self._secondary(connection, application_id):
            if source["primary_key"] not in fields:
                raise ApiError("The sample is missing a matching field used by a secondary source.", 409)
        previous = self._primary(connection, application_id)
        adapter_type = settings["type"] if settings is not None else previous["adapter_type"] if previous else None
        hot_directory = (
            settings.get("hotDirectory", "") if settings and settings["type"] == "hot_directory"
            else "" if settings else previous["hot_directory"] if previous else ""
        )
        connection.execute(
            """INSERT INTO primary_input_sources (application_id, adapter_id, adapter_type, hot_directory)
               VALUES (?, ?, ?, ?) ON CONFLICT(application_id) DO UPDATE SET
               adapter_id = excluded.adapter_id, adapter_type = excluded.adapter_type,
               hot_directory = excluded.hot_directory""",
            (application_id, adapter_id, adapter_type, hot_directory),
        )

    async def add(self, application_id, body):
        with closing(connect()) as connection, connection:
            self._validate_settings(connection, application_id, body)
        parsed = await asyncio.to_thread(self._load_file, body["fileName"], body.get("format", ""))
        if body["secondaryKey"] not in _field_names(parsed["fields"]):
            raise ApiError("Choose a secondary matching field from the file.")
        with closing(connect()) as connection, connection:
            connection.execute("BEGIN IMMEDIATE")
            self._validate_settings(connection, application_id, body)
            now = timestamp()
            try:
                cursor = connection.execute(
                    """INSERT INTO secondary_file_sources
                       (application_id, name, file_name, format, primary_key, secondary_key, interval_seconds,
                        fields_json, records_json, last_success_at, last_checked_at, created_at, updated_at)
                       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""",
                    (application_id, body["name"], body["fileName"], parsed["format"], body["primaryKey"],
                     body["secondaryKey"], body["intervalSeconds"], json.dumps(parsed["fields"]),
                     json.dumps(parsed["records"], ensure_ascii=False), now, now, now, now),
                )
            except sqlite3.IntegrityError as exc:
                if unique_constraint(exc):
                    raise ApiError("A secondary source with that name already exists.", 409) from exc
                raise
            row = self._source(connection, cursor.lastrowid)
        self.schedule(row["id"])
        return _serialize_source(row)

    async def update(self, application_id, source_id, body):
        with closing(connect()) as connection, connection:
            current = self._source(connection, source_id, application_id)
            if current is None:
                raise ApiError("Secondary source not found.", 404)
            self._validate_settings(connection, application_id, body)
        parsed = await asyncio.to_thread(self._load_file, body["fileName"], body.get("format", ""))
        if body["secondaryKey"] not in _field_names(parsed["fields"]):
            raise ApiError("Choose a secondary matching field from the file.")
        with closing(connect()) as connection, connection:
            connection.execute("BEGIN IMMEDIATE")
            self._validate_settings(connection, application_id, body)
            latest = self._source(connection, source_id, application_id)
            if latest is None or latest["updated_at"] != current["updated_at"]:
                raise ApiError("The secondary source changed. Reload it before saving.", 409)
            now = timestamp_after(current["updated_at"])
            try:
                connection.execute(
                    """UPDATE secondary_file_sources SET name = ?, file_name = ?, format = ?, primary_key = ?,
                       secondary_key = ?, interval_seconds = ?, fields_json = ?, records_json = ?,
                       last_success_at = ?, last_checked_at = ?, last_error = NULL, updated_at = ?
                       WHERE id = ? AND application_id = ?""",
                    (body["name"], body["fileName"], parsed["format"], body["primaryKey"], body["secondaryKey"],
                     body["intervalSeconds"], json.dumps(parsed["fields"]),
                     json.dumps(parsed["records"], ensure_ascii=False), now, now, now, source_id, application_id),
                )
            except sqlite3.IntegrityError as exc:
                if unique_constraint(exc):
                    raise ApiError("A secondary source with that name already exists.", 409) from exc
                raise
            row = self._source(connection, source_id)
        self.schedule(source_id)
        return _serialize_source(row)

    def remove(self, application_id, source_id):
        with closing(connect()) as connection, connection:
            connection.execute("BEGIN IMMEDIATE")
            if self._source(connection, source_id, application_id) is None:
                raise ApiError("Secondary source not found.", 404)
            connection.execute(
                "DELETE FROM secondary_file_sources WHERE id = ? AND application_id = ?",
                (source_id, application_id),
            )
        task = self.tasks.pop(source_id, None)
        if task:
            task.cancel()

    def cancel_sources(self, source_ids):
        for source_id in source_ids:
            task = self.tasks.pop(source_id, None)
            if task:
                task.cancel()

    def assert_can_remove_adapter(self, connection, application_id, adapter_id):
        selected = self._primary(connection, application_id)
        if selected and selected["adapter_id"] == adapter_id and self._secondary(connection, application_id):
            raise ApiError("Remove secondary sources before deleting their primary sample.", 409)

    def schedule(self, source_id, delay=None):
        if self.stopped:
            return
        previous = self.tasks.pop(source_id, None)
        if previous:
            previous.cancel()

        async def run():
            wait = 0 if delay is None else delay
            while not self.stopped:
                await asyncio.sleep(wait)
                await self.refresh(source_id)
                with closing(connect()) as connection, connection:
                    row = self._source(connection, source_id)
                if row is None:
                    return
                wait = row["interval_seconds"]

        self.tasks[source_id] = asyncio.create_task(run())

    async def refresh(self, source_id):
        with closing(connect()) as connection, connection:
            source = self._source(connection, source_id)
        if source is None or self.stopped:
            return
        try:
            parsed = await asyncio.to_thread(self._load_file, source["file_name"], source["format"])
            if source["secondary_key"] not in _field_names(parsed["fields"]):
                raise ApiError(f'Secondary matching field "{source["secondary_key"]}" is missing.')
            now = timestamp()
            with closing(connect()) as connection, connection:
                connection.execute(
                    """UPDATE secondary_file_sources SET fields_json = ?, records_json = ?,
                       last_success_at = ?, last_checked_at = ?, last_error = NULL
                       WHERE id = ? AND updated_at = ?""",
                    (json.dumps(parsed["fields"]), json.dumps(parsed["records"], ensure_ascii=False),
                     now, now, source_id, source["updated_at"]),
                )
        except Exception as exc:
            message = str(exc) if isinstance(exc, ApiError) else "Unexpected error refreshing the secondary source."
            with closing(connect()) as connection, connection:
                connection.execute(
                    """UPDATE secondary_file_sources SET last_checked_at = ?, last_error = ?
                       WHERE id = ? AND updated_at = ?""",
                    (timestamp(), message, source_id, source["updated_at"]),
                )
            logger.exception("Secondary source %s refresh failed", source_id)

    async def stop(self):
        self.stopped = True
        tasks = list(self.tasks.values())
        self.tasks.clear()
        for task in tasks:
            task.cancel()
        if tasks:
            await asyncio.gather(*tasks, return_exceptions=True)


def _application_exists(application_id):
    with closing(connect()) as connection:
        return connection.execute("SELECT 1 FROM applications WHERE id = ?", (application_id,)).fetchone() is not None


@router.get("/api/applications/{application_id}/input-sources")
def get_input_sources(application_id: int, request: Request):
    if not _application_exists(application_id):
        return error(404, "Application not found.")
    return request.app.state.input_sources.get(application_id)


@router.post("/api/applications/{application_id}/input-sources", status_code=201)
async def add_input_source(application_id: int, request: Request):
    if not _application_exists(application_id):
        return error(404, "Application not found.")
    body, response = await read_json(request)
    if response is not None:
        return response
    return await request.app.state.input_sources.add(application_id, body)


@router.put("/api/applications/{application_id}/input-sources/{source_id}")
async def update_input_source(application_id: int, source_id: int, request: Request):
    if not _application_exists(application_id):
        return error(404, "Application not found.")
    body, response = await read_json(request)
    if response is not None:
        return response
    return await request.app.state.input_sources.update(application_id, source_id, body)


@router.delete("/api/applications/{application_id}/input-sources/{source_id}")
def delete_input_source(application_id: int, source_id: int, request: Request):
    if not _application_exists(application_id):
        return error(404, "Application not found.")
    request.app.state.input_sources.remove(application_id, source_id)
    return {"deleted": 1}


@router.get("/api/applications/{application_id}/input-adapters")
def list_input_adapters(application_id: int):
    if not _application_exists(application_id):
        return error(404, "Application not found.")
    with closing(connect()) as connection:
        return [serialize_adapter(row) for row in connection.execute(
            "SELECT * FROM input_adapters WHERE application_id = ? ORDER BY id DESC", (application_id,)
        )]


@router.post("/api/applications/{application_id}/input-adapters", status_code=201)
async def create_input_adapter(application_id: int, request: Request):
    if not _application_exists(application_id):
        return error(404, "Application not found.")
    body, response = await read_json(request)
    if response is not None:
        return response
    with closing(connect()) as connection, connection:
        row = save_input_adapter(connection, application_id, body)
        return serialize_adapter(row)


@router.delete("/api/applications/{application_id}/input-adapters")
def delete_input_adapters(application_id: int, request: Request):
    if not _application_exists(application_id):
        return error(404, "Application not found.")
    with closing(connect()) as connection, connection:
        connection.execute("BEGIN IMMEDIATE")
        manager = request.app.state.input_sources
        selected = manager._primary(connection, application_id)
        if selected:
            manager.assert_can_remove_adapter(connection, application_id, selected["adapter_id"])
        result = connection.execute("DELETE FROM input_adapters WHERE application_id = ?", (application_id,))
        return {"deleted": result.rowcount}


@router.delete("/api/applications/{application_id}/input-adapters/{adapter_id}")
def delete_input_adapter(application_id: int, adapter_id: int, request: Request):
    if not _application_exists(application_id):
        return error(404, "Application not found.")
    with closing(connect()) as connection, connection:
        connection.execute("BEGIN IMMEDIATE")
        row = connection.execute(
            "SELECT id FROM input_adapters WHERE id = ? AND application_id = ?", (adapter_id, application_id)
        ).fetchone()
        if row is None:
            return error(404, "Input adapter not found.")
        request.app.state.input_sources.assert_can_remove_adapter(connection, application_id, adapter_id)
        connection.execute(
            "DELETE FROM input_adapters WHERE id = ? AND application_id = ?", (adapter_id, application_id)
        )
        return {"deleted": 1}


@router.put("/api/applications/{application_id}/primary-input")
async def set_primary_input(application_id: int, request: Request):
    if not _application_exists(application_id):
        return error(404, "Application not found.")
    body, response = await read_json(request)
    if response is not None:
        return response
    if not isinstance(body, dict) or not ("adapterId" in body or "sample" in body):
        return error(400, "Choose a primary input sample.")
    if "sample" in body and "type" not in body:
        return error(400, "Choose a primary adapter type.")
    settings = {"type": body.get("type"), "hotDirectory": body.get("hotDirectory")} if "type" in body else None
    manager = request.app.state.input_sources
    with closing(connect()) as connection:
        connection.execute("BEGIN IMMEDIATE")
        try:
            uploaded = save_input_adapter(connection, application_id, body["sample"]) if "sample" in body else None
            adapter_id = uploaded["id"] if uploaded is not None else body.get("adapterId")
            manager.set_primary(connection, application_id, adapter_id, settings)
            connection.commit()
        except Exception:
            connection.rollback()
            raise
    result = manager.get(application_id)
    if uploaded is not None:
        result["sample"] = serialize_adapter(uploaded)
    return result
