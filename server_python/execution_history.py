import json
import re
from contextlib import closing
from datetime import date

from fastapi import APIRouter, Request

from .common import ApiError, connect, error, read_json, timestamp


router = APIRouter()
MAX_RESULT_ROWS = 50_000
TEXT_LIMITS = {
    "ruleName": 500,
    "letterCode": 100,
    "error": 5_000,
    "scenarioKey": 256,
    "scenarioName": 500,
    "objective": 1_000,
    "letterName": 500,
}


def _application_exists(application_id):
    with closing(connect()) as connection:
        return connection.execute(
            "SELECT 1 FROM applications WHERE id = ?", (application_id,)
        ).fetchone() is not None


def _validate_date(value, label):
    if not isinstance(value, str) or not re.fullmatch(r"\d{4}-\d{2}-\d{2}", value):
        raise ApiError(f"{label} must be a date in YYYY-MM-DD format.")
    try:
        date.fromisoformat(value)
    except ValueError as exc:
        raise ApiError(f"{label} must be a valid calendar date.") from exc
    return value


def _validate_text(value, field, *, required=False):
    limit = TEXT_LIMITS.get(field, 2_000)
    if not isinstance(value, str) or len(value) > limit or (required and not value.strip()):
        raise ApiError(f"Execution result field {field} must be text of {limit} characters or fewer.")
    return value


def _validate_results(value):
    if not isinstance(value, list) or not value or len(value) > MAX_RESULT_ROWS:
        raise ApiError(f"Validation history must contain between 1 and {MAX_RESULT_ROWS} result rows.")
    results = []
    for row in value:
        if not isinstance(row, dict):
            raise ApiError("Each execution result must be an object.")
        rule_id = row.get("ruleId")
        matched = row.get("matched", 0)
        total = row.get("total", 0)
        valid = row.get("valid")
        if (isinstance(rule_id, bool) or not isinstance(rule_id, int) or rule_id < 1
                or isinstance(matched, bool) or not isinstance(matched, int) or matched < 0
                or isinstance(total, bool) or not isinstance(total, int) or total < 0
                or not isinstance(valid, bool)):
            raise ApiError("Execution results must include valid rule IDs, match counts, and status values.")
        result = {"ruleId": rule_id, "matched": matched, "total": total, "valid": valid}
        for field in TEXT_LIMITS:
            if field in row:
                result[field] = _validate_text(row[field], field)
        if "ruleName" not in result or "scenarioName" not in result:
            raise ApiError("Execution results must include rule and scenario names.")
        results.append(result)
    return results


def _serialize_run(row):
    return {
        "id": row["id"],
        "runAt": row["run_at"],
        "mode": row["mode"],
        "summary": row["summary"],
        "outputLocation": row["output_location"],
        "results": json.loads(row["results_json"]),
    }


@router.post("/api/applications/{application_id}/execution-runs", status_code=201)
async def save_execution_run(application_id: int, request: Request):
    if not _application_exists(application_id):
        return error(404, "Application not found.")
    body, response = await read_json(request)
    if response is not None:
        return response
    if not isinstance(body, dict):
        raise ApiError("Validation history request must be an object.")
    mode = body.get("mode")
    if mode not in ("manual", "ai"):
        raise ApiError("Execution mode must be manual or AI.")
    summary = _validate_text(body.get("summary"), "summary", required=True)
    output_location = _validate_text(body.get("outputLocation", ""), "outputLocation")
    results = _validate_results(body.get("results"))
    run_at = timestamp()
    with closing(connect()) as connection, connection:
        result = connection.execute(
            """INSERT INTO application_execution_runs
               (application_id, run_at, mode, summary, output_location, results_json)
               VALUES (?, ?, ?, ?, ?, ?)""",
            (application_id, run_at, mode, summary, output_location, json.dumps(results, ensure_ascii=False)),
        )
        row = connection.execute(
            "SELECT * FROM application_execution_runs WHERE id = ?", (result.lastrowid,)
        ).fetchone()
    return _serialize_run(row)


@router.get("/api/applications/{application_id}/execution-runs")
def list_execution_runs(application_id: int, request: Request):
    if not _application_exists(application_id):
        return error(404, "Application not found.")
    from_date = request.query_params.get("from")
    to_date = request.query_params.get("to")
    if from_date:
        from_date = _validate_date(from_date, "Start date")
    if to_date:
        to_date = _validate_date(to_date, "End date")
    if from_date and to_date and from_date > to_date:
        raise ApiError("Start date must be on or before end date.")

    conditions = ["application_id = ?"]
    params = [application_id]
    if from_date:
        conditions.append("substr(run_at, 1, 10) >= ?")
        params.append(from_date)
    if to_date:
        conditions.append("substr(run_at, 1, 10) <= ?")
        params.append(to_date)
    with closing(connect()) as connection:
        rows = connection.execute(
            f"""SELECT * FROM application_execution_runs
                WHERE {' AND '.join(conditions)}
                ORDER BY run_at DESC, id DESC""",
            params,
        ).fetchall()
    return {"runs": [_serialize_run(row) for row in rows]}
