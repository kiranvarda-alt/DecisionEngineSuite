import json
import uuid
from contextlib import closing
from datetime import datetime, timedelta, timezone

from .common import DATABASE_PATH, connect, timestamp


DEFAULT_WORKSPACE_NAME = "Northstar Studio"
SEED_APPLICATIONS = [
    {"name": "Figma", "owner": "Design & collaboration", "icon": "F", "color": "orange", "category": "Design", "status": "Active", "members": 18},
    {"name": "Notion", "owner": "Knowledge & documentation", "icon": "N", "color": "yellow", "category": "Productivity", "status": "Active", "members": 24},
    {"name": "GitHub", "owner": "Code & development", "icon": "GH", "color": "green", "category": "Development", "status": "Active", "members": 12},
    {"name": "Linear", "owner": "Project management", "icon": "L", "color": "violet", "category": "Productivity", "status": "Active", "members": 16},
    {"name": "Slack", "owner": "Team communication", "icon": "#", "color": "pink", "category": "Communication", "status": "Active", "members": 24},
    {"name": "Webflow", "owner": "Website builder", "icon": "W", "color": "blue", "category": "Design", "status": "Pending", "members": 4},
]


def _columns(connection, table):
    return {row["name"] for row in connection.execute(f"PRAGMA table_info({table})")}


