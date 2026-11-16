import json
import re
import uuid
from contextlib import closing

from fastapi import APIRouter, Request

from .common import ApiError, connect, error, json_object, read_json, timestamp, timestamp_after, valid_letter_code, valid_output_root_path, valid_rule_priority
from .rule_packages import export_package, import_package, serialize_letter, serialize_rule, serialize_version


router = APIRouter()


def _find_rule(connection, rule_id):
    return connection.execute("SELECT * FROM decision_rules WHERE id = ?", (rule_id,)).fetchone()


def _find_application(connection, application_id):
    return connection.execute("SELECT * FROM applications WHERE id = ?", (application_id,)).fetchone()


def _list_rules(connection, application_id):
    return connection.execute(
        "SELECT * FROM decision_rules WHERE application_id = ? ORDER BY priority, id",
        (application_id,),
    ).fetchall()


def _versions(connection, rule_id):
    return connection.execute(
        "SELECT * FROM decision_rule_versions WHERE rule_id = ? ORDER BY version DESC",
        (rule_id,),
    ).fetchall()


def _strict_equal(left, right):
    if isinstance(left, bool) or isinstance(right, bool):
        return isinstance(left, bool) and isinstance(right, bool) and left is right
    if isinstance(left, (int, float)) and isinstance(right, (int, float)):
        return left == right
    return type(left) is type(right) and left == right


def _insert_version(connection, rule, created_at):
    connection.execute(
        """INSERT INTO decision_rule_versions
           (rule_id, version, variable_name, output_root_path, priority, rule_name, letter_code,
            description, rule_json, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""",
        (rule["id"], rule["version"], rule["variable_name"], rule["output_root_path"],
         rule["priority"], rule["rule_name"], rule["letter_code"], rule["description"],
         rule["rule_json"], created_at),
    )


def _validate_rule_body(body, application_id):
    if not json_object(body):
        raise ApiError("Rule must be a JSON object.")
    variable = body.get("variableName")
    variable = variable.strip() if isinstance(variable, str) else ""
    output_path = body.get("outputRootPath")
    output_path = output_path.strip() if isinstance(output_path, str) else ""
    name = body.get("ruleName")
    name = name.strip() if isinstance(name, str) else ""
    letter = body.get("letterCode")
    letter = letter.strip().upper() if isinstance(letter, str) else ""
    description = body.get("description")
    description = description.strip() if isinstance(description, str) else ""
    priority = body.get("priority")
    if not valid_output_root_path(output_path):
        raise ApiError("XML root path must be a dot-separated path of valid element names.")
    if not valid_rule_priority(priority):
        raise ApiError("Rule priority must be a number from 1 (highest) to 1000 (lowest).")
    with closing(connect()) as connection:
        if letter and connection.execute(
            "SELECT 1 FROM application_letters WHERE application_id = ? AND code = ?",
            (application_id, letter),
        ).fetchone() is None:
            raise ApiError("Choose a configured letter code for this application.")
    rule_json = body.get("ruleJson")
    if not variable or not name or not description or not json_object(rule_json):
        raise ApiError("Variable name, rule name, description, and a JSON object are required.")
    return variable, output_path, name, letter, description, priority, rule_json


def _lifecycle(body, current=None):
    if "approvalStatus" not in body and "active" not in body:
        return None
    if body.get("approvalStatus") not in ("draft", "approved") or not isinstance(body.get("active"), bool):
        raise ApiError("Select a valid approval status and activation state.")
    if current is not None and (
        any(key not in body for key in ("expectedVersion", "expectedApprovedVersion", "expectedActive"))
        or not _strict_equal(body.get("expectedVersion"), current["version"])
        or not _strict_equal(body.get("expectedApprovedVersion"), current["approved_version"])
        or not _strict_equal(body.get("expectedActive"), bool(current["is_active"]))
    ):
        raise ApiError("The rule or its state changed. Reload it before saving.", 409)
    if body["active"] and body["approvalStatus"] == "draft" and (
        current is None or current["approved_version"] is None
    ):
        raise ApiError("Approve a rule version before activating it.", 409)
    return {"approvalStatus": body["approvalStatus"], "active": body["active"]}


