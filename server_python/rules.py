import json
from contextlib import closing

from fastapi import APIRouter

from .common import connect, error


router = APIRouter()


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


@router.get("/api/applications/{application_id}/active-rules")
def active_rules(application_id: int):
    with closing(connect()) as connection:
        connection.execute("BEGIN")
        if connection.execute("SELECT id FROM applications WHERE id = ?", (application_id,)).fetchone() is None:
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
        connection.execute("BEGIN")
        if connection.execute("SELECT id FROM decision_rules WHERE id = ?", (rule_id,)).fetchone() is None:
            return error(404, "Rule not found.")
        rows = connection.execute(
            "SELECT * FROM decision_rule_versions WHERE rule_id = ? ORDER BY version DESC", (rule_id,)
        )
        return [serialize_version(row) for row in rows]