def initialize_database():
    DATABASE_PATH.parent.mkdir(parents=True, exist_ok=True)
    with closing(connect()) as connection, connection:
        connection.executescript("""
            CREATE TABLE IF NOT EXISTS workspaces (
              id INTEGER PRIMARY KEY AUTOINCREMENT,
              name TEXT NOT NULL UNIQUE,
              created_at TEXT NOT NULL,
              updated_at TEXT NOT NULL
            );
            CREATE TABLE IF NOT EXISTS applications (
              id INTEGER PRIMARY KEY AUTOINCREMENT,
              name TEXT NOT NULL UNIQUE,
              category TEXT NOT NULL,
              status TEXT NOT NULL CHECK (status IN ('Active', 'Pending')),
              metadata TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(metadata)),
              created_at TEXT NOT NULL,
              updated_at TEXT NOT NULL
            );
            CREATE TABLE IF NOT EXISTS application_letters (
              id INTEGER PRIMARY KEY AUTOINCREMENT,
              application_id INTEGER NOT NULL REFERENCES applications(id) ON DELETE CASCADE,
              name TEXT NOT NULL,
              code TEXT NOT NULL,
              created_at TEXT NOT NULL,
              updated_at TEXT NOT NULL,
              UNIQUE (application_id, code)
            );
            CREATE TABLE IF NOT EXISTS decision_rules (
              id INTEGER PRIMARY KEY AUTOINCREMENT,
              application_id INTEGER NOT NULL REFERENCES applications(id) ON DELETE CASCADE,
              variable_name TEXT NOT NULL,
              output_root_path TEXT NOT NULL DEFAULT '',
              priority REAL NOT NULL DEFAULT 1000,
              version INTEGER NOT NULL DEFAULT 1,
              rule_name TEXT NOT NULL,
              letter_code TEXT NOT NULL DEFAULT '',
              description TEXT NOT NULL,
              rule_json TEXT NOT NULL CHECK (json_valid(rule_json)),
              created_at TEXT NOT NULL,
              updated_at TEXT NOT NULL
            );
            CREATE TABLE IF NOT EXISTS decision_rule_versions (
              id INTEGER PRIMARY KEY AUTOINCREMENT,
              rule_id INTEGER NOT NULL REFERENCES decision_rules(id) ON DELETE CASCADE,
              version INTEGER NOT NULL,
              variable_name TEXT NOT NULL,
              output_root_path TEXT NOT NULL DEFAULT '',
              priority REAL NOT NULL DEFAULT 1000,
              rule_name TEXT NOT NULL,
              letter_code TEXT NOT NULL DEFAULT '',
              description TEXT NOT NULL,
              rule_json TEXT NOT NULL CHECK (json_valid(rule_json)),
              created_at TEXT NOT NULL,
              UNIQUE (rule_id, version)
            );
            CREATE TABLE IF NOT EXISTS input_adapters (
              id INTEGER PRIMARY KEY AUTOINCREMENT,
              application_id INTEGER NOT NULL REFERENCES applications(id) ON DELETE CASCADE,
              file_name TEXT NOT NULL,
              format TEXT NOT NULL CHECK (format IN ('xml', 'delimited', 'columnar', 'json')),
              fields_json TEXT NOT NULL CHECK (json_valid(fields_json)),
              records_json TEXT NOT NULL CHECK (json_valid(records_json)),
              output_root_paths_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(output_root_paths_json)),
              output_root_path_base TEXT NOT NULL DEFAULT '',
              created_at TEXT NOT NULL
            );
            CREATE TABLE IF NOT EXISTS application_output_adapters (
              application_id INTEGER PRIMARY KEY REFERENCES applications(id) ON DELETE CASCADE,
              destination TEXT NOT NULL CHECK (destination IN ('directory', 'ftp', 'sftp', 's3')),
              settings_json TEXT NOT NULL CHECK (json_valid(settings_json)),
              updated_at TEXT NOT NULL
            );
            CREATE TABLE IF NOT EXISTS application_execution_settings (
              application_id INTEGER PRIMARY KEY REFERENCES applications(id) ON DELETE CASCADE,
              output_path TEXT NOT NULL,
              updated_at TEXT NOT NULL
            );
            CREATE TABLE IF NOT EXISTS application_execution_runs (
              id INTEGER PRIMARY KEY AUTOINCREMENT,
              application_id INTEGER NOT NULL REFERENCES applications(id) ON DELETE CASCADE,
              run_at TEXT NOT NULL,
              mode TEXT NOT NULL CHECK (mode IN ('manual', 'ai')),
              summary TEXT NOT NULL,
              output_location TEXT NOT NULL DEFAULT '',
              results_json TEXT NOT NULL CHECK (json_valid(results_json))
            );
            CREATE INDEX IF NOT EXISTS application_execution_runs_date
              ON application_execution_runs (application_id, run_at DESC);
        """)
        now = timestamp()
        connection.execute(
            "INSERT OR IGNORE INTO workspaces (name, created_at, updated_at) VALUES (?, ?, ?)",
            (DEFAULT_WORKSPACE_NAME, now, now),
        )
        default_workspace_id = connection.execute(
            "SELECT id FROM workspaces WHERE name = ?", (DEFAULT_WORKSPACE_NAME,)
        ).fetchone()["id"]

        application_columns = _columns(connection, "applications")
        if "workspace_id" not in application_columns:
            connection.execute(
                "ALTER TABLE applications ADD COLUMN workspace_id INTEGER REFERENCES workspaces(id)"
            )
        connection.execute(
            "UPDATE applications SET workspace_id = ? WHERE workspace_id IS NULL",
            (default_workspace_id,),
        )

        rule_columns = _columns(connection, "decision_rules")
        migrations = {
            "output_root_path": "TEXT NOT NULL DEFAULT ''",
            "priority": "REAL NOT NULL DEFAULT 1000",
            "version": "INTEGER NOT NULL DEFAULT 1",
            "letter_code": "TEXT NOT NULL DEFAULT ''",
            "rule_uid": "TEXT",
            "approved_version": "INTEGER",
            "is_active": "INTEGER NOT NULL DEFAULT 0 CHECK (is_active IN (0, 1))",
        }
        for column, definition in migrations.items():
            if column not in rule_columns:
                connection.execute(f"ALTER TABLE decision_rules ADD COLUMN {column} {definition}")
        if "priority" not in rule_columns:
            rows = connection.execute(
                "SELECT id, application_id FROM decision_rules ORDER BY application_id, created_at, id"
            ).fetchall()
            ranks = {}
            for row in rows:
                ranks[row["application_id"]] = ranks.get(row["application_id"], 0) + 1
                connection.execute(
                    "UPDATE decision_rules SET priority = ? WHERE id = ?",
                    (ranks[row["application_id"]], row["id"]),
                )
        if "rule_uid" not in rule_columns:
            for row in connection.execute("SELECT id FROM decision_rules WHERE rule_uid IS NULL").fetchall():
                connection.execute(
                    "UPDATE decision_rules SET rule_uid = ? WHERE id = ?",
                    (str(uuid.uuid4()), row["id"]),
                )
        connection.execute(
            "CREATE UNIQUE INDEX IF NOT EXISTS decision_rules_uid ON decision_rules (application_id, rule_uid)"
        )
        version_columns = _columns(connection, "decision_rule_versions")
        if "letter_code" not in version_columns:
            connection.execute(
                "ALTER TABLE decision_rule_versions ADD COLUMN letter_code TEXT NOT NULL DEFAULT ''"
            )

        adapter_columns = _columns(connection, "input_adapters")
        if "output_root_paths_json" not in adapter_columns:
            connection.execute(
                "ALTER TABLE input_adapters ADD COLUMN output_root_paths_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(output_root_paths_json))"
            )
        if "output_root_path_base" not in adapter_columns:
            connection.execute(
                "ALTER TABLE input_adapters ADD COLUMN output_root_path_base TEXT NOT NULL DEFAULT ''"
            )

        for rule in connection.execute("SELECT * FROM decision_rules").fetchall():
            exists = connection.execute(
                "SELECT 1 FROM decision_rule_versions WHERE rule_id = ? AND version = ?",
                (rule["id"], rule["version"]),
            ).fetchone()
            if not exists:
                connection.execute(
                    """INSERT INTO decision_rule_versions
                       (rule_id, version, variable_name, output_root_path, priority, rule_name,
                        letter_code, description, rule_json, created_at)
                       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""",
                    (rule["id"], rule["version"], rule["variable_name"], rule["output_root_path"],
                     rule["priority"], rule["rule_name"], rule["letter_code"], rule["description"],
                     rule["rule_json"], rule["updated_at"]),
                )

        if connection.execute("SELECT COUNT(*) FROM applications").fetchone()[0] == 0:
            for index, item in enumerate(SEED_APPLICATIONS):
                values = dict(item)
                name = values.pop("name")
                category = values.pop("category")
                status = values.pop("status")
                created = (
                    datetime.now(timezone.utc) - timedelta(hours=index)
                ).isoformat(timespec="milliseconds").replace("+00:00", "Z")
                metadata = json.dumps(values, ensure_ascii=False)
                connection.execute(
                    """INSERT INTO applications
                       (name, category, status, metadata, created_at, updated_at, workspace_id)
                       VALUES (?, ?, ?, ?, ?, ?, ?)""",
                    (name, category, status, metadata, created, created, default_workspace_id),
                )

        return default_workspace_id
