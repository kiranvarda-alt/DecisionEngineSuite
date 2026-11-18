import json
import re
from contextlib import closing
from pathlib import Path

from fastapi import APIRouter, Query, Request
from fastapi.concurrency import run_in_threadpool

from .common import ApiError, connect, error
from .input_parser import MAX_FILE_BYTES, read_input_file
from .output_adapters import deliver_output
from .runtime_engine import process_runtime_rules, render_xml_output


router = APIRouter()


def _safe_file_name(value):
    name = re.sub(r"[^A-Za-z0-9]+", "-", value).strip("-").lower() or "application"
    return name[:80]


def _letter_match(value, requested):
    return requested.casefold() in {value["code"].casefold(), value["name"].casefold()}


def _credentials(request):
    raw = request.headers.get("X-Output-Credentials", "")
    if not raw:
        return {}
    if len(raw) > 32_000:
        raise ApiError("Output adapter credentials are too large.")
    try:
        result = json.loads(raw)
    except json.JSONDecodeError as exc:
        raise ApiError("X-Output-Credentials must contain a valid JSON object.") from exc
    if not isinstance(result, dict):
        raise ApiError("X-Output-Credentials must contain a valid JSON object.")
    return result


@router.post("/api/applications/{application_id}/runtime")
async def run_application(
    application_id: int,
    request: Request,
    letter: str = Query(..., min_length=1, max_length=100),
    deliver: bool = False,
):
    content_type = request.headers.get("content-type", "").split(";", 1)[0].strip().lower()
    raw = await request.body()
    if not raw or len(raw) > MAX_FILE_BYTES:
        raise ApiError("API input must be between 1 byte and 5 MB.")
    with closing(connect()) as connection:
        application = connection.execute(
            "SELECT name FROM applications WHERE id = ?", (application_id,)
        ).fetchone()
        if application is None:
            return error(404, "Application not found.")
        primary = connection.execute("""
            SELECT p.adapter_type, a.format, a.file_name, a.output_root_path_base
            FROM primary_input_sources p
            JOIN input_adapters a ON a.id = p.adapter_id
            WHERE p.application_id = ?
        """, (application_id,)).fetchone()
        if primary is None or primary["adapter_type"] != "rest_api":
            raise ApiError("Configure a REST API primary input adapter before calling this endpoint.", 409)
        letters = [dict(row) for row in connection.execute(
            "SELECT id, code, name FROM application_letters WHERE application_id = ?", (application_id,)
        )]
        matching_letter = next((item for item in letters if _letter_match(item, letter)), None)
        if matching_letter is None:
            raise ApiError("The selected letter name or code is not configured for this application.")
        rows = connection.execute("""
            SELECT r.id, v.variable_name, v.output_root_path, v.priority, v.rule_name,
                   v.letter_code, v.rule_json
            FROM decision_rules r
            JOIN decision_rule_versions v ON v.rule_id = r.id AND v.version = r.approved_version
            WHERE r.application_id = ? AND r.is_active = 1
              AND r.approved_version IS NOT NULL AND v.letter_code = ?
            ORDER BY v.priority, r.id
        """, (application_id, matching_letter["code"])).fetchall()
    input_format = primary["format"]
    expected_types = {
        "json": {"application/json", "text/json"},
        "xml": {"application/xml", "text/xml"},
    }.get(input_format)
    if expected_types is None:
        raise ApiError("The REST API runtime supports JSON and XML primary samples only.", 409)
    if content_type not in expected_types:
        label = "application/xml" if input_format == "xml" else "application/json"
        raise ApiError(f"Send this application request as {label}.", 415)
    try:
        suffix = ".xml" if input_format == "xml" else ".json"
        parsed = read_input_file(Path(f"request{suffix}"), input_format, raw)
    except (ValueError, json.JSONDecodeError) as exc:
        raise ApiError(f"API input could not be parsed: {exc}") from exc
    rules = [{
        "id": row["id"],
        "variableName": row["variable_name"],
        "outputRootPath": row["output_root_path"],
        "priority": row["priority"],
        "ruleName": row["rule_name"],
        "letterCode": row["letter_code"],
        "ruleJson": json.loads(row["rule_json"]),
    } for row in rows]
    result = process_runtime_rules(parsed["records"], rules)
    if input_format == "xml":
        output_content = render_xml_output(
            raw.decode("utf-8-sig"), result["records"], rules, primary["output_root_path_base"]
        ).encode("utf-8")
        output_type = "application/xml"
    else:
        output_content = json.dumps(result["records"], ensure_ascii=False).encode("utf-8")
        output_type = "application/json"
    delivery = None
    if deliver:
        if not rules:
            raise ApiError("No rules were available for output delivery.")
        stamp = __import__("datetime").datetime.now().strftime("%Y%m%dT%H%M%S")
        extension = "xml" if input_format == "xml" else "json"
        delivery = await run_in_threadpool(
            deliver_output,
            application_id,
            f"{_safe_file_name(application['name'])}-{_safe_file_name(matching_letter['name'])}-{stamp}.{extension}",
            output_type,
            output_content,
            _credentials(request),
        )
    return {
        "applicationId": application_id,
        "letter": {"code": matching_letter["code"], "name": matching_letter["name"]},
        "inputFormat": input_format,
        "contentType": output_type,
        **result,
        "output": output_content.decode("utf-8"),
        "outputDelivery": delivery,
    }