@router.get("/api/applications/{application_id}/rules")
def list_application_rules(application_id: int):
    with closing(connect()) as connection:
        if _find_application(connection, application_id) is None:
            return error(404, "Application not found.")
        return [serialize_rule(row) for row in _list_rules(connection, application_id)]


@router.post("/api/applications/{application_id}/rules", status_code=201)
async def create_rule(application_id: int, request: Request):
    with closing(connect()) as connection:
        if _find_application(connection, application_id) is None:
            return error(404, "Application not found.")
    body, response = await read_json(request)
    if response is not None:
        return response
    lifecycle = _lifecycle(body) if json_object(body) else None
    values = _validate_rule_body(body, application_id)
    now = timestamp()
    with closing(connect()) as connection:
        try:
            connection.execute("BEGIN IMMEDIATE")
            if values[3] and connection.execute(
                "SELECT 1 FROM application_letters WHERE application_id = ? AND code = ?",
                (application_id, values[3]),
            ).fetchone() is None:
                raise ApiError("Choose a configured letter code for this application.")
            cursor = connection.execute(
                """INSERT INTO decision_rules
                   (application_id, variable_name, output_root_path, priority, version, rule_name,
                    letter_code, description, rule_json, created_at, updated_at, rule_uid)
                   VALUES (?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?)""",
                (application_id, values[0], values[1], values[5], values[2], values[3],
                 values[4], json.dumps(values[6], ensure_ascii=False), now, now, str(uuid.uuid4())),
            )
            rule_id = cursor.lastrowid
            row = _find_rule(connection, rule_id)
            _insert_version(connection, row, now)
            if lifecycle:
                connection.execute(
                    "UPDATE decision_rules SET approved_version = ?, is_active = ? WHERE id = ?",
                    (row["version"] if lifecycle["approvalStatus"] == "approved" else None,
                     int(lifecycle["active"]), rule_id),
                )
                row = _find_rule(connection, rule_id)
            connection.commit()
        except Exception:
            connection.rollback()
            raise
    return serialize_rule(row)


@router.get("/api/applications/{application_id}/active-rules")
def active_rules(application_id: int):
    with closing(connect()) as connection:
        if _find_application(connection, application_id) is None:
            return error(404, "Application not found.")
        rows = connection.execute("""
            SELECT r.id AS rule_id, r.rule_uid, v.*
            FROM decision_rules r
            LEFT JOIN decision_rule_versions v ON v.rule_id = r.id AND v.version = r.approved_version
            WHERE r.application_id = ? AND r.is_active = 1 AND r.approved_version IS NOT NULL
            ORDER BY v.priority, r.id
        """, (application_id,)).fetchall()
        result = []
        for row in rows:
            if row["version"] is None:
                raise RuntimeError(f"Approved version of rule {row['rule_id']} is missing.")
            result.append({"id": row["rule_id"], "ruleUid": row["rule_uid"], **serialize_version(row)})
        return result


@router.get("/api/rules/{rule_id}/versions")
def rule_versions(rule_id: int):
    with closing(connect()) as connection:
        if _find_rule(connection, rule_id) is None:
            return error(404, "Rule not found.")
        return [serialize_version(row) for row in _versions(connection, rule_id)]


