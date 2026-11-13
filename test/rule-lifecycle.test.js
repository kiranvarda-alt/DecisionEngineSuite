import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:net";
import { DatabaseSync } from "node:sqlite";
import { once } from "node:events";

async function unusedPort() {
  const server = createServer();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  return port;
}

async function startApi(databasePath) {
  const port = await unusedPort();
  const child = spawn(process.execPath, ["server/index.js"], {
    env: { ...process.env, API_PORT: String(port), DATABASE_PATH: databasePath },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  child.stdout.on("data", (chunk) => { output += chunk; });
  child.stderr.on("data", (chunk) => { output += chunk; });
  const base = `http://127.0.0.1:${port}`;
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (child.exitCode !== null) throw new Error(`API exited: ${output}`);
    try {
      if ((await fetch(`${base}/api/health`)).ok) return { child, base };
    } catch (error) {
      if (error.cause?.code !== "ECONNREFUSED") throw error;
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  child.kill("SIGTERM");
  throw new Error(`API did not start: ${output}`);
}

async function request(base, path, method = "GET", body) {
  const response = await fetch(`${base}${path}`, {
    method,
    ...(body === undefined ? {} : { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }),
  });
  return { status: response.status, body: await response.json() };
}

test("rule approval, regional activation, and package promotion preserve approved versions", async () => {
  const dir = mkdtempSync(join(tmpdir(), "decision-rules-test-"));
  const sourcePath = join(dir, "source.sqlite");
  const legacy = new DatabaseSync(sourcePath);
  legacy.exec(`
    CREATE TABLE decision_rules (
      id INTEGER PRIMARY KEY AUTOINCREMENT, application_id INTEGER NOT NULL,
      variable_name TEXT NOT NULL, output_root_path TEXT NOT NULL DEFAULT '',
      priority REAL NOT NULL DEFAULT 1000, version INTEGER NOT NULL DEFAULT 1,
      rule_name TEXT NOT NULL, letter_code TEXT NOT NULL DEFAULT '', description TEXT NOT NULL,
      rule_json TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
    );
    INSERT INTO decision_rules VALUES (1, 1, 'result', '', 1, 1, 'Original', '', 'Description',
      '{"condition":{},"action":{}}', '2026-01-01', '2026-01-01');
  `);
  legacy.close();
  const servers = [];
  try {
    const source = await startApi(sourcePath);
    servers.push(source);
    const target = await startApi(join(dir, "target.sqlite"));
    servers.push(target);
    const rulesPath = "/api/applications/1/rules";
    const packagePath = "/api/applications/1/rule-package";
    let rule = (await request(source.base, rulesPath)).body[0];
    assert.equal(rule.approvalStatus, "draft");
    assert.equal(rule.active, false);
    assert.deepEqual((await request(source.base, packagePath)).body.rules, []);
    assert.equal((await request(source.base, "/api/rules/1/state", "PUT", { version: 1, active: true })).status, 409);
    assert.equal((await request(source.base, "/api/rules/1/state", "PUT", { version: 1, status: "draft", active: true, expectedApprovedVersion: null, expectedActive: false })).status, 409);

    rule = (await request(source.base, "/api/rules/1/state", "PUT", {
      version: 1, status: "approved", active: true, expectedApprovedVersion: null, expectedActive: false,
    })).body;
    assert.equal(rule.approvalStatus, "approved");
    assert.equal(rule.active, true);
    assert.equal((await request(source.base, "/api/rules/1/state", "PUT", { version: 0, approve: true })).status, 409);

    const edit = { variableName: "result", outputRootPath: "", priority: 2, ruleName: "Edited", letterCode: "", description: "Updated", ruleJson: { condition: {}, action: {} } };
    rule = (await request(source.base, "/api/rules/1", "PUT", edit)).body;
    assert.equal(rule.approvalStatus, "draft");
    assert.equal(rule.approvedVersion, 1);
    assert.equal(rule.active, true);
    assert.equal((await request(source.base, "/api/applications/1/active-rules")).body[0].ruleName, "Original");
    let exported = (await request(source.base, packagePath)).body;
    assert.equal(exported.rules[0].ruleName, "Original");
    assert.equal((await request(target.base, packagePath, "POST", exported)).status, 200);
    let targetRule = (await request(target.base, rulesPath)).body[0];
    assert.equal(targetRule.active, false);
    assert.equal(targetRule.approvalStatus, "approved");
    await request(target.base, `/api/rules/${targetRule.id}/state`, "PUT", { version: targetRule.version, active: true });

    assert.equal((await request(source.base, "/api/applications/1/letters", "POST", { name: "Leave", code: "LEAVE" })).status, 201);
    rule = (await request(source.base, "/api/rules/1", "PUT", { ...edit, letterCode: "LEAVE" })).body;
    await request(source.base, "/api/rules/1/state", "PUT", { version: rule.version, approve: true });
    exported = (await request(source.base, packagePath)).body;
    assert.equal(exported.rules[0].letter.name, "Leave");
    assert.equal((await request(target.base, packagePath, "POST", exported)).status, 200);
    targetRule = (await request(target.base, rulesPath)).body[0];
    assert.equal(targetRule.ruleName, "Edited");
    assert.equal(targetRule.active, true);
    assert.equal(targetRule.letterCode, "LEAVE");
    assert.equal((await request(target.base, "/api/applications/1/letters")).body[0].name, "Leave");
    const version = targetRule.version;
    await request(target.base, packagePath, "POST", exported);
    assert.equal((await request(target.base, rulesPath)).body[0].version, version);

    const invalid = structuredClone(exported);
    invalid.rules.push({ ...invalid.rules[0], priority: 1001 });
    assert.equal((await request(target.base, packagePath, "POST", invalid)).status, 400);
    assert.equal((await request(target.base, rulesPath)).body[0].version, version);
    const conflicting = structuredClone(exported);
    conflicting.rules[0].letter.name = "Different letter";
    assert.equal((await request(target.base, packagePath, "POST", conflicting)).status, 409);
    assert.equal((await request(target.base, rulesPath)).body[0].version, version);

    targetRule = (await request(target.base, `/api/rules/${targetRule.id}/state`, "PUT", {
      version, status: "draft", active: true, expectedApprovedVersion: version, expectedActive: true,
    })).body;
    assert.equal(targetRule.version, version + 1);
    assert.equal(targetRule.approvalStatus, "draft");
    assert.equal(targetRule.approvedVersion, version);
    assert.equal((await request(target.base, "/api/applications/1/active-rules")).body[0].version, version);
    assert.equal((await request(target.base, `/api/rules/${targetRule.id}/state`, "PUT", {
      version: targetRule.version, status: "approved", active: false, expectedApprovedVersion: version, expectedActive: false,
    })).status, 409);
    targetRule = (await request(target.base, `/api/rules/${targetRule.id}/state`, "PUT", {
      version: targetRule.version, status: "approved", active: false, expectedApprovedVersion: version, expectedActive: true,
    })).body;
    assert.equal(targetRule.approvalStatus, "approved");
    assert.equal(targetRule.active, false);
    assert.deepEqual((await request(target.base, "/api/applications/1/active-rules")).body, []);

    rule = (await request(source.base, "/api/rules/1", "PUT", edit)).body;
    const letter = (await request(source.base, "/api/applications/1/letters")).body[0];
    assert.equal((await request(source.base, `/api/applications/1/letters/${letter.id}`, "DELETE")).status, 409);
    assert.equal((await request(source.base, "/api/applications/1/active-rules")).body[0].letterCode, "LEAVE");
    await request(source.base, "/api/rules/1/state", "PUT", { version: rule.version, active: false });
    assert.deepEqual((await request(source.base, "/api/applications/1/active-rules")).body, []);
    assert.equal((await request(source.base, "/api/rules/1/versions/1/restore", "POST")).body.approvalStatus, "draft");
    assert.equal((await request(source.base, packagePath, "POST", null)).status, 400);

    const newRule = { ...edit, ruleName: "Combined save", approvalStatus: "approved", active: true };
    const created = await request(source.base, rulesPath, "POST", newRule);
    assert.equal(created.status, 201);
    assert.equal(created.body.approvalStatus, "approved");
    assert.equal(created.body.active, true);
    assert.equal((await request(source.base, rulesPath, "POST", { ...newRule, approvalStatus: "draft" })).status, 409);

    const updatePath = `/api/rules/${created.body.id}`;
    const update = {
      ...newRule, ruleName: "Draft edit", approvalStatus: "draft",
      expectedVersion: created.body.version, expectedApprovedVersion: created.body.approvedVersion, expectedActive: true,
    };
    const draft = await request(source.base, updatePath, "PUT", update);
    assert.equal(draft.status, 200);
    assert.equal(draft.body.approvalStatus, "draft");
    assert.equal(draft.body.active, true);
    assert.equal(draft.body.approvedVersion, created.body.version);
    assert.equal((await request(source.base, "/api/applications/1/active-rules")).body.find((item) => item.id === created.body.id).ruleName, "Combined save");
    assert.equal((await request(source.base, updatePath, "PUT", update)).status, 409);
    const approved = await request(source.base, updatePath, "PUT", {
      ...update, approvalStatus: "approved", active: false, expectedVersion: draft.body.version,
      expectedApprovedVersion: draft.body.approvedVersion, expectedActive: draft.body.active,
    });
    assert.equal(approved.status, 200);
    assert.equal(approved.body.approvalStatus, "approved");
    assert.equal(approved.body.active, false);
    assert.equal(approved.body.approvedVersion, approved.body.version);

    const draftResponse = await request(source.base, `${updatePath}/versions/1/draft`, "POST", {
      expectedVersion: approved.body.version, expectedUpdatedAt: approved.body.updatedAt,
      expectedApprovedVersion: approved.body.approvedVersion, expectedActive: approved.body.active,
    });
    assert.equal(draftResponse.status, 201);
    assert.equal(draftResponse.body.version, approved.body.version + 1);
    assert.equal(draftResponse.body.ruleName, "Combined save");
    assert.equal(draftResponse.body.approvalStatus, "draft");
    assert.equal(draftResponse.body.approvedVersion, approved.body.version);
    assert.equal((await request(source.base, `${updatePath}/versions/1/draft`, "POST", {
      expectedVersion: approved.body.version, expectedUpdatedAt: approved.body.updatedAt,
      expectedApprovedVersion: approved.body.approvedVersion, expectedActive: approved.body.active,
    })).status, 409);
    const draftSave = {
      ...update, ruleName: "Updated draft", active: false, saveDraft: true,
      expectedVersion: draftResponse.body.version, expectedUpdatedAt: draftResponse.body.updatedAt,
      expectedApprovedVersion: draftResponse.body.approvedVersion, expectedActive: false,
    };
    const savedDraft = await request(source.base, updatePath, "PUT", draftSave);
    assert.equal(savedDraft.status, 200);
    assert.equal(savedDraft.body.version, draftResponse.body.version);
    const history = (await request(source.base, `${updatePath}/versions`)).body;
    assert.equal(history[0].ruleName, "Updated draft");
    assert.equal(history.find((item) => item.version === approved.body.version).ruleName, "Draft edit");
    assert.equal((await request(source.base, updatePath, "PUT", draftSave)).status, 409);
    const approvedDraft = await request(source.base, updatePath, "PUT", {
      ...draftSave, approvalStatus: "approved", expectedUpdatedAt: savedDraft.body.updatedAt,
    });
    assert.equal(approvedDraft.body.approvalStatus, "approved");
    assert.equal((await request(source.base, updatePath, "PUT", {
      ...draftSave, expectedUpdatedAt: approvedDraft.body.updatedAt,
      expectedApprovedVersion: approvedDraft.body.approvedVersion,
    })).status, 409);
  } finally {
    for (const { child } of servers) {
      if (child.exitCode === null) {
        child.kill("SIGTERM");
        await once(child, "exit");
      }
    }
    rmSync(dir, { recursive: true, force: true });
  }
});
