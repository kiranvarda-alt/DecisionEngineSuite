import json
from contextlib import closing

from fastapi import APIRouter, Request

from .common import ApiError, connect, error, js_length, read_json
from .copilot import (
    convert_rule_with_copilot,
    explain_rule_error,
    generate_execution_scenarios_with_copilot,
    validate_redacted_xml_template,
)


router = APIRouter()


def _input_fields(value):
    return (
        isinstance(value, list) and len(value) <= 500
        and all(isinstance(field, str) and field.strip() and js_length(field) <= 500 for field in value)
    )


@router.post("/api/applications/{application_id}/execution-scenarios")
async def generate_execution_scenarios(application_id: int, request: Request):
    body, response = await read_json(request)
    if response is not None:
        return response
    body = body if isinstance(body, dict) else {}
    rule_ids = body.get("ruleIds")
    scenarios_per_rule = body.get("scenariosPerRule")
    xml_template = body.get("xmlTemplate")
    if (not isinstance(rule_ids, list) or not rule_ids
            or len(rule_ids) > 500
            or any(isinstance(rule_id, bool) or not isinstance(rule_id, int) or rule_id < 1 for rule_id in rule_ids)
            or len(set(rule_ids)) != len(rule_ids)):
        raise ApiError("Select one or more valid rules for AI scenario generation.")
    if (isinstance(scenarios_per_rule, bool) or not isinstance(scenarios_per_rule, int)
            or scenarios_per_rule not in (1, 2)):
        raise ApiError("Choose one or two scenarios per rule.")
    if len(rule_ids) * scenarios_per_rule > 100:
        raise ApiError("Generate no more than 100 AI scenarios at a time. Select fewer rules or one scenario per rule.")
    validate_redacted_xml_template(xml_template)

    placeholders = ",".join("?" for _ in rule_ids)
    with closing(connect()) as connection:
        application = connection.execute(
            "SELECT name, category FROM applications WHERE id = ?", (application_id,)
        ).fetchone()
        if application is None:
            return error(404, "Application not found.")
        rows = connection.execute(
            f"""SELECT id, variable_name, output_root_path, priority, rule_name, letter_code,
                       description, rule_json
                FROM decision_rules
                WHERE application_id = ? AND id IN ({placeholders})
                ORDER BY priority, id""",
            (application_id, *rule_ids),
        ).fetchall()
    if len(rows) != len(rule_ids):
        raise ApiError("One or more selected rules are unavailable in this application.")
    rules = [{
        "id": row["id"],
        "variableName": row["variable_name"],
        "outputRootPath": row["output_root_path"],
        "priority": row["priority"],
        "ruleName": row["rule_name"],
        "letterCode": row["letter_code"] or "",
        "description": row["description"],
        "ruleJson": json.loads(row["rule_json"]),
    } for row in rows]
    scenarios = await generate_execution_scenarios_with_copilot(
        application_name=application["name"],
        category=application["category"],
        xml_template=xml_template,
        rules=rules,
        scenarios_per_rule=scenarios_per_rule,
    )
    return {"scenarios": scenarios}


@router.post("/api/applications/{application_id}/convert-rule")
async def convert_rule(application_id: int, request: Request):
    body, response = await read_json(request)
    if response is not None:
        return response
    with closing(connect()) as connection:
        application = connection.execute(
            "SELECT name, category FROM applications WHERE id = ?", (application_id,)
        ).fetchone()
    if application is None:
        return error(404, "Application not found.")
    body = body if isinstance(body, dict) else {}
    variable = body.get("variableName")
    variable = variable.strip() if isinstance(variable, str) else ""
    name = body.get("ruleName")
    name = name.strip() if isinstance(name, str) else ""
    description = body.get("description")
    description = description.strip() if isinstance(description, str) else ""
    date_format = body.get("dateFormat")
    date_format = date_format.strip() if isinstance(date_format, str) else ""
    fields = body.get("inputFields", [])
    if not variable or js_length(variable) > 256 or not name or js_length(name) > 256 or not description or js_length(description) > 5000:
        return error(400, "Variable name and rule name are required, and the description must be 5,000 characters or fewer.")
    if not _input_fields(fields):
        return error(400, "Input fields must be a list of up to 500 field names, each 500 characters or fewer.")
    if body.get("dateFormat") is not None and not isinstance(body.get("dateFormat"), str):
        return error(400, "Date format must be a string.")
    if js_length(date_format) > 100:
        return error(400, "Date format must be 100 characters or fewer.")
    rule_json = await convert_rule_with_copilot(
        application_name=application["name"],
        category=application["category"],
        variable_name=variable,
        rule_name=name,
        description=description,
        date_format=date_format,
        input_fields=fields,
    )
    return {"ruleJson": rule_json}


@router.post("/api/applications/{application_id}/explain-rule-error")
async def explain_error(application_id: int, request: Request):
    body, response = await read_json(request)
    if response is not None:
        return response
    with closing(connect()) as connection:
        application = connection.execute(
            "SELECT name FROM applications WHERE id = ?", (application_id,)
        ).fetchone()
    if application is None:
        return error(404, "Application not found.")
    body = body if isinstance(body, dict) else {}
    description = body.get("description")
    description = description.strip() if isinstance(description, str) else ""
    name = body.get("ruleName")
    name = name.strip() if isinstance(name, str) else ""
    message = body.get("error")
    message = message.strip() if isinstance(message, str) else ""
    raw_rule_json = body.get("ruleJson")
    if isinstance(raw_rule_json, str):
        if js_length(raw_rule_json) > 20_000:
            return error(400, "Rule JSON must be 20,000 characters or fewer.")
        rule_json = raw_rule_json[:20_000]
    elif isinstance(raw_rule_json, dict):
        rule_json = raw_rule_json
    else:
        rule_json = None
    fields = body.get("inputFields", [])
    if not description or js_length(description) > 5000 or not message or js_length(message) > 2000:
        return error(400, "A rule description and validation error are required; the description must be at most 5,000 characters and the error at most 2,000 characters.")
    if not _input_fields(fields):
        return error(400, "Input fields must be a list of up to 500 field names, each 500 characters or fewer.")
    explanation = await explain_rule_error(
        application_name=application["name"],
        rule_name=name[:256],
        description=description,
        rule_json=rule_json,
        input_fields=fields,
        validation_error=message,
    )
    return {"explanation": explanation}
