import json
import re
import uuid
from contextlib import closing, nullcontext
from datetime import datetime

from .common import ApiError, connect, timestamp, valid_letter_code, valid_output_root_path, valid_rule_priority


def _object(value):
    return isinstance(value, dict)


def _safe_integer(value, minimum=0):
    return isinstance(value, int) and not isinstance(value, bool) and minimum <= value <= 9_007_199_254_740_991


def _valid_date(value):
    if not isinstance(value, str):
        return False
    try:
        datetime.fromisoformat(value.replace("Z", "+00:00"))
        return True
    except ValueError:
        return False


def serialize_rule(row):
    return {
        "id": row["id"],
        "applicationId": row["application_id"],
        "variableName": row["variable_name"],
        "outputRootPath": row["output_root_path"],
        "priority": row["priority"],
        "version": row["version"],
        "ruleUid": row["rule_uid"],
        "approvalStatus": "approved" if row["approved_version"] == row["version"] else "draft",
        "approvedVersion": row["approved_version"],
        "active": bool(row["is_active"]),
        "ruleName": row["rule_name"],
        "letterCode": row["letter_code"] or "",
        "description": row["description"],
        "ruleJson": json.loads(row["rule_json"]),
        "createdAt": row["created_at"],
        "updatedAt": row["updated_at"],
    }


def serialize_version(row):
    return {
        "version": row["version"],
        "variableName": row["variable_name"],
        "outputRootPath": row["output_root_path"],
        "priority": row["priority"],
        "ruleName": row["rule_name"],
        "letterCode": row["letter_code"] or "",
        "description": row["description"],
        "ruleJson": json.loads(row["rule_json"]),
        "createdAt": row["created_at"],
    }


def serialize_letter(row):
    return {
        "id": row["id"],
        "applicationId": row["application_id"],
        "name": row["name"],
        "code": row["code"],
        "createdAt": row["created_at"],
        "updatedAt": row["updated_at"],
    }


def _list_rules(connection, application_id):
    return connection.execute(
        "SELECT * FROM decision_rules WHERE application_id = ? ORDER BY priority, id",
        (application_id,),
    ).fetchall()


def _find_rule_by_uid(connection, application_id, uid):
    return connection.execute(
        "SELECT * FROM decision_rules WHERE application_id = ? AND rule_uid = ?",
        (application_id, uid),
    ).fetchone()


def _list_versions(connection, rule_id):
    return connection.execute(
        "SELECT * FROM decision_rule_versions WHERE rule_id = ? ORDER BY version DESC",
        (rule_id,),
    ).fetchall()


