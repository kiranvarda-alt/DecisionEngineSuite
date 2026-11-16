import { createServer } from "node:http";
import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { convertRuleWithCopilot, explainRuleError, stopCopilot } from "./copilot.js";
import { createInputSources } from "./input-sources.js";
import { createRulePackagesV2 } from "./rule-packages-v2.js";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const databasePath = process.env.DATABASE_PATH || join(root, "data", "applications.sqlite");
mkdirSync(dirname(databasePath), { recursive: true });
const database = new DatabaseSync(databasePath);
database.exec("PRAGMA foreign_keys = ON");
database.exec("PRAGMA busy_timeout = 10000");

database.exec(`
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
`);

database.exec(`
  CREATE TABLE IF NOT EXISTS workspaces (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL UNIQUE,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
`);

const defaultWorkspaceName = "Northstar Studio";
const defaultWorkspaceTimestamp = new Date().toISOString();
database.prepare("INSERT OR IGNORE INTO workspaces (name, created_at, updated_at) VALUES (?, ?, ?)").run(
  defaultWorkspaceName,
  defaultWorkspaceTimestamp,
  defaultWorkspaceTimestamp,
);
const defaultWorkspace = database.prepare("SELECT id FROM workspaces WHERE name = ?").get(defaultWorkspaceName);
const applicationColumns = database.prepare("PRAGMA table_info(applications)").all();
if (!applicationColumns.some((column) => column.name === "workspace_id")) {
  database.exec("ALTER TABLE applications ADD COLUMN workspace_id INTEGER REFERENCES workspaces(id)");
}
database.prepare("UPDATE applications SET workspace_id = ? WHERE workspace_id IS NULL").run(defaultWorkspace.id);

database.exec(`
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
`);
const ruleColumns = database.prepare("PRAGMA table_info(decision_rules)").all();
if (!ruleColumns.some((column) => column.name === "output_root_path")) {
  database.exec("ALTER TABLE decision_rules ADD COLUMN output_root_path TEXT NOT NULL DEFAULT ''");
}
if (!ruleColumns.some((column) => column.name === "priority")) {
  database.exec("ALTER TABLE decision_rules ADD COLUMN priority REAL NOT NULL DEFAULT 1000");
  const existingRules = database.prepare("SELECT id, application_id FROM decision_rules ORDER BY application_id, created_at, id").all();
  const setInitialPriority = database.prepare("UPDATE decision_rules SET priority = ? WHERE id = ?");
  const appRanks = new Map();
  for (const rule of existingRules) {
    const priority = (appRanks.get(rule.application_id) ?? 0) + 1;
    appRanks.set(rule.application_id, priority);
    setInitialPriority.run(priority, rule.id);
  }
}
if (!ruleColumns.some((column) => column.name === "version")) {
  database.exec("ALTER TABLE decision_rules ADD COLUMN version INTEGER NOT NULL DEFAULT 1");
}
if (!ruleColumns.some((column) => column.name === "letter_code")) {
  database.exec("ALTER TABLE decision_rules ADD COLUMN letter_code TEXT NOT NULL DEFAULT ''");
}
if (!ruleColumns.some((column) => column.name === "rule_uid")) {
  database.exec("ALTER TABLE decision_rules ADD COLUMN rule_uid TEXT");
}
const assignUid = database.prepare("UPDATE decision_rules SET rule_uid = ? WHERE id = ?");
for (const rule of database.prepare("SELECT id FROM decision_rules WHERE rule_uid IS NULL").all()) assignUid.run(randomUUID(), rule.id);
database.exec("CREATE UNIQUE INDEX IF NOT EXISTS decision_rules_uid ON decision_rules (application_id, rule_uid)");
if (!ruleColumns.some((column) => column.name === "approved_version")) {
  database.exec("ALTER TABLE decision_rules ADD COLUMN approved_version INTEGER");
}
if (!ruleColumns.some((column) => column.name === "is_active")) {
  database.exec("ALTER TABLE decision_rules ADD COLUMN is_active INTEGER NOT NULL DEFAULT 0 CHECK (is_active IN (0, 1))");
}
const ruleVersionColumns = database.prepare("PRAGMA table_info(decision_rule_versions)").all();
if (!ruleVersionColumns.some((column) => column.name === "letter_code")) {
  database.exec("ALTER TABLE decision_rule_versions ADD COLUMN letter_code TEXT NOT NULL DEFAULT ''");
}
const inputAdapterColumns = database.prepare("PRAGMA table_info(input_adapters)").all();
if (!inputAdapterColumns.some((column) => column.name === "output_root_paths_json")) {
  database.exec("ALTER TABLE input_adapters ADD COLUMN output_root_paths_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(output_root_paths_json))");
}
if (!inputAdapterColumns.some((column) => column.name === "output_root_path_base")) {
  database.exec("ALTER TABLE input_adapters ADD COLUMN output_root_path_base TEXT NOT NULL DEFAULT ''");
}
const inputSources = createInputSources(database, process.env.SECONDARY_SOURCE_DIRECTORY);

const seedApplications = [
  { name: "Figma", owner: "Design & collaboration", icon: "F", color: "orange", category: "Design", status: "Active", members: 18 },
  { name: "Notion", owner: "Knowledge & documentation", icon: "N", color: "yellow", category: "Productivity", status: "Active", members: 24 },
  { name: "GitHub", owner: "Code & development", icon: "GH", color: "green", category: "Development", status: "Active", members: 12 },
  { name: "Linear", owner: "Project management", icon: "L", color: "violet", category: "Productivity", status: "Active", members: 16 },
  { name: "Slack", owner: "Team communication", icon: "#", color: "pink", category: "Communication", status: "Active", members: 24 },
  { name: "Webflow", owner: "Website builder", icon: "W", color: "blue", category: "Design", status: "Pending", members: 4 },
];

const applicationCount = database.prepare("SELECT COUNT(*) AS count FROM applications").get().count;
if (applicationCount === 0) {
  const insertApplication = database.prepare(`
    INSERT INTO applications (name, category, status, metadata, created_at, updated_at, workspace_id)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `);
  database.exec("BEGIN");
  try {
    seedApplications.forEach((item, index) => {
      const timestamp = new Date(Date.now() - index * 3_600_000).toISOString();
      const { name, category, status, ...metadata } = item;
      insertApplication.run(name, category, status, JSON.stringify(metadata), timestamp, timestamp, defaultWorkspace.id);
    });
    database.exec("COMMIT");
  } catch (error) {
    database.exec("ROLLBACK");
    throw error;
  }
}