@router.post("/api/rules/{rule_id}/versions/{version}/draft", status_code=201)
async def create_draft(rule_id: int, version: int, request: Request):
    body, response = await read_json(request)
    if response is not None:
        return response
    with closing(connect()) as connection:
        connection.execute("BEGIN IMMEDIATE")
        current = _find_rule(connection, rule_id)
        if current is None:
            return error(404, "Rule not found.")
        if (not json_object(body)
                or not _strict_equal(body.get("expectedVersion"), current["version"])
                or not _strict_equal(body.get("expectedUpdatedAt"), current["updated_at"])
                or not _strict_equal(body.get("expectedApprovedVersion"), current["approved_version"])
                or not _strict_equal(body.get("expectedActive"), bool(current["is_active"]))):
            return error(409, "The rule changed. Reload it before creating a draft.")
        source = connection.execute(
            "SELECT * FROM decision_rule_versions WHERE rule_id = ? AND version = ?", (rule_id, version)
        ).fetchone()
        if source is None:
            return error(404, "Rule version not found.")
        if source["letter_code"] and connection.execute(
            "SELECT 1 FROM application_letters WHERE application_id = ? AND code = ?",
            (current["application_id"], source["letter_code"]),
        ).fetchone() is None:
            return error(409, "The selected version uses a letter code that is no longer configured.")
        now = timestamp_after(current["updated_at"])
        try:
            connection.execute(
                """UPDATE decision_rules SET variable_name = ?, output_root_path = ?, priority = ?, version = ?,
                   rule_name = ?, letter_code = ?, description = ?, rule_json = ?, updated_at = ? WHERE id = ?""",
                (source["variable_name"], source["output_root_path"], source["priority"], current["version"] + 1,
                 source["rule_name"], source["letter_code"], source["description"], source["rule_json"], now, rule_id),
            )
            draft = _find_rule(connection, rule_id)
            _insert_version(connection, draft, now)
            connection.commit()
        except Exception:
            connection.rollback()
            raise
        return serialize_rule(draft)


@router.post("/api/rules/{rule_id}/versions/{version}/restore")
def restore_version(rule_id: int, version: int):
    with closing(connect()) as connection:
        connection.execute("BEGIN IMMEDIATE")
        current = _find_rule(connection, rule_id)
        if current is None:
            return error(404, "Rule not found.")
        previous = connection.execute(
            "SELECT * FROM decision_rule_versions WHERE rule_id = ? AND version = ?", (rule_id, version)
        ).fetchone()
        if previous is None:
            return error(404, "Rule version not found.")
        now = timestamp()
        try:
            connection.execute(
                """UPDATE decision_rules SET variable_name = ?, output_root_path = ?, priority = ?, version = ?,
                   rule_name = ?, letter_code = ?, description = ?, rule_json = ?, updated_at = ? WHERE id = ?""",
                (previous["variable_name"], previous["output_root_path"], previous["priority"],
                 current["version"] + 1, previous["rule_name"], previous["letter_code"] or "",
                 previous["description"], previous["rule_json"], now, rule_id),
            )
            restored = _find_rule(connection, rule_id)
            _insert_version(connection, restored, now)
            connection.commit()
        except Exception:
            connection.rollback()
            raise
        return serialize_rule(restored)


