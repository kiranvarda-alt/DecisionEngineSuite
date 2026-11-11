import { createServer } from "node:http";
import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { convertRuleWithCopilot, explainRuleError, stopCopilot } from "./copilot.js";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const databasePath = join(root, "data", "applications.sqlite");
mkdirSync(dirname(databasePath), { recursive: true });
const database = new DatabaseSync(databasePath);
database.exec("PRAGMA foreign_keys = ON");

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
    rule_name TEXT NOT NULL,
    description TEXT NOT NULL,
    rule_json TEXT NOT NULL CHECK (json_valid(rule_json)),
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS input_adapters (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    application_id INTEGER NOT NULL REFERENCES applications(id) ON DELETE CASCADE,
    file_name TEXT NOT NULL,
    format TEXT NOT NULL CHECK (format IN ('xml', 'delimited', 'columnar', 'json')),
    fields_json TEXT NOT NULL CHECK (json_valid(fields_json)),
    records_json TEXT NOT NULL CHECK (json_valid(records_json)),
    created_at TEXT NOT NULL
  );
`);
const ruleColumns = database.prepare("PRAGMA table_info(decision_rules)").all();
if (!ruleColumns.some((column) => column.name === "output_root_path")) {
  database.exec("ALTER TABLE decision_rules ADD COLUMN output_root_path TEXT NOT NULL DEFAULT ''");
}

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
const listRules = database.prepare("SELECT * FROM decision_rules WHERE application_id = ? ORDER BY updated_at DESC, id DESC");
const findRule = database.prepare("SELECT * FROM decision_rules WHERE id = ?");
const insertRule = database.prepare(`
  INSERT INTO decision_rules (application_id, variable_name, output_root_path, rule_name, description, rule_json, created_at, updated_at)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?)
`);
const updateRule = database.prepare(`
  UPDATE decision_rules SET variable_name = ?, output_root_path = ?, rule_name = ?, description = ?, rule_json = ?, updated_at = ? WHERE id = ?
`);
const listInputAdapters = database.prepare("SELECT * FROM input_adapters WHERE application_id = ? ORDER BY id DESC");
const findInputAdapter = database.prepare("SELECT id FROM input_adapters WHERE id = ? AND application_id = ?");
const insertInputAdapter = database.prepare(`
  INSERT INTO input_adapters (application_id, file_name, format, fields_json, records_json, created_at)
  VALUES (?, ?, ?, ?, ?, ?)