def export_package(application_id, application, params):
    include_adapters = params.get("includeAdapters", "false")
    if include_adapters not in ("true", "false"):
        raise ApiError("Choose whether to include input adapters.")
    history = params.get("history", "all")
    if history not in ("all", "latest"):
        raise ApiError("Choose whether to include all rule history or only current versions.")

    def filter_values(key, allowed):
        value = params.get(key)
        values = value.split(",") if value is not None else allowed
        if not values or any(item not in allowed for item in values):
            raise ApiError(f"Choose valid {key} filters.")
        return set(values)

    approvals = filter_values("approval", ["draft", "approved"])
    states = filter_values("state", ["active", "inactive"])
    with closing(connect()) as connection:
        packages = []
        letters = {
            row["code"]: row for row in connection.execute(
                "SELECT * FROM application_letters WHERE application_id = ? ORDER BY code", (application_id,)
            )
        }
        for rule in _list_rules(connection, application_id):
            if ("approved" if rule["approved_version"] == rule["version"] else "draft") not in approvals:
                continue
            if ("active" if rule["is_active"] else "inactive") not in states:
                continue
            versions = []
            required_versions = {rule["version"], rule["approved_version"]}
            for version in _list_versions(connection, rule["id"]):
                if history == "latest" and version["version"] not in required_versions:
                    continue
                letter = letters.get(version["letter_code"])
                if version["letter_code"] and not letter and version["version"] in (rule["version"], rule["approved_version"]):
                    raise ApiError(f"Letter code {version['letter_code']} required by rule {rule['id']} is missing.", 409)
                versions.append({
                    **serialize_version(version),
                    "letter": {"code": letter["code"], "name": letter["name"]} if letter else None,
                })
            if (not any(item["version"] == rule["version"] for item in versions)
                    or (rule["approved_version"] is not None
                        and not any(item["version"] == rule["approved_version"] for item in versions))):
                raise ApiError(f"A required version of rule {rule['id']} is missing.", 409)
            if rule["is_active"] and rule["approved_version"] is None:
                raise ApiError(f"Active rule {rule['id']} has no approved version.", 409)
            packages.append({
                "ruleUid": rule["rule_uid"],
                "version": rule["version"],
                "approvedVersion": rule["approved_version"],
                "active": bool(rule["is_active"]),
                "createdAt": rule["created_at"],
                "versions": versions,
            })
        application_data = {
            "name": application["name"],
            "category": application["category"],
            "status": application["status"],
            "metadata": json.loads(application["metadata"]),
            "letters": [serialize_letter(row) for row in letters.values()],
        }
        if include_adapters == "true":
            adapters = connection.execute(
                "SELECT * FROM input_adapters WHERE application_id = ? ORDER BY id",
                (application_id,),
            ).fetchall()
            adapter_keys = {row["id"]: index for index, row in enumerate(adapters)}
            primary = connection.execute(
                "SELECT * FROM primary_input_sources WHERE application_id = ?", (application_id,)
            ).fetchone()
            secondary_sources = connection.execute(
                "SELECT * FROM secondary_file_sources WHERE application_id = ? ORDER BY id",
                (application_id,),
            ).fetchall()
            application_data["input"] = {
                "adapters": [{
                    "key": adapter_keys[row["id"]],
                    "fileName": row["file_name"],
                    "format": row["format"],
                    "fields": json.loads(row["fields_json"]),
                    "records": json.loads(row["records_json"]),
                    "outputRootPaths": json.loads(row["output_root_paths_json"]),
                    "outputRootPathBase": row["output_root_path_base"],
                } for row in adapters],
                "primaryAdapterKey": adapter_keys.get(primary["adapter_id"]) if primary else None,
                "primaryType": primary["adapter_type"] if primary and primary["adapter_type"] == "rest_api" else None,
                "secondarySources": [{
                    "name": row["name"],
                    "fileName": row["file_name"],
                    "format": row["format"],
                    "primaryKey": row["primary_key"],
                    "secondaryKey": row["secondary_key"],
                    "intervalSeconds": row["interval_seconds"],
                    "records": json.loads(row["records_json"]),
                } for row in secondary_sources],
            }
    return {
        "format": "decision-engine-rules",
        "formatVersion": 2,
        "sourceApplication": application["name"],
        "application": application_data,
        "rules": packages,
    }