@router.put("/api/rules/{rule_id}")
async def update_rule(rule_id: int, request: Request):
    body, response = await read_json(request)
    if response is not None:
        return response
    with closing(connect()) as connection:
        current = _find_rule(connection, rule_id)
        if current is None:
            return error(404, "Rule not found.")
    if not json_object(body):
        return error(400, "Rule must be a JSON object.")
    lifecycle = _lifecycle(body, current)
    if "saveDraft" in body and body["saveDraft"] is not True:
        return error(400, "Invalid draft save request.")
    if body.get("saveDraft") and (
        lifecycle is None or current["approved_version"] == current["version"]
        or not _strict_equal(body.get("expectedUpdatedAt"), current["updated_at"])
    ):
        return error(409, "This draft changed or is already approved. Reload it before saving.")
    values = _validate_rule_body(body, current["application_id"])
    with closing(connect()) as connection:
        connection.execute("BEGIN IMMEDIATE")
        try:
            latest = _find_rule(connection, rule_id)
            if latest is None:
                raise ApiError("Rule not found.", 404)
            if (latest["version"] != current["version"] or latest["updated_at"] != current["updated_at"]
                    or latest["approved_version"] != current["approved_version"]
                    or latest["is_active"] != current["is_active"]):
                raise ApiError("The rule changed. Reload it before saving.", 409)
            lifecycle = _lifecycle(body, latest)
            if body.get("saveDraft") and (
                lifecycle is None or latest["approved_version"] == latest["version"]
                or not _strict_equal(body.get("expectedUpdatedAt"), latest["updated_at"])
            ):
                raise ApiError("This draft changed or is already approved. Reload it before saving.", 409)
            if values[3] and connection.execute(
                "SELECT 1 FROM application_letters WHERE application_id = ? AND code = ?",
                (latest["application_id"], values[3]),
            ).fetchone() is None:
                raise ApiError("Choose a configured letter code for this application.")
            version = latest["version"] if body.get("saveDraft") else latest["version"] + 1
            now = timestamp_after(latest["updated_at"]) if body.get("saveDraft") else timestamp()
            connection.execute(
                """UPDATE decision_rules SET variable_name = ?, output_root_path = ?, priority = ?, version = ?,
                   rule_name = ?, letter_code = ?, description = ?, rule_json = ?, updated_at = ? WHERE id = ?""",
                (values[0], values[1], values[5], version, values[2], values[3], values[4],
                 json.dumps(values[6], ensure_ascii=False), now, rule_id),
            )
            updated = _find_rule(connection, rule_id)
            if body.get("saveDraft"):
                connection.execute(
                    """UPDATE decision_rule_versions SET variable_name = ?, output_root_path = ?, priority = ?,
                       rule_name = ?, letter_code = ?, description = ?, rule_json = ?
                       WHERE rule_id = ? AND version = ?""",
                    (updated["variable_name"], updated["output_root_path"], updated["priority"],
                     updated["rule_name"], updated["letter_code"], updated["description"],
                     updated["rule_json"], rule_id, updated["version"]),
                )
            else:
                _insert_version(connection, updated, now)
            if lifecycle:
                approved = version if lifecycle["approvalStatus"] == "approved" else latest["approved_version"]
                connection.execute(
                    "UPDATE decision_rules SET approved_version = ?, is_active = ? WHERE id = ?",
                    (approved, int(lifecycle["active"]), rule_id),
                )
                updated = _find_rule(connection, rule_id)
            connection.commit()
        except Exception:
            connection.rollback()
            raise
    return serialize_rule(updated)


@router.put("/api/rules/{rule_id}/state")
async def set_rule_state(rule_id: int, request: Request):
    body, response = await read_json(request)
    if response is not None:
        return response
    if not json_object(body):
        return error(400, "Rule state must be a JSON object.")
    with closing(connect()) as connection:
        connection.execute("BEGIN IMMEDIATE")
        current = _find_rule(connection, rule_id)
        if current is None:
            return error(404, "Rule not found.")
        if not _strict_equal(body.get("version"), current["version"]):
            return error(409, "The rule changed. Reload it before changing its state.")
        if "status" in body:
            if (body.get("status") not in ("draft", "approved") or not isinstance(body.get("active"), bool)
                    or "approve" in body or "expectedApprovedVersion" not in body
                    or not isinstance(body.get("expectedActive"), bool)):
                return error(400, "Select a valid approval status and activation state.")
            if (not _strict_equal(body["expectedApprovedVersion"], current["approved_version"])
                    or not _strict_equal(body["expectedActive"], bool(current["is_active"]))):
                return error(409, "The rule state changed. Reload it before saving.")
            if body["active"] and body["status"] == "draft" and current["approved_version"] is None:
                return error(409, "Approve a rule version before activating it.")
            now = timestamp()
            try:
                if body["status"] == "draft" and current["approved_version"] == current["version"]:
                    connection.execute(
                        "UPDATE decision_rules SET version = ?, updated_at = ? WHERE id = ?",
                        (current["version"] + 1, now, current["id"]),
                    )
                    draft = _find_rule(connection, current["id"])
                    _insert_version(connection, draft, now)
                connection.execute(
                    "UPDATE decision_rules SET approved_version = ?, is_active = ?, updated_at = ? WHERE id = ?",
                    (current["version"] if body["status"] == "approved" else current["approved_version"],
                     int(body["active"]), now, current["id"]),
                )
                connection.commit()
            except Exception:
                connection.rollback()
                raise
        elif body.get("approve") is True and "active" not in body:
            connection.execute(
                "UPDATE decision_rules SET approved_version = version, updated_at = ? WHERE id = ?",
                (timestamp(), current["id"]),
            )
            connection.commit()
        elif isinstance(body.get("active"), bool) and "approve" not in body:
            if body["active"] and current["approved_version"] is None:
                return error(409, "Approve a rule version before activating it.")
            connection.execute(
                "UPDATE decision_rules SET is_active = ?, updated_at = ? WHERE id = ?",
                (int(body["active"]), timestamp(), current["id"]),
            )
            connection.commit()
        else:
            return error(400, "Specify either approval or activation.")
        return serialize_rule(_find_rule(connection, current["id"]))