const listApplications = database.prepare("SELECT * FROM applications ORDER BY id");
const listApplicationsByWorkspace = database.prepare("SELECT * FROM applications WHERE workspace_id = ? ORDER BY id");
const findApplication = database.prepare("SELECT * FROM applications WHERE id = ?");
const findWorkspace = database.prepare("SELECT * FROM workspaces WHERE id = ?");
const listWorkspaces = database.prepare("SELECT * FROM workspaces ORDER BY id");
const insertWorkspace = database.prepare("INSERT INTO workspaces (name, created_at, updated_at) VALUES (?, ?, ?)");
const updateWorkspace = database.prepare("UPDATE workspaces SET name = ?, updated_at = ? WHERE id = ?");
const insertApplication = database.prepare(`
  INSERT INTO applications (name, category, status, metadata, created_at, updated_at, workspace_id)
  VALUES (?, ?, ?, ?, ?, ?, ?)
`);
const updateApplication = database.prepare(`
  UPDATE applications SET name = ?, category = ?, status = ?, metadata = ?, updated_at = ? WHERE id = ?
`);
const findApplicationById = database.prepare("SELECT id FROM applications WHERE id = ?");
const listRules = database.prepare("SELECT * FROM decision_rules WHERE application_id = ? ORDER BY priority ASC, id ASC");
const listApplicationLetters = database.prepare("SELECT * FROM application_letters WHERE application_id = ? ORDER BY code ASC");
const findApplicationLetter = database.prepare("SELECT * FROM application_letters WHERE application_id = ? AND code = ?");
const findApplicationLetterById = database.prepare("SELECT * FROM application_letters WHERE id = ? AND application_id = ?");
const insertApplicationLetter = database.prepare("INSERT INTO application_letters (application_id, name, code, created_at, updated_at) VALUES (?, ?, ?, ?, ?)");
const countRulesForLetter = database.prepare(`
  SELECT COUNT(*) AS count FROM decision_rules r
  LEFT JOIN decision_rule_versions v ON v.rule_id = r.id AND v.version = r.approved_version
  WHERE r.application_id = ? AND (r.letter_code = ? OR v.letter_code = ?)
`);
const deleteApplicationLetter = database.prepare("DELETE FROM application_letters WHERE id = ? AND application_id = ?");
const findRule = database.prepare("SELECT * FROM decision_rules WHERE id = ?");
const findRuleByUid = database.prepare("SELECT * FROM decision_rules WHERE application_id = ? AND rule_uid = ?");
const listRuleVersions = database.prepare("SELECT * FROM decision_rule_versions WHERE rule_id = ? ORDER BY version DESC");
const findRuleVersion = database.prepare("SELECT * FROM decision_rule_versions WHERE rule_id = ? AND version = ?");
const insertRule = database.prepare(`
  INSERT INTO decision_rules (application_id, variable_name, output_root_path, priority, version, rule_name, letter_code, description, rule_json, created_at, updated_at, rule_uid)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
`);
const updateRule = database.prepare(`
  UPDATE decision_rules SET variable_name = ?, output_root_path = ?, priority = ?, version = ?, rule_name = ?, letter_code = ?, description = ?, rule_json = ?, updated_at = ? WHERE id = ?
`);
const insertRuleVersion = database.prepare(`
  INSERT INTO decision_rule_versions (rule_id, version, variable_name, output_root_path, priority, rule_name, letter_code, description, rule_json, created_at)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
`);
const updateRuleVersion = database.prepare(`
  UPDATE decision_rule_versions SET variable_name = ?, output_root_path = ?, priority = ?, rule_name = ?, letter_code = ?, description = ?, rule_json = ?
  WHERE rule_id = ? AND version = ?
`);
const listInputAdapters = database.prepare("SELECT * FROM input_adapters WHERE application_id = ? ORDER BY id DESC");
const findInputAdapter = database.prepare("SELECT id FROM input_adapters WHERE id = ? AND application_id = ?");
const insertInputAdapter = database.prepare(`
  INSERT INTO input_adapters (application_id, file_name, format, fields_json, records_json, output_root_paths_json, output_root_path_base, created_at)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?)
`);
const deleteInputAdapter = database.prepare("DELETE FROM input_adapters WHERE id = ? AND application_id = ?");
const deleteInputAdapters = database.prepare("DELETE FROM input_adapters WHERE application_id = ?");