`);
const deleteInputAdapter = database.prepare("DELETE FROM input_adapters WHERE id = ? AND application_id = ?");
const deleteInputAdapters = database.prepare("DELETE FROM input_adapters WHERE application_id = ?");

function serializeRule(row) {
  return {
    id: row.id,
    applicationId: row.application_id,
    variableName: row.variable_name,
    outputRootPath: row.output_root_path,
    ruleName: row.rule_name,
    description: row.description,
    ruleJson: JSON.parse(row.rule_json),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function validOutputRootPath(path) {
  return path.length <= 500
    && (!path || /^[A-Za-z_][A-Za-z0-9_:-]*(?:\[\*\])?(?:\.[A-Za-z_][A-Za-z0-9_:-]*(?:\[\*\])?)*$/.test(path))
    && !path.split(".").some((part) => ["__proto__", "prototype", "constructor"].includes(part.replace(/\[\*\]$/, "")));
}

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
    const inputFields = body.inputFields ?? [];
    if (!variableName || variableName.length > 256 || !ruleName || ruleName.length > 256 || !description || description.length > 5_000) {
      respond(response, 400, { error: "Variable name and rule name are required, and the description must be 5,000 characters or fewer." });
      return;
    }
    if (!Array.isArray(inputFields) || inputFields.length > 500 || inputFields.some((field) => typeof field !== "string" || !field.trim() || field.length > 500)) {
      respond(response, 400, { error: "Input fields must be a list of up to 500 field names, each 500 characters or fewer." });
      return;
    }
    const ruleJson = await convertRuleWithCopilot({
      applicationName: application.name,
      category: application.category,
      variableName,
      ruleName,
      description,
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
      const variableName = typeof body.variableName === "string" ? body.variableName.trim() : "";
      const outputRootPath = typeof body.outputRootPath === "string" ? body.outputRootPath.trim() : "";
      const ruleName = typeof body.ruleName === "string" ? body.ruleName.trim() : "";
      const description = typeof body.description === "string" ? body.description.trim() : "";
      if (!validOutputRootPath(outputRootPath)) {
        respond(response, 400, { error: "XML root path must be a dot-separated path of valid element names." });
        return;
      }
      if (!variableName || !ruleName || !description || !body.ruleJson || typeof body.ruleJson !== "object" || Array.isArray(body.ruleJson)) {
        respond(response, 400, { error: "Variable name, rule name, description, and a JSON object are required." });
        return;
      }
      const timestamp = new Date().toISOString();
      const result = insertRule.run(applicationId, variableName, outputRootPath, ruleName, description, JSON.stringify(body.ruleJson), timestamp, timestamp);
      respond(response, 201, serializeRule(findRule.get(result.lastInsertRowid)));
      return;
    }
  }
  const ruleRoute = url.pathname.match(/^\/api\/rules\/(\d+)$/);
  if (ruleRoute && request.method === "PUT") {
    const ruleId = Number(ruleRoute[1]);
    const current = findRule.get(ruleId);
    if (!current) {
      respond(response, 404, { error: "Rule not found." });
      return;
    }
    const body = await readJson(request);
    const variableName = typeof body.variableName === "string" ? body.variableName.trim() : "";
    const outputRootPath = typeof body.outputRootPath === "string" ? body.outputRootPath.trim() : "";
    const ruleName = typeof body.ruleName === "string" ? body.ruleName.trim() : "";
    const description = typeof body.description === "string" ? body.description.trim() : "";
    if (!validOutputRootPath(outputRootPath)) {
      respond(response, 400, { error: "XML root path must be a dot-separated path of valid element names." });
      return;
    }
    if (!variableName || !ruleName || !description || !body.ruleJson || typeof body.ruleJson !== "object" || Array.isArray(body.ruleJson)) {
      respond(response, 400, { error: "Variable name, rule name, description, and a JSON object are required." });
      return;
    }
    updateRule.run(variableName, outputRootPath, ruleName, description, JSON.stringify(body.ruleJson), new Date().toISOString(), ruleId);
    respond(response, 200, serializeRule(findRule.get(ruleId)));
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
      const result = deleteInputAdapters.run(applicationId);
      respond(response, 200, { deleted: result.changes });
      return;
    }
    if (request.method === "POST") {
      const body = await readJson(request);
      const supportedFormats = new Set(["xml", "delimited", "columnar", "json"]);
      const validRows = Array.isArray(body.records) && body.records.length <= 10_000 && body.records.every((record) => record && typeof record === "object" && !Array.isArray(record));
      const validFields = Array.isArray(body.fields) && body.fields.every((field) => {
        const name = typeof field === "string" ? field : field?.name;
        return typeof name === "string" && name.length > 0 && name.length <= 500
          && (typeof field === "string" || typeof field.isArray === "boolean");
      });
      if (typeof body.fileName !== "string" || !body.fileName.trim() || body.fileName.length > 255 || !supportedFormats.has(body.format)) {
        respond(response, 400, { error: "Provide a file name and a supported input format." });
        return;
      }
      if (!Array.isArray(body.fields) || !body.fields.length) {
        respond(response, 400, { error: "The uploaded file did not produce any fields." });
        return;
      }
      if (body.fields.length > 500) {
        respond(response, 413, { error: `The uploaded file produced ${body.fields.length} top-level fields; the limit is 500. Repeated XML elements are stored as array fields and should not count once per item.` });
        return;
      }
      if (!validFields) {
        respond(response, 400, { error: "Each field must have a name and a valid array indicator." });
        return;
      }
      if (!validRows) {
        respond(response, 400, { error: "The uploaded file must contain up to 10,000 parsed records." });
        return;
      }
      const timestamp = new Date().toISOString();
      const result = insertInputAdapter.run(applicationId, body.fileName.trim(), body.format, JSON.stringify(body.fields), JSON.stringify(body.records), timestamp);
      const adapter = database.prepare("SELECT * FROM input_adapters WHERE id = ?").get(result.lastInsertRowid);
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
    respond(response, error.status ?? 500, { error: error.status ? error.message : "Internal server error." });
    if (!error.status) console.error(error);
  });
});

const port = Number(process.env.API_PORT || 3001);
server.listen(port, "0.0.0.0", () => console.log(`Applications API listening on ${port}; database: ${databasePath}`));
function shutdown() {
  server.close(() => {
    stopCopilot().catch((error) => console.error(error)).finally(() => database.close());
  });
}
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);