@router.get("/api/applications/{application_id}/rule-package")
def get_rule_package(application_id: int, request: Request):
    with closing(connect()) as connection:
        application = _find_application(connection, application_id)
        if application is None:
            return error(404, "Application not found.")
    if request.query_params.get("formatVersion") == "2":
        return export_package(application_id, application, request.query_params)
    with closing(connect()) as connection:
        rules = []
        letters = {row["code"]: row for row in connection.execute(
            "SELECT * FROM application_letters WHERE application_id = ?", (application_id,)
        )}
        for rule in _list_rules(connection, application_id):
            if rule["approved_version"] is None:
                continue
            version = connection.execute(
                "SELECT * FROM decision_rule_versions WHERE rule_id = ? AND version = ?",
                (rule["id"], rule["approved_version"]),
            ).fetchone()
            if version is None:
                raise RuntimeError(f"Approved version of rule {rule['id']} is missing.")
            letter = letters.get(version["letter_code"])
            if version["letter_code"] and letter is None:
                raise RuntimeError(f"Letter code {version['letter_code']} is missing.")
            rules.append({
                "ruleUid": rule["rule_uid"],
                **serialize_version(version),
                "letter": {"code": letter["code"], "name": letter["name"]} if letter else None,
            })
    return {"format": "decision-engine-rules", "formatVersion": 1,
            "sourceApplication": application["name"], "rules": rules}