def import_package(application_id, body, *, connection=None, within_transaction=False, allow_empty=False):
    if (not _object(body) or body.get("format") != "decision-engine-rules"
            or body.get("formatVersion") != 2 or not isinstance(body.get("sourceApplication"), str)
            or not body["sourceApplication"].strip() or len(body["sourceApplication"]) > 100
            or not isinstance(body.get("rules"), list) or (not allow_empty and not body["rules"])
            or ("renames" in body and not _object(body["renames"]))):
        raise ApiError("Choose a valid, non-empty rule package.")

    seen = set()
    package_letters = {}
    invalid = lambda: ApiError("The rule package contains invalid or duplicate rule data.")
    for rule in body["rules"]:
        if (not _object(rule) or not isinstance(rule.get("ruleUid"), str)
                or not re.fullmatch(r"[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}", rule["ruleUid"])
                or rule["ruleUid"] in seen or not _safe_integer(rule.get("version"), 1)
                or not (rule.get("approvedVersion") is None or _safe_integer(rule.get("approvedVersion"), 1))
                or not isinstance(rule.get("active"), bool)
                or (rule["active"] and rule.get("approvedVersion") is None)
                or not _valid_date(rule.get("createdAt")) or not isinstance(rule.get("versions"), list)
                or not rule["versions"]):
            raise invalid()
        seen.add(rule["ruleUid"])
        versions = set()
        for version in rule["versions"]:
            letter = version.get("letter") if _object(version) else None
            if (not _object(version) or not _safe_integer(version.get("version"), 1)
                    or version["version"] > rule["version"] or version["version"] in versions
                    or not isinstance(version.get("variableName"), str) or not version["variableName"].strip()
                    or not isinstance(version.get("ruleName"), str) or not version["ruleName"].strip()
                    or not isinstance(version.get("description"), str) or not version["description"].strip()
                    or not isinstance(version.get("outputRootPath"), str)
                    or not valid_output_root_path(version["outputRootPath"])
                    or not valid_rule_priority(version.get("priority"))
                    or not isinstance(version.get("letterCode"), str)
                    or (version["letterCode"] and not valid_letter_code(version["letterCode"]))
                    or not _object(version.get("ruleJson")) or not _valid_date(version.get("createdAt"))
                    or (version.get("letter") is not None and (
                        not _object(letter) or letter.get("code") != version["letterCode"]
                        or not isinstance(letter.get("name"), str) or not letter["name"].strip()
                        or len(letter["name"]) > 100
                    ))
                    or (not version["letterCode"] and version.get("letter") is not None)
                    or (version["letterCode"] and version.get("letter") is None
                        and version["version"] in (rule["version"], rule.get("approvedVersion")))):
                raise invalid()
            versions.add(version["version"])
            if version.get("letter"):
                code = version["letterCode"]
                previous = package_letters.get(code)
                if previous is not None and previous != letter["name"]:
                    raise invalid()
                package_letters[code] = letter["name"]
        if rule["version"] not in versions or (
            rule["approvedVersion"] is not None and rule["approvedVersion"] not in versions
        ):
            raise invalid()

    connection_context = closing(connect()) if connection is None else nullcontext(connection)
    with connection_context as connection:
        if not within_transaction:
            connection.execute("BEGIN IMMEDIATE")
        try:
            existing_letters = {
                row["code"]: row for row in connection.execute(
                    "SELECT * FROM application_letters WHERE application_id = ?", (application_id,)
                )
            }
            for code, name in package_letters.items():
                existing = existing_letters.get(code)
                if existing and existing["name"] != name:
                    raise ApiError(f"Letter code {code} has a different name in the target application.", 409)

            existing_rules = _list_rules(connection, application_id)
            existing_names = {row["rule_name"].lower() for row in existing_rules}
            package_names = set()
            conflicts = []
            for rule in body["rules"]:
                current = _find_rule_by_uid(connection, application_id, rule["ruleUid"])
                versions_by_number = {version["version"]: version for version in rule["versions"]}
                latest_name = versions_by_number[rule["version"]]["ruleName"]
                normalized = latest_name.lower()
                preserves_name = current and current["rule_name"].lower() == normalized
                name_conflict = not preserves_name and (normalized in package_names or normalized in existing_names)
                package_names.add(normalized)
                target_versions = _list_versions(connection, current["id"]) if current else []
                source_versions = {version["version"]: version for version in rule["versions"]}
                diverged = current and (
                    current["version"] > rule["version"]
                    or any(
                        version["version"] not in source_versions
                        or serialize_version(version) != {
                            key: value for key, value in source_versions[version["version"]].items()
                            if key not in ("letter",)
                        }
                        for version in target_versions
                    )
                )
                if diverged or name_conflict:
                    conflicts.append({
                        "ruleUid": rule["ruleUid"],
                        "ruleName": latest_name,
                        "reason": "history" if diverged else "name",
                    })

            renames = body.get("renames", {})
            conflict_uids = {item["ruleUid"] for item in conflicts}
            if any(uid not in conflict_uids for uid in renames):
                raise ApiError("The conflicts changed. Review the package and try again.", 409)
            unresolved = [item for item in conflicts if item["ruleUid"] not in renames]
            if unresolved:
                raise ApiError("Some rule histories conflict. Rename the incoming rules or cancel the import.", 409,
                               conflicts=unresolved)

            names = set(existing_names)
            for rule in body["rules"]:
                if rule["ruleUid"] not in conflict_uids:
                    names.add(next(v["ruleName"] for v in rule["versions"] if v["version"] == rule["version"]).lower())
            for conflict in conflicts:
                name = renames[conflict["ruleUid"]]
                if (not isinstance(name, str) or not name.strip() or len(name.strip()) > 256
                        or name.strip().lower() == conflict["ruleName"].lower()
                        or name.strip().lower() in names):
                    raise ApiError("Choose a different, unused name of at most 256 characters for each conflicting rule.")
                names.add(name.strip().lower())

            now = timestamp()
            for code, name in package_letters.items():
                if code not in existing_letters:
                    connection.execute(
                        """INSERT INTO application_letters (application_id, name, code, created_at, updated_at)
                           VALUES (?, ?, ?, ?, ?)""",
                        (application_id, name, code, now, now),
                    )
            for rule in body["rules"]:
                renamed = rule["ruleUid"] in renames
                current = None if renamed else _find_rule_by_uid(connection, application_id, rule["ruleUid"])
                latest = next(v for v in rule["versions"] if v["version"] == rule["version"])
                rule_id = current["id"] if current else None
                if not current:
                    cursor = connection.execute(
                        """INSERT INTO decision_rules
                           (application_id, variable_name, output_root_path, priority, version, rule_name,
                            letter_code, description, rule_json, created_at, updated_at, rule_uid)
                           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""",
                        (application_id, latest["variableName"], latest["outputRootPath"], latest["priority"],
                         rule["version"], latest["ruleName"], latest["letterCode"], latest["description"],
                         json.dumps(latest["ruleJson"], ensure_ascii=False), rule["createdAt"], now,
                         str(uuid.uuid4()) if renamed else rule["ruleUid"]),
                    )
                    rule_id = cursor.lastrowid

                target_versions = {row["version"] for row in _list_versions(connection, rule_id)} if current else set()
                for version in rule["versions"]:
                    if version["version"] not in target_versions:
                        connection.execute(
                            """INSERT INTO decision_rule_versions
                               (rule_id, version, variable_name, output_root_path, priority, rule_name,
                                letter_code, description, rule_json, created_at)
                               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""",
                            (rule_id, version["version"], version["variableName"], version["outputRootPath"],
                             version["priority"], version["ruleName"], version["letterCode"],
                             version["description"], json.dumps(version["ruleJson"], ensure_ascii=False),
                             version["createdAt"]),
                        )
                final_version = rule["version"]
                final_name = latest["ruleName"]
                approved_version = rule["approvedVersion"]
                if renamed:
                    if final_version >= 9_007_199_254_740_991:
                        raise ApiError("Rule version is too large to rename.")
                    final_version += 1
                    final_name = renames[rule["ruleUid"]].strip()
                    connection.execute(
                        """INSERT INTO decision_rule_versions
                           (rule_id, version, variable_name, output_root_path, priority, rule_name,
                            letter_code, description, rule_json, created_at)
                           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""",
                        (rule_id, final_version, latest["variableName"], latest["outputRootPath"],
                         latest["priority"], final_name, latest["letterCode"], latest["description"],
                         json.dumps(latest["ruleJson"], ensure_ascii=False), now),
                    )
                    if approved_version == rule["version"]:
                        approved_version = final_version
                changed = (
                    not current or len(target_versions) != len(rule["versions"])
                    or current["version"] != final_version
                    or current["approved_version"] != approved_version
                    or bool(current["is_active"]) != rule["active"]
                )
                if changed:
                    connection.execute(
                        """UPDATE decision_rules SET variable_name = ?, output_root_path = ?, priority = ?,
                           version = ?, rule_name = ?, letter_code = ?, description = ?, rule_json = ?, updated_at = ?,
                           approved_version = ?, is_active = ? WHERE id = ?""",
                        (latest["variableName"], latest["outputRootPath"], latest["priority"], final_version,
                         final_name, latest["letterCode"], latest["description"],
                         json.dumps(latest["ruleJson"], ensure_ascii=False), now, approved_version,
                         int(rule["active"]), rule_id),
                    )
            if not within_transaction:
                connection.commit()
        except Exception:
            if not within_transaction:
                connection.rollback()
            raise

        return {
            "rules": [serialize_rule(row) for row in _list_rules(connection, application_id)],
            "letters": [serialize_letter(row) for row in connection.execute(
                "SELECT * FROM application_letters WHERE application_id = ? ORDER BY code", (application_id,)
            )],
        }