function serializeApplicationLetter(row) {
  return {
    id: row.id,
    applicationId: row.application_id,
    name: row.name,
    code: row.code,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function serializeRule(row) {
  return {
    id: row.id,
    applicationId: row.application_id,
    variableName: row.variable_name,
    outputRootPath: row.output_root_path,
    priority: row.priority,
    version: row.version,
    ruleUid: row.rule_uid,
    approvalStatus: row.approved_version === row.version ? "approved" : "draft",
    approvedVersion: row.approved_version,
    active: Boolean(row.is_active),
    ruleName: row.rule_name,
    letterCode: row.letter_code ?? "",
    description: row.description,
    ruleJson: JSON.parse(row.rule_json),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function serializeRuleVersion(row) {
  return {
    version: row.version,
    variableName: row.variable_name,
    outputRootPath: row.output_root_path,
    priority: row.priority,
    ruleName: row.rule_name,
    letterCode: row.letter_code ?? "",
    description: row.description,
    ruleJson: JSON.parse(row.rule_json),
    createdAt: row.created_at,
  };
}

for (const rule of database.prepare("SELECT * FROM decision_rules").all()) {
  if (!findRuleVersion.get(rule.id, rule.version)) {
    insertRuleVersion.run(
      rule.id,
      rule.version,
      rule.variable_name,
      rule.output_root_path,
      rule.priority,
      rule.rule_name,
      rule.letter_code ?? "",
      rule.description,
      rule.rule_json,
      rule.updated_at,
    );
  }
}

function validOutputRootPath(path) {
  return path.length <= 500
    && (!path || /^[A-Za-z_][A-Za-z0-9_:-]*(?:\[\*\])?(?:\.[A-Za-z_][A-Za-z0-9_:-]*(?:\[\*\])?)*$/.test(path))
    && !path.split(".").some((part) => ["__proto__", "prototype", "constructor"].includes(part.replace(/\[\*\]$/, "")));
}

function saveInputAdapter(applicationId, body) {
  const invalid = (message, status = 400) => Object.assign(new Error(message), { status });
  const supportedFormats = new Set(["xml", "delimited", "columnar", "json"]);
  if (!body || typeof body !== "object" || Array.isArray(body)
    || typeof body.fileName !== "string" || !body.fileName.trim() || body.fileName.length > 255 || !supportedFormats.has(body.format)) {
    throw invalid("Provide a file name and a supported input format.");
  }
  const validRows = Array.isArray(body.records) && body.records.length <= 10_000 && body.records.every((record) => record && typeof record === "object" && !Array.isArray(record));
  const validFields = Array.isArray(body.fields) && body.fields.every((field) => {
    const name = typeof field === "string" ? field : field?.name;
    return typeof name === "string" && name.length > 0 && name.length <= 500
      && (typeof field === "string" || typeof field.isArray === "boolean");
  });
  const outputRootPaths = body.format === "xml" ? body.outputRootPaths ?? [] : [];
  const outputRootPathBase = body.format === "xml" ? body.outputRootPathBase ?? "" : "";
  const validOutputRootPaths = Array.isArray(outputRootPaths)
    && outputRootPaths.length <= 5_000
    && outputRootPaths.every((path) => typeof path === "string" && validOutputRootPath(path));
  if (!validOutputRootPaths || typeof outputRootPathBase !== "string" || !validOutputRootPath(outputRootPathBase)) {
    throw invalid("XML root paths must be dot-separated paths of valid element names.");
  }
  if (!Array.isArray(body.fields) || !body.fields.length) throw invalid("The uploaded file did not produce any fields.");
  if (body.fields.length > 500) throw invalid(`The uploaded file produced ${body.fields.length} top-level fields; the limit is 500. Repeated XML elements are stored as array fields and should not count once per item.`, 413);
  if (!validFields) throw invalid("Each field must have a name and a valid array indicator.");
  if (!validRows) throw invalid("The uploaded file must contain up to 10,000 parsed records.");
  const result = insertInputAdapter.run(
    applicationId, body.fileName.trim(), body.format, JSON.stringify(body.fields), JSON.stringify(body.records),
    JSON.stringify(outputRootPaths), outputRootPathBase, new Date().toISOString(),
  );
  return database.prepare("SELECT * FROM input_adapters WHERE id = ?").get(result.lastInsertRowid);
}

function validRulePriority(priority) {
  return typeof priority === "number" && Number.isFinite(priority) && priority >= 1 && priority <= 1000;
}

function ruleLifecycleForSave(body, current = null) {
  if (!Object.hasOwn(body, "approvalStatus") && !Object.hasOwn(body, "active")) return null;
  if (!["draft", "approved"].includes(body.approvalStatus) || typeof body.active !== "boolean") {
    throw Object.assign(new Error("Select a valid approval status and activation state."), { status: 400 });
  }
  if (current && (body.expectedVersion !== current.version || body.expectedApprovedVersion !== current.approved_version
    || body.expectedActive !== Boolean(current.is_active))) {
    throw Object.assign(new Error("The rule or its state changed. Reload it before saving."), { status: 409 });
  }
  if (body.active && body.approvalStatus === "draft" && current?.approved_version == null) {
    throw Object.assign(new Error("Approve a rule version before activating it."), { status: 409 });
  }
  return { approvalStatus: body.approvalStatus, active: body.active };
}

function validLetterCode(code) {
  return /^[A-Z0-9][A-Z0-9_-]{0,31}$/.test(code);
}

const rulePackagesV2 = createRulePackagesV2(database, {
  listRules, findRuleByUid, listRuleVersions, findApplicationLetter,
  insertApplicationLetter, insertRule, updateRule, insertRuleVersion, serializeRule, serializeRuleVersion,
  serializeApplicationLetter, listApplicationLetters, validOutputRootPath, validRulePriority, validLetterCode,
});

function describeInputFields(records) {
  const descriptors = new Map();

  function visit(name, values, insideArray = false) {
    const isArray = insideArray || values.some(Array.isArray);
    const existing = descriptors.get(name);
    descriptors.set(name, { name, isArray: Boolean(existing?.isArray || isArray) });
    const objects = values.flatMap((value) => Array.isArray(value) ? value : [value])
      .filter((value) => value && typeof value === "object" && !Array.isArray(value));
    const childKeys = [...new Set(objects.flatMap((value) => Object.keys(value)))];
    for (const key of childKeys) {
      visit(`${name}${isArray ? "[*]" : ""}.${key}`, objects.map((value) => value[key]), insideArray || isArray);
    }
  }

  const names = [...new Set(records.flatMap((record) => Object.keys(record)))];
  for (const name of names) visit(name, records.map((record) => record[name]));
  return [...descriptors.values()];
}

function serializeInputAdapter(row) {
  const records = JSON.parse(row.records_json);
  return {
    id: row.id,
    applicationId: row.application_id,
    fileName: row.file_name,
    format: row.format,
    fields: describeInputFields(records),
    records,
    outputRootPaths: JSON.parse(row.output_root_paths_json),
    outputRootPathBase: row.output_root_path_base,
    createdAt: row.created_at,
  };
}

function formatUpdated(timestamp) {
  const date = new Date(timestamp);
  const today = new Date();
  if (date.toDateString() === today.toDateString()) {
    return `Today, ${date.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}`;
  }
  const yesterday = new Date(today);
  yesterday.setDate(today.getDate() - 1);
  if (date.toDateString() === yesterday.toDateString()) return "Yesterday";
  return date.toLocaleDateString([], { month: "short", day: "numeric", year: "numeric" });
}

function serialize(row) {
  const metadata = JSON.parse(row.metadata);
  if (metadata.owner === "Connected application") metadata.icon = row.name.slice(0, 2).toUpperCase();
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    name: row.name,
    category: row.category,
    status: row.status,
    ...metadata,
    metadata,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    updated: formatUpdated(row.updated_at),
  };
}

function serializeWorkspace(row) {
  return { id: row.id, name: row.name, createdAt: row.created_at, updatedAt: row.updated_at };
}

function respond(response, status, value) {
  response.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  response.end(JSON.stringify(value));
}

async function readJson(request) {
  let raw = "";
  for await (const chunk of request) {
    raw += chunk;
    if (raw.length > 10_000_000) throw Object.assign(new Error("Request body is too large."), { status: 413 });
  }
  try {
    return JSON.parse(raw || "{}");
  } catch {
    throw Object.assign(new Error("Request body must be valid JSON."), { status: 400 });
  }
}

function validStatus(status) {
  return status === "Active" || status === "Pending";
}

async function handleRequest(request, response) {
  const url = new URL(request.url, "http://localhost");
  if (url.pathname === "/api/health" && request.method === "GET") {
    respond(response, 200, { status: "ok" });
    return;
  }
  if (url.pathname === "/api/import-application" && request.method === "POST") {
    const body = await readJson(request);
    const details = body?.application;
    const name = typeof details?.name === "string" ? details.name.trim() : "";
    const category = typeof details?.category === "string" ? details.category.trim() : "";
    const status = details?.status;
    const workspaceId = body?.workspaceId;
    if (!Number.isSafeInteger(workspaceId) || !findWorkspace.get(workspaceId)
      || !name || name.length > 100 || !category || category.length > 60 || !validStatus(status)
      || (details.metadata !== undefined && (!details.metadata || typeof details.metadata !== "object" || Array.isArray(details.metadata)))) {
      respond(response, 400, { error: "Provide a valid workspace, application name, category, status, and metadata." });
      return;
    }
    let rulePackage = body.package;
    if (rulePackage?.formatVersion === 1 && Array.isArray(rulePackage.rules)) {
      rulePackage = {
        ...rulePackage,
        formatVersion: 2,
        rules: rulePackage.rules.map((rule) => ({
          ruleUid: rule?.ruleUid, version: rule?.version, approvedVersion: rule?.version,
          active: false, createdAt: rule?.createdAt, versions: [rule],
        })),
      };
    }
    if (!rulePackage || typeof rulePackage !== "object" || Array.isArray(rulePackage)) {
      respond(response, 400, { error: "Choose a valid rule package." });
      return;
    }
    const metadata = {
      owner: "Connected application", icon: name.slice(0, 2).toUpperCase(), color: "green", members: 0,
      ...details.metadata,
    };
    if (name !== rulePackage.sourceApplication) metadata.icon = name.slice(0, 2).toUpperCase();
    const timestamp = new Date().toISOString();
    database.exec("BEGIN IMMEDIATE");
    try {
      if (database.prepare("SELECT id FROM applications WHERE name = ?").get(name)) {
        throw Object.assign(new Error("An application with that name already exists."), { status: 409, applicationConflict: true });
      }
      const result = insertApplication.run(name, category, status, JSON.stringify(metadata), timestamp, timestamp, workspaceId);
      const imported = rulePackagesV2.importPackage(result.lastInsertRowid, { ...rulePackage, renames: body.renames ?? {} }, { withinTransaction: true });
      const application = serialize(findApplication.get(result.lastInsertRowid));
      database.exec("COMMIT");
      respond(response, 201, { application, ...imported });
    } catch (error) {
      database.exec("ROLLBACK");
      throw error;
    }
    return;
  }
  const convertRuleRoute = url.pathname.match(/^\/api\/applications\/(\d+)\/convert-rule$/);
  if (convertRuleRoute && request.method === "POST") {
    const application = findApplication.get(Number(convertRuleRoute[1]));
    if (!application) {
      respond(response, 404, { error: "Application not found." });
      return;
    }
    const body = await readJson(request);
    const variableName = typeof body.variableName === "string" ? body.variableName.trim() : "";
    const ruleName = typeof body.ruleName === "string" ? body.ruleName.trim() : "";
    const description = typeof body.description === "string" ? body.description.trim() : "";
    const dateFormat = typeof body.dateFormat === "string" ? body.dateFormat.trim() : "";
    const inputFields = body.inputFields ?? [];
    if (!variableName || variableName.length > 256 || !ruleName || ruleName.length > 256 || !description || description.length > 5_000) {
      respond(response, 400, { error: "Variable name and rule name are required, and the description must be 5,000 characters or fewer." });
      return;
    }
    if (!Array.isArray(inputFields) || inputFields.length > 500 || inputFields.some((field) => typeof field !== "string" || !field.trim() || field.length > 500)) {
      respond(response, 400, { error: "Input fields must be a list of up to 500 field names, each 500 characters or fewer." });
      return;
    }
    if (body.dateFormat != null && typeof body.dateFormat !== "string") {
      respond(response, 400, { error: "Date format must be a string." });
      return;
    }
    if (dateFormat.length > 100) {
      respond(response, 400, { error: "Date format must be 100 characters or fewer." });
      return;
    }
    const ruleJson = await convertRuleWithCopilot({
      applicationName: application.name,
      category: application.category,
      variableName,
      ruleName,
      description,
      dateFormat,
      inputFields,
    });
    respond(response, 200, { ruleJson });
    return;
  }
  const explainRuleErrorRoute = url.pathname.match(/^\/api\/applications\/(\d+)\/explain-rule-error$/);
  if (explainRuleErrorRoute && request.method === "POST") {
    const application = findApplication.get(Number(explainRuleErrorRoute[1]));
    if (!application) {
      respond(response, 404, { error: "Application not found." });
      return;
    }
    const body = await readJson(request);
    const description = typeof body.description === "string" ? body.description.trim() : "";
    const ruleName = typeof body.ruleName === "string" ? body.ruleName.trim() : "";
    const error = typeof body.error === "string" ? body.error.trim() : "";
    const inputFields = body.inputFields ?? [];
    const ruleJson = typeof body.ruleJson === "string"
      ? body.ruleJson.slice(0, 20_000)
      : body.ruleJson && typeof body.ruleJson === "object" && !Array.isArray(body.ruleJson)
        ? body.ruleJson
        : null;
    if (!description || description.length > 5_000 || !error || error.length > 2_000) {
      respond(response, 400, { error: "A rule description and validation error are required; the description must be at most 5,000 characters and the error at most 2,000 characters." });
      return;
    }
    if (typeof body.ruleJson === "string" && body.ruleJson.length > 20_000) {
      respond(response, 400, { error: "Rule JSON must be 20,000 characters or fewer." });
      return;
    }
    if (!Array.isArray(inputFields) || inputFields.length > 500 || inputFields.some((field) => typeof field !== "string" || !field.trim() || field.length > 500)) {
      respond(response, 400, { error: "Input fields must be a list of up to 500 field names, each 500 characters or fewer." });
      return;
    }
    const explanation = await explainRuleError({
      applicationName: application.name,
      ruleName: ruleName.slice(0, 256),
      description,
      ruleJson,
      inputFields,
      error,
    });
    respond(response, 200, { explanation });
    return;
  }
  if (url.pathname === "/api/workspaces" && request.method === "GET") {
    respond(response, 200, listWorkspaces.all().map(serializeWorkspace));
    return;
  }
  if (url.pathname === "/api/workspaces" && request.method === "POST") {
    const body = await readJson(request);
    const name = typeof body.name === "string" ? body.name.trim() : "";
    if (!name || name.length > 100) {
      respond(response, 400, { error: "Workspace name is required and must be 100 characters or fewer." });
      return;
    }
    const timestamp = new Date().toISOString();
    try {
      const result = insertWorkspace.run(name, timestamp, timestamp);
      respond(response, 201, serializeWorkspace(findWorkspace.get(result.lastInsertRowid)));
    } catch (error) {
      if (error.code === "ERR_SQLITE_CONSTRAINT_UNIQUE") {
        respond(response, 409, { error: "A workspace with that name already exists." });
        return;
      }
      throw error;
    }
    return;
  }
  const workspaceRoute = url.pathname.match(/^\/api\/workspaces\/(\d+)$/);
  if (workspaceRoute && request.method === "PATCH") {
    const workspaceId = Number(workspaceRoute[1]);
    if (!findWorkspace.get(workspaceId)) {
      respond(response, 404, { error: "Workspace not found." });
      return;
    }
    const body = await readJson(request);
    const name = typeof body.name === "string" ? body.name.trim() : "";
    if (!name || name.length > 100) {
      respond(response, 400, { error: "Workspace name is required and must be 100 characters or fewer." });
      return;
    }
    try {
      updateWorkspace.run(name, new Date().toISOString(), workspaceId);
      respond(response, 200, serializeWorkspace(findWorkspace.get(workspaceId)));
    } catch (error) {
      if (error.code === "ERR_SQLITE_CONSTRAINT_UNIQUE") {
        respond(response, 409, { error: "A workspace with that name already exists." });
        return;
      }
      throw error;
    }
    return;
  }
  if (url.pathname === "/api/applications" && request.method === "GET") {
    const workspaceId = url.searchParams.get("workspaceId");
    const applications = workspaceId ? listApplicationsByWorkspace.all(Number(workspaceId)) : listApplications.all();
    respond(response, 200, applications.map(serialize));
    return;
  }
  if (url.pathname === "/api/applications" && request.method === "POST") {
    const body = await readJson(request);
    const name = typeof body.name === "string" ? body.name.trim() : "";
    const category = typeof body.category === "string" ? body.category.trim() : "";
    const status = body.status ?? "Active";
    const workspaceId = Number(body.workspaceId ?? defaultWorkspace.id);
    if (!name || name.length > 100 || !category || category.length > 60 || !validStatus(status) || !findWorkspace.get(workspaceId)) {
      respond(response, 400, { error: "Provide a valid workspace, application name, category, and status." });
      return;
    }
    const metadata = {
      owner: typeof body.owner === "string" ? body.owner.trim() : "Connected application",
      icon: name.slice(0, 2).toUpperCase(),
      color: "green",
      members: 0,
      ...(body.metadata && typeof body.metadata === "object" && !Array.isArray(body.metadata) ? body.metadata : {}),
    };
    const timestamp = new Date().toISOString();
    try {
      const result = insertApplication.run(name, category, status, JSON.stringify(metadata), timestamp, timestamp, workspaceId);
      respond(response, 201, serialize(findApplication.get(result.lastInsertRowid)));
    } catch (error) {
      if (error.code === "ERR_SQLITE_CONSTRAINT_UNIQUE") {
        respond(response, 409, { error: "An application with that name already exists." });
        return;
      }
      throw error;
    }
    return;
  }
  const applicationLettersRoute = url.pathname.match(/^\/api\/applications\/(\d+)\/letters$/);
  if (applicationLettersRoute) {
    const applicationId = Number(applicationLettersRoute[1]);
    if (!findApplicationById.get(applicationId)) {
      respond(response, 404, { error: "Application not found." });
      return;
    }
    if (request.method === "GET") {
      respond(response, 200, listApplicationLetters.all(applicationId).map(serializeApplicationLetter));
      return;
    }
    if (request.method === "POST") {
      const body = await readJson(request);
      const name = typeof body.name === "string" ? body.name.trim() : "";
      const code = typeof body.code === "string" ? body.code.trim().toUpperCase() : "";
      if (!name || name.length > 100 || !validLetterCode(code)) {
        respond(response, 400, { error: "Enter a letter name (up to 100 characters) and a code containing 1-32 letters, numbers, underscores, or hyphens." });
        return;
      }
      const timestamp = new Date().toISOString();
      try {
        const result = insertApplicationLetter.run(applicationId, name, code, timestamp, timestamp);
        respond(response, 201, serializeApplicationLetter(findApplicationLetterById.get(result.lastInsertRowid, applicationId)));
      } catch (error) {
        if (error.code === "ERR_SQLITE_CONSTRAINT_UNIQUE") {
          respond(response, 409, { error: "That letter code is already configured for this application." });
          return;
        }
        throw error;
      }
      return;
    }
  }
  const applicationLetterRoute = url.pathname.match(/^\/api\/applications\/(\d+)\/letters\/(\d+)$/);
  if (applicationLetterRoute && request.method === "DELETE") {
    const applicationId = Number(applicationLetterRoute[1]);
    const letterId = Number(applicationLetterRoute[2]);
    const letter = findApplicationLetterById.get(letterId, applicationId);
    if (!letter) {
      respond(response, 404, { error: "Letter code not found." });
      return;
    }
    if (countRulesForLetter.get(applicationId, letter.code, letter.code).count) {
      respond(response, 409, { error: "This letter code is used by rules. Remove the tag from those rules before deleting it." });
      return;
    }
    const result = deleteApplicationLetter.run(letterId, applicationId);
    respond(response, 200, { deleted: result.changes });
    return;
  }
  const rulePackageRoute = url.pathname.match(/^\/api\/applications\/(\d+)\/rule-package$/);
  if (rulePackageRoute) {
    const applicationId = Number(rulePackageRoute[1]);
    const application = findApplication.get(applicationId);
    if (!application) {
      respond(response, 404, { error: "Application not found." });
      return;
    }
    if (request.method === "GET") {
      if (url.searchParams.get("formatVersion") === "2") {
        respond(response, 200, rulePackagesV2.exportPackage(applicationId, application, url.searchParams));
        return;
      }
      const rules = listRules.all(applicationId).filter((rule) => rule.approved_version != null).map((rule) => {
        const version = findRuleVersion.get(rule.id, rule.approved_version);
        if (!version) throw new Error(`Approved version of rule ${rule.id} is missing.`);
        const letter = version.letter_code ? findApplicationLetter.get(applicationId, version.letter_code) : null;
        if (version.letter_code && !letter) throw new Error(`Letter code ${version.letter_code} is missing.`);
        return {
          ruleUid: rule.rule_uid,
          ...serializeRuleVersion(version),
          letter: letter ? { code: letter.code, name: letter.name } : null,
        };
      });
      respond(response, 200, { format: "decision-engine-rules", formatVersion: 1, sourceApplication: application.name, rules });
      return;
    }
    if (request.method === "POST") {
      const body = await readJson(request);
      if (body?.formatVersion === 2) {
        respond(response, 200, rulePackagesV2.importPackage(applicationId, body));
        return;
      }
      if (!body || typeof body !== "object" || Array.isArray(body) || body.format !== "decision-engine-rules" || body.formatVersion !== 1
        || typeof body.sourceApplication !== "string" || !body.sourceApplication.trim() || body.sourceApplication.length > 100
        || !Array.isArray(body.rules) || !body.rules.length || body.rules.length > 1000) {
        respond(response, 400, { error: "Choose a valid, non-empty rule package containing at most 1,000 rules." });
        return;
      }
      const seen = new Set();
      const packageLetters = new Map();
      for (const rule of body.rules) {
        if (!rule || typeof rule !== "object" || typeof rule.ruleUid !== "string"
          || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(rule.ruleUid)
          || seen.has(rule.ruleUid) || typeof rule.variableName !== "string" || !rule.variableName.trim()
          || typeof rule.ruleName !== "string" || !rule.ruleName.trim()
          || typeof rule.description !== "string" || !rule.description.trim()
          || typeof rule.outputRootPath !== "string" || !validOutputRootPath(rule.outputRootPath)
          || !validRulePriority(rule.priority) || typeof rule.letterCode !== "string"
          || !rule.ruleJson || typeof rule.ruleJson !== "object" || Array.isArray(rule.ruleJson)
          || !rule.ruleJson.condition || typeof rule.ruleJson.condition !== "object" || Array.isArray(rule.ruleJson.condition)
          || !rule.ruleJson.action || typeof rule.ruleJson.action !== "object" || Array.isArray(rule.ruleJson.action)
          || (rule.letterCode && (!validLetterCode(rule.letterCode) || !rule.letter || rule.letter.code !== rule.letterCode
            || typeof rule.letter.name !== "string" || !rule.letter.name.trim() || rule.letter.name.length > 100))
          || (!rule.letterCode && rule.letter !== null)) {
          respond(response, 400, { error: "The rule package contains invalid or duplicate rule data." });
          return;
        }
        seen.add(rule.ruleUid);
        if (rule.letterCode) {
          const previousName = packageLetters.get(rule.letterCode);
          const existingLetter = findApplicationLetter.get(applicationId, rule.letterCode);
          if ((previousName && previousName !== rule.letter.name) || (existingLetter && existingLetter.name !== rule.letter.name)) {
            respond(response, 409, { error: `Letter code ${rule.letterCode} has a different name in the target application.` });
            return;
          }
          packageLetters.set(rule.letterCode, rule.letter.name);
        }
      }
      const timestamp = new Date().toISOString();
      database.exec("BEGIN");
      try {
        for (const [code, name] of packageLetters) {
          if (!findApplicationLetter.get(applicationId, code)) insertApplicationLetter.run(applicationId, name, code, timestamp, timestamp);
        }
        for (const rule of body.rules) {
          const current = findRuleByUid.get(applicationId, rule.ruleUid);
          const ruleJson = JSON.stringify(rule.ruleJson);
          let id;
          if (current) {
            const approved = current.approved_version == null ? null : findRuleVersion.get(current.id, current.approved_version);
            if (approved && approved.variable_name === rule.variableName && approved.output_root_path === rule.outputRootPath
              && approved.priority === rule.priority && approved.rule_name === rule.ruleName && approved.letter_code === rule.letterCode
              && approved.description === rule.description && approved.rule_json === ruleJson) continue;
            id = current.id;
            updateRule.run(rule.variableName, rule.outputRootPath, rule.priority, current.version + 1, rule.ruleName, rule.letterCode, rule.description, ruleJson, timestamp, id);
          } else {
            id = insertRule.run(applicationId, rule.variableName, rule.outputRootPath, rule.priority, 1, rule.ruleName, rule.letterCode, rule.description, ruleJson, timestamp, timestamp, rule.ruleUid).lastInsertRowid;
          }
          const imported = findRule.get(id);
          insertRuleVersion.run(id, imported.version, imported.variable_name, imported.output_root_path, imported.priority, imported.rule_name, imported.letter_code, imported.description, imported.rule_json, timestamp);
          database.prepare("UPDATE decision_rules SET approved_version = version WHERE id = ?").run(id);
        }
        database.exec("COMMIT");
      } catch (error) {
        database.exec("ROLLBACK");
        throw error;
      }
      respond(response, 200, { rules: listRules.all(applicationId).map(serializeRule), letters: listApplicationLetters.all(applicationId).map(serializeApplicationLetter) });
      return;
    }
  }
  const ruleStateRoute = url.pathname.match(/^\/api\/rules\/(\d+)\/state$/);
  if (ruleStateRoute && request.method === "PUT") {
    const current = findRule.get(Number(ruleStateRoute[1]));
    if (!current) {
      respond(response, 404, { error: "Rule not found." });
      return;
    }
    const body = await readJson(request);
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      respond(response, 400, { error: "Rule state must be a JSON object." });
      return;
    }
    if (body.version !== current.version) {
      respond(response, 409, { error: "The rule changed. Reload it before changing its state." });
      return;
    }
    if (body.status !== undefined) {
      if (!["draft", "approved"].includes(body.status) || typeof body.active !== "boolean" || body.approve !== undefined
        || !Object.hasOwn(body, "expectedApprovedVersion") || typeof body.expectedActive !== "boolean") {
        respond(response, 400, { error: "Select a valid approval status and activation state." });
        return;
      }
      if (body.expectedApprovedVersion !== current.approved_version || body.expectedActive !== Boolean(current.is_active)) {
        respond(response, 409, { error: "The rule state changed. Reload it before saving." });
        return;
      }
      if (body.active && body.status === "draft" && current.approved_version == null) {
        respond(response, 409, { error: "Approve a rule version before activating it." });
        return;
      }
      const timestamp = new Date().toISOString();
      database.exec("BEGIN");
      try {
        if (body.status === "draft" && current.approved_version === current.version) {
          updateRule.run(current.variable_name, current.output_root_path, current.priority, current.version + 1, current.rule_name, current.letter_code, current.description, current.rule_json, timestamp, current.id);
          const draft = findRule.get(current.id);
          insertRuleVersion.run(draft.id, draft.version, draft.variable_name, draft.output_root_path, draft.priority, draft.rule_name, draft.letter_code, draft.description, draft.rule_json, timestamp);
        }
        database.prepare("UPDATE decision_rules SET approved_version = ?, is_active = ?, updated_at = ? WHERE id = ?")
          .run(body.status === "approved" ? current.version : current.approved_version, Number(body.active), timestamp, current.id);
        database.exec("COMMIT");
      } catch (error) {
        database.exec("ROLLBACK");
        throw error;
      }
    } else if (body.approve === true && body.active === undefined) {
      database.prepare("UPDATE decision_rules SET approved_version = version, updated_at = ? WHERE id = ?").run(new Date().toISOString(), current.id);
    } else if (typeof body.active === "boolean" && body.approve === undefined) {
      if (body.active && current.approved_version == null) {
        respond(response, 409, { error: "Approve a rule version before activating it." });
        return;
      }
      database.prepare("UPDATE decision_rules SET is_active = ?, updated_at = ? WHERE id = ?").run(Number(body.active), new Date().toISOString(), current.id);
    } else {
      respond(response, 400, { error: "Specify either approval or activation." });
      return;
    }
    respond(response, 200, serializeRule(findRule.get(current.id)));
    return;
  }
  const activeRulesRoute = url.pathname.match(/^\/api\/applications\/(\d+)\/active-rules$/);
  if (activeRulesRoute && request.method === "GET") {
    const applicationId = Number(activeRulesRoute[1]);
    if (!findApplicationById.get(applicationId)) {
      respond(response, 404, { error: "Application not found." });
      return;
    }
    const activeRules = listRules.all(applicationId).filter((rule) => rule.is_active && rule.approved_version != null).map((rule) => {
      const version = findRuleVersion.get(rule.id, rule.approved_version);
      if (!version) throw new Error(`Approved version of rule ${rule.id} is missing.`);
      return { id: rule.id, ruleUid: rule.rule_uid, ...serializeRuleVersion(version) };
    });
    activeRules.sort((left, right) => left.priority - right.priority || left.id - right.id);
    respond(response, 200, activeRules);
    return;
  }
  const rulesRoute = url.pathname.match(/^\/api\/applications\/(\d+)\/rules$/);
  if (rulesRoute) {
    const applicationId = Number(rulesRoute[1]);
    if (!findApplicationById.get(applicationId)) {
      respond(response, 404, { error: "Application not found." });
      return;
    }
    if (request.method === "GET") {
      respond(response, 200, listRules.all(applicationId).map(serializeRule));
      return;
    }
    if (request.method === "POST") {
      const body = await readJson(request);
      if (!body || typeof body !== "object" || Array.isArray(body)) {
        respond(response, 400, { error: "Rule must be a JSON object." });
        return;
      }
      const lifecycle = ruleLifecycleForSave(body);
      const variableName = typeof body.variableName === "string" ? body.variableName.trim() : "";
      const outputRootPath = typeof body.outputRootPath === "string" ? body.outputRootPath.trim() : "";
      const ruleName = typeof body.ruleName === "string" ? body.ruleName.trim() : "";
      const letterCode = typeof body.letterCode === "string" ? body.letterCode.trim().toUpperCase() : "";
      const description = typeof body.description === "string" ? body.description.trim() : "";
      const priority = body.priority;
      if (!validOutputRootPath(outputRootPath)) {
        respond(response, 400, { error: "XML root path must be a dot-separated path of valid element names." });
        return;
      }
      if (!validRulePriority(priority)) {
        respond(response, 400, { error: "Rule priority must be a number from 1 (highest) to 1000 (lowest)." });
        return;
      }
      if (letterCode && !findApplicationLetter.get(applicationId, letterCode)) {
        respond(response, 400, { error: "Choose a configured letter code for this application." });
        return;
      }
      if (!variableName || !ruleName || !description || !body.ruleJson || typeof body.ruleJson !== "object" || Array.isArray(body.ruleJson)) {
        respond(response, 400, { error: "Variable name, rule name, description, and a JSON object are required." });
        return;
      }
      const timestamp = new Date().toISOString();
      database.exec("BEGIN");
      try {
        const result = insertRule.run(applicationId, variableName, outputRootPath, priority, 1, ruleName, letterCode, description, JSON.stringify(body.ruleJson), timestamp, timestamp, randomUUID());
        let rule = findRule.get(result.lastInsertRowid);
        insertRuleVersion.run(rule.id, rule.version, rule.variable_name, rule.output_root_path, rule.priority, rule.rule_name, rule.letter_code, rule.description, rule.rule_json, timestamp);
        if (lifecycle) {
          database.prepare("UPDATE decision_rules SET approved_version = ?, is_active = ? WHERE id = ?")
            .run(lifecycle.approvalStatus === "approved" ? rule.version : null, Number(lifecycle.active), rule.id);
          rule = findRule.get(rule.id);
        }
        database.exec("COMMIT");
        respond(response, 201, serializeRule(rule));
      } catch (error) {
        database.exec("ROLLBACK");
        throw error;
      }
      return;
    }
  }
  const ruleVersionsRoute = url.pathname.match(/^\/api\/rules\/(\d+)\/versions$/);
  if (ruleVersionsRoute && request.method === "GET") {
    const ruleId = Number(ruleVersionsRoute[1]);
    if (!findRule.get(ruleId)) {
      respond(response, 404, { error: "Rule not found." });
      return;
    }
    respond(response, 200, listRuleVersions.all(ruleId).map(serializeRuleVersion));
    return;
  }
  const createDraftRoute = url.pathname.match(/^\/api\/rules\/(\d+)\/versions\/(\d+)\/draft$/);
  if (createDraftRoute && request.method === "POST") {
    const ruleId = Number(createDraftRoute[1]);
    const body = await readJson(request);
    const current = findRule.get(ruleId);
    if (!current) {
      respond(response, 404, { error: "Rule not found." });
      return;
    }
    if (!body || body.expectedVersion !== current.version || body.expectedUpdatedAt !== current.updated_at
      || body.expectedApprovedVersion !== current.approved_version || body.expectedActive !== Boolean(current.is_active)) {
      respond(response, 409, { error: "The rule changed. Reload it before creating a draft." });
      return;
    }
    const source = findRuleVersion.get(ruleId, Number(createDraftRoute[2]));
    if (!source) {
      respond(response, 404, { error: "Rule version not found." });
      return;
    }
    if (source.letter_code && !findApplicationLetter.get(current.application_id, source.letter_code)) {
      respond(response, 409, { error: "The selected version uses a letter code that is no longer configured." });
      return;
    }
    const timestamp = new Date().toISOString();
    database.exec("BEGIN");
    try {
      updateRule.run(source.variable_name, source.output_root_path, source.priority, current.version + 1, source.rule_name, source.letter_code, source.description, source.rule_json, timestamp, ruleId);
      const draft = findRule.get(ruleId);
      insertRuleVersion.run(draft.id, draft.version, draft.variable_name, draft.output_root_path, draft.priority, draft.rule_name, draft.letter_code, draft.description, draft.rule_json, timestamp);
      database.exec("COMMIT");
      respond(response, 201, serializeRule(draft));
    } catch (error) {
      database.exec("ROLLBACK");
      throw error;
    }
    return;
  }
  const restoreRuleVersionRoute = url.pathname.match(/^\/api\/rules\/(\d+)\/versions\/(\d+)\/restore$/);
  if (restoreRuleVersionRoute && request.method === "POST") {
    const ruleId = Number(restoreRuleVersionRoute[1]);
    const current = findRule.get(ruleId);
    if (!current) {
      respond(response, 404, { error: "Rule not found." });
      return;
    }
    const previous = findRuleVersion.get(ruleId, Number(restoreRuleVersionRoute[2]));
    if (!previous) {
      respond(response, 404, { error: "Rule version not found." });
      return;
    }
    const timestamp = new Date().toISOString();
    const version = current.version + 1;
    database.exec("BEGIN");
    try {
      updateRule.run(previous.variable_name, previous.output_root_path, previous.priority, version, previous.rule_name, previous.letter_code ?? "", previous.description, previous.rule_json, timestamp, ruleId);
      const restored = findRule.get(ruleId);
      insertRuleVersion.run(restored.id, restored.version, restored.variable_name, restored.output_root_path, restored.priority, restored.rule_name, restored.letter_code, restored.description, restored.rule_json, timestamp);
      database.exec("COMMIT");
      respond(response, 200, serializeRule(restored));
    } catch (error) {
      database.exec("ROLLBACK");
      throw error;
    }
    return;
  }
  const ruleRoute = url.pathname.match(/^\/api\/rules\/(\d+)$/);
  if (ruleRoute && request.method === "PUT") {
    const ruleId = Number(ruleRoute[1]);
    const body = await readJson(request);
    const current = findRule.get(ruleId);
    if (!current) {
      respond(response, 404, { error: "Rule not found." });
      return;
    }
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      respond(response, 400, { error: "Rule must be a JSON object." });
      return;
    }
    const lifecycle = ruleLifecycleForSave(body, current);
    if (body.saveDraft !== undefined && body.saveDraft !== true) {
      respond(response, 400, { error: "Invalid draft save request." });
      return;
    }
    if (body.saveDraft && (!lifecycle || current.approved_version === current.version || body.expectedUpdatedAt !== current.updated_at)) {
      respond(response, 409, { error: "This draft changed or is already approved. Reload it before saving." });
      return;
    }
    const variableName = typeof body.variableName === "string" ? body.variableName.trim() : "";
    const outputRootPath = typeof body.outputRootPath === "string" ? body.outputRootPath.trim() : "";
    const ruleName = typeof body.ruleName === "string" ? body.ruleName.trim() : "";
    const letterCode = typeof body.letterCode === "string" ? body.letterCode.trim().toUpperCase() : "";
    const description = typeof body.description === "string" ? body.description.trim() : "";
    const priority = body.priority;
    if (!validOutputRootPath(outputRootPath)) {
      respond(response, 400, { error: "XML root path must be a dot-separated path of valid element names." });
      return;
    }
    if (!validRulePriority(priority)) {
      respond(response, 400, { error: "Rule priority must be a number from 1 (highest) to 1000 (lowest)." });
      return;
    }
    if (letterCode && !findApplicationLetter.get(current.application_id, letterCode)) {
      respond(response, 400, { error: "Choose a configured letter code for this application." });
      return;
    }
    if (!variableName || !ruleName || !description || !body.ruleJson || typeof body.ruleJson !== "object" || Array.isArray(body.ruleJson)) {
      respond(response, 400, { error: "Variable name, rule name, description, and a JSON object are required." });
      return;
    }
    const timestamp = body.saveDraft
      ? new Date(Math.max(Date.now(), Date.parse(current.updated_at) + 1)).toISOString()
      : new Date().toISOString();
    const version = body.saveDraft ? current.version : current.version + 1;
    database.exec("BEGIN");
    try {
      updateRule.run(variableName, outputRootPath, priority, version, ruleName, letterCode, description, JSON.stringify(body.ruleJson), timestamp, ruleId);
      let updated = findRule.get(ruleId);
      if (body.saveDraft) {
        updateRuleVersion.run(updated.variable_name, updated.output_root_path, updated.priority, updated.rule_name, updated.letter_code, updated.description, updated.rule_json, updated.id, updated.version);
      } else {
        insertRuleVersion.run(updated.id, updated.version, updated.variable_name, updated.output_root_path, updated.priority, updated.rule_name, updated.letter_code, updated.description, updated.rule_json, timestamp);
      }
      if (lifecycle) {
        database.prepare("UPDATE decision_rules SET approved_version = ?, is_active = ? WHERE id = ?")
          .run(lifecycle.approvalStatus === "approved" ? version : current.approved_version, Number(lifecycle.active), ruleId);
        updated = findRule.get(ruleId);
      }
      database.exec("COMMIT");
      respond(response, 200, serializeRule(updated));
    } catch (error) {
      database.exec("ROLLBACK");
      throw error;
    }
    return;
  }
  const inputSourcesRoute = url.pathname.match(/^\/api\/applications\/(\d+)\/input-sources$/);
  if (inputSourcesRoute) {
    const applicationId = Number(inputSourcesRoute[1]);
    if (!findApplicationById.get(applicationId)) {
      respond(response, 404, { error: "Application not found." });
      return;
    }
    if (request.method === "GET") {
      respond(response, 200, inputSources.get(applicationId));
      return;
    }
    if (request.method === "POST") {
      respond(response, 201, await inputSources.add(applicationId, await readJson(request)));
      return;
    }
  }
  const primaryInputRoute = url.pathname.match(/^\/api\/applications\/(\d+)\/primary-input$/);
  if (primaryInputRoute && request.method === "PUT") {
    const applicationId = Number(primaryInputRoute[1]);
    if (!findApplicationById.get(applicationId)) {
      respond(response, 404, { error: "Application not found." });
      return;
    }
    const body = await readJson(request);
    if (!body || (!Object.hasOwn(body, "adapterId") && !Object.hasOwn(body, "sample"))) {
      respond(response, 400, { error: "Choose a primary input sample." });
      return;
    }
    if (Object.hasOwn(body, "sample") && !Object.hasOwn(body, "type")) {
      respond(response, 400, { error: "Choose a primary adapter type." });
      return;
    }
    const settings = Object.hasOwn(body, "type") ? { type: body.type, hotDirectory: body.hotDirectory } : undefined;
    let uploadedSample;
    database.exec("BEGIN");
    try {
      uploadedSample = body.sample === undefined ? null : saveInputAdapter(applicationId, body.sample);
      inputSources.setPrimary(applicationId, uploadedSample?.id ?? body.adapterId, settings);
      database.exec("COMMIT");
    } catch (error) {
      database.exec("ROLLBACK");
      throw error;
    }
    respond(response, 200, { ...inputSources.get(applicationId), ...(uploadedSample ? { sample: serializeInputAdapter(uploadedSample) } : {}) });
    return;
  }
  const secondaryInputRoute = url.pathname.match(/^\/api\/applications\/(\d+)\/input-sources\/(\d+)$/);
  if (secondaryInputRoute && ["PUT", "DELETE"].includes(request.method)) {
    const applicationId = Number(secondaryInputRoute[1]);
    const id = Number(secondaryInputRoute[2]);
    if (!findApplicationById.get(applicationId)) {
      respond(response, 404, { error: "Application not found." });
      return;
    }
    if (request.method === "PUT") {
      respond(response, 200, await inputSources.update(applicationId, id, await readJson(request)));
    } else {
      inputSources.remove(applicationId, id);
      respond(response, 200, { deleted: 1 });
    }
    return;
  }
  const inputAdaptersRoute = url.pathname.match(/^\/api\/applications\/(\d+)\/input-adapters$/);
  if (inputAdaptersRoute) {
    const applicationId = Number(inputAdaptersRoute[1]);
    if (!findApplicationById.get(applicationId)) {
      respond(response, 404, { error: "Application not found." });
      return;
    }
    if (request.method === "GET") {
      respond(response, 200, listInputAdapters.all(applicationId).map(serializeInputAdapter));
      return;
    }
    if (request.method === "DELETE") {
      const selectedPrimary = inputSources.get(applicationId).primaryAdapterId;
      if (selectedPrimary != null) inputSources.assertCanRemoveAdapter(applicationId, selectedPrimary);
      const result = deleteInputAdapters.run(applicationId);
      respond(response, 200, { deleted: result.changes });
      return;
    }
    if (request.method === "POST") {
      const body = await readJson(request);
      const adapter = saveInputAdapter(applicationId, body);
      respond(response, 201, serializeInputAdapter(adapter));
      return;
    }
  }
  const specificInputAdapterRoute = url.pathname.match(/^\/api\/applications\/(\d+)\/input-adapters\/(\d+)$/);
  if (specificInputAdapterRoute && request.method === "DELETE") {
    const applicationId = Number(specificInputAdapterRoute[1]);
    const adapterId = Number(specificInputAdapterRoute[2]);
    if (!findApplicationById.get(applicationId)) {
      respond(response, 404, { error: "Application not found." });
      return;
    }
    if (!findInputAdapter.get(adapterId, applicationId)) {
      respond(response, 404, { error: "Input adapter not found." });
      return;
    }
    inputSources.assertCanRemoveAdapter(applicationId, adapterId);
    deleteInputAdapter.run(adapterId, applicationId);
    respond(response, 200, { deleted: 1 });
    return;
  }
  const applicationRoute = url.pathname.match(/^\/api\/applications\/(\d+)$/);
  if (applicationRoute && request.method === "PATCH") {
    const body = await readJson(request);
    const current = findApplication.get(Number(applicationRoute[1]));
    if (!current) {
      respond(response, 404, { error: "Application not found." });
      return;
    }
    const name = body.name === undefined ? current.name : typeof body.name === "string" ? body.name.trim() : "";
    const category = body.category ?? current.category;
    const status = body.status ?? current.status;
    if (!name || name.length > 100 || typeof category !== "string" || !category.trim() || category.length > 60 || !validStatus(status)) {
      respond(response, 400, { error: "Provide a valid application name, category, and status." });
      return;
    }
    const currentMetadata = JSON.parse(current.metadata);
    const metadata = body.metadata && typeof body.metadata === "object" && !Array.isArray(body.metadata)
      ? { ...currentMetadata, ...body.metadata }
      : currentMetadata;
    if (name !== current.name) metadata.icon = name.slice(0, 2).toUpperCase();
    try {
      updateApplication.run(name, category.trim(), status, JSON.stringify(metadata), new Date().toISOString(), current.id);
      respond(response, 200, serialize(findApplication.get(current.id)));
    } catch (error) {
      if (error.code === "ERR_SQLITE_CONSTRAINT_UNIQUE") {
        respond(response, 409, { error: "An application with that name already exists." });
        return;
      }
      throw error;
    }
    return;
  }
  respond(response, 404, { error: "Route not found." });
}

const server = createServer((request, response) => {
  handleRequest(request, response).catch((error) => {
    respond(response, error.status ?? 500, {
      error: error.status ? error.message : "Internal server error.",
      ...(error.conflicts ? { conflicts: error.conflicts } : {}),
      ...(error.applicationConflict ? { applicationConflict: true } : {}),
    });
    if (!error.status) console.error(error);
  });
});

const port = Number(process.env.API_PORT || 3001);
server.listen(port, "0.0.0.0", () => console.log(`Applications API listening on ${port}; database: ${databasePath}`));
function shutdown() {
  server.close(() => {
    Promise.all([inputSources.stop(), stopCopilot().catch((error) => console.error(error))])
      .catch((error) => console.error(error)).finally(() => database.close());
  });
}
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);