@router.post("/api/applications/{application_id}/rule-package")
async def post_rule_package(application_id: int, request: Request):
    body, response = await read_json(request)
    if response is not None:
        return response
    with closing(connect()) as connection:
        if _find_application(connection, application_id) is None:
            return error(404, "Application not found.")
        if not json_object(body):
            return error(400, "Choose a valid, non-empty rule package containing at most 1,000 rules.")
        if body.get("formatVersion") == 2:
            return import_package(application_id, body)
        if (body.get("format") != "decision-engine-rules" or body.get("formatVersion") != 1
                or not isinstance(body.get("sourceApplication"), str) or not body["sourceApplication"].strip()
                or len(body["sourceApplication"]) > 100 or not isinstance(body.get("rules"), list)
                or not body["rules"] or len(body["rules"]) > 1000):
            return error(400, "Choose a valid, non-empty rule package containing at most 1,000 rules.")
        package = body
        seen = set()
        package_letters = {}
        for rule in package["rules"]:
            rule_json = rule.get("ruleJson") if json_object(rule) else None
            letter = rule.get("letter") if json_object(rule) else None
            if (not json_object(rule) or not isinstance(rule.get("ruleUid"), str)
                    or not re.fullmatch(
                        r"[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}", rule["ruleUid"])
                    or rule["ruleUid"] in seen or not isinstance(rule.get("variableName"), str)
                    or not rule["variableName"].strip() or not isinstance(rule.get("ruleName"), str)
                    or not rule["ruleName"].strip() or not isinstance(rule.get("description"), str)
                    or not rule["description"].strip() or not isinstance(rule.get("outputRootPath"), str)
                    or not valid_output_root_path(rule["outputRootPath"])
                    or not valid_rule_priority(rule.get("priority")) or not isinstance(rule.get("letterCode"), str)
                    or not json_object(rule_json) or not json_object(rule_json.get("condition"))
                    or not json_object(rule_json.get("action"))
                    or (rule["letterCode"] and (
                        not valid_letter_code(rule["letterCode"]) or not json_object(letter)
                        or letter.get("code") != rule["letterCode"] or not isinstance(letter.get("name"), str)
                        or not letter["name"].strip() or len(letter["name"]) > 100
                    ))
                    or (not rule["letterCode"] and letter is not None)):
                return error(400, "The rule package contains invalid or duplicate rule data.")
            seen.add(rule["ruleUid"])
            if rule["letterCode"]:
                previous = package_letters.get(rule["letterCode"])
                existing = connection.execute(
                    "SELECT * FROM application_letters WHERE application_id = ? AND code = ?",
                    (application_id, rule["letterCode"]),
                ).fetchone()
                if ((previous and previous != letter["name"])
                        or (existing and existing["name"] != letter["name"])):
                    return error(409, f"Letter code {rule['letterCode']} has a different name in the target application.")
                package_letters[rule["letterCode"]] = letter["name"]
        now = timestamp()
        connection.execute("BEGIN")
        try:
            for code, name in package_letters.items():
                if connection.execute(
                    "SELECT 1 FROM application_letters WHERE application_id = ? AND code = ?",
                    (application_id, code),
                ).fetchone() is None:
                    connection.execute(
                        """INSERT INTO application_letters (application_id, name, code, created_at, updated_at)
                           VALUES (?, ?, ?, ?, ?)""", (application_id, name, code, now, now)
                    )
            for rule in package["rules"]:
                current = _find_rule_by_uid(connection, application_id, rule["ruleUid"])
                rule_json = json.dumps(rule["ruleJson"], ensure_ascii=False)
                if current:
                    approved = None
                    if current["approved_version"] is not None:
                        approved = connection.execute(
                            "SELECT * FROM decision_rule_versions WHERE rule_id = ? AND version = ?",
                            (current["id"], current["approved_version"]),
                        ).fetchone()
                    if approved and (
                        approved["variable_name"] == rule["variableName"]
                        and approved["output_root_path"] == rule["outputRootPath"]
                        and approved["priority"] == rule["priority"]
                        and approved["rule_name"] == rule["ruleName"]
                        and approved["letter_code"] == rule["letterCode"]
                        and approved["description"] == rule["description"]
                        and approved["rule_json"] == rule_json
                    ):
                        continue
                    rule_id = current["id"]
                    version = current["version"] + 1
                    connection.execute(
                        """UPDATE decision_rules SET variable_name = ?, output_root_path = ?, priority = ?,
                           version = ?, rule_name = ?, letter_code = ?, description = ?, rule_json = ?,
                           updated_at = ? WHERE id = ?""",
                        (rule["variableName"], rule["outputRootPath"], rule["priority"], version,
                         rule["ruleName"], rule["letterCode"], rule["description"], rule_json, now, rule_id),
                    )
                else:
                    version = 1
                    cursor = connection.execute(
                        """INSERT INTO decision_rules
                           (application_id, variable_name, output_root_path, priority, version, rule_name,
                            letter_code, description, rule_json, created_at, updated_at, rule_uid)
                           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""",
                        (application_id, rule["variableName"], rule["outputRootPath"], rule["priority"],
                         version, rule["ruleName"], rule["letterCode"], rule["description"], rule_json,
                         now, now, rule["ruleUid"]),
                    )
                    rule_id = cursor.lastrowid
                connection.execute(
                    """INSERT INTO decision_rule_versions
                       (rule_id, version, variable_name, output_root_path, priority, rule_name, letter_code,
                        description, rule_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""",
                    (rule_id, version, rule["variableName"], rule["outputRootPath"], rule["priority"],
                     rule["ruleName"], rule["letterCode"], rule["description"], rule_json, now),
                )
                connection.execute(
                    "UPDATE decision_rules SET approved_version = version WHERE id = ?", (rule_id,)
                )
            connection.commit()
        except Exception:
            connection.rollback()
            raise
        return {"rules": [serialize_rule(row) for row in _list_rules(connection, application_id)],
                "letters": [serialize_letter(row) for row in connection.execute(
                    "SELECT * FROM application_letters WHERE application_id = ? ORDER BY code", (application_id,)
                )]}


def _find_rule_by_uid(connection, application_id, uid):
    return connection.execute(
        "SELECT * FROM decision_rules WHERE application_id = ? AND rule_uid = ?", (application_id, uid)
    ).fetchone()
