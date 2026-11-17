import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:net";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import { confirmDraftSave } from "../src/draftSave.js";

async function unusedPort() {
  const server = createServer();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  return port;
}

async function startApi(databasePath, extraEnv = {}) {
  const port = await unusedPort();
  const child = spawn(".venv/bin/python", ["-m", "server_python"], {
    env: { ...process.env, API_PORT: String(port), DATABASE_PATH: databasePath, ...extraEnv },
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

test("confirmed unvalidated draft saves inactive and persists in the database", async () => {
  const dir = mkdtempSync(join(tmpdir(), "decision-draft-save-test-"));
  let server;
  try {
    server = await startApi(join(dir, "draft.sqlite"));
    const active = confirmDraftSave({
      approvalStatus: "draft", active: true, approvedVersion: null, validated: false,
    }, () => true);
    const path = "/api/applications/1/rules";
    const saved = await request(server.base, path, "POST", {
      variableName: "decision", outputRootPath: "", priority: 1, ruleName: "Unvalidated draft",
      letterCode: "", description: "Manual review", ruleJson: { condition: {}, action: {} },
      approvalStatus: "draft", active,
    });
    assert.equal(saved.status, 201);
    assert.equal(saved.body.approvalStatus, "draft");
    assert.equal(saved.body.active, false);
    assert.ok((await request(server.base, path)).body.some((rule) => rule.id === saved.body.id));
    assert.deepEqual((await request(server.base, "/api/applications/1/active-rules")).body, []);
  } finally {
    if (server && server.child.exitCode === null) {
      server.child.kill("SIGTERM");
      await once(server.child, "exit");
    }
    rmSync(dir, { recursive: true, force: true });
  }
});

test("rule approval, regional activation, and package promotion preserve approved versions", async () => {
  const dir = mkdtempSync(join(tmpdir(), "decision-rules-test-"));
  const sourcePath = join(dir, "source.sqlite");
  const legacySchema = `
    import sqlite3, sys
    connection = sqlite3.connect(sys.argv[1])
    connection.executescript("""
    CREATE TABLE decision_rules (
      id INTEGER PRIMARY KEY AUTOINCREMENT, application_id INTEGER NOT NULL,
      variable_name TEXT NOT NULL, output_root_path TEXT NOT NULL DEFAULT '',
      priority REAL NOT NULL DEFAULT 1000, version INTEGER NOT NULL DEFAULT 1,
      rule_name TEXT NOT NULL, letter_code TEXT NOT NULL DEFAULT '', description TEXT NOT NULL,
      rule_json TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
    );
    INSERT INTO decision_rules VALUES (1, 1, 'result', '', 1, 1, 'Original', '', 'Description',
      '{"condition":{},"action":{}}', '2026-01-01', '2026-01-01');
    """)
    connection.close()
  `.trim().replace(/^ {4}/gm, "");
  const legacy = spawnSync(".venv/bin/python", ["-c", legacySchema, sourcePath], { encoding: "utf8" });
  assert.equal(legacy.status, 0, legacy.stderr);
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

    await test("full-history packages filter statuses, copy activation, and reject or rename conflicts atomically", async () => {
      const dir = mkdtempSync(join(tmpdir(), "decision-full-package-"));
      const servers = [];
      try {
        const source = await startApi(join(dir, "source.sqlite"));
        servers.push(source);
        const target = await startApi(join(dir, "target.sqlite"));
        servers.push(target);
        const rulesPath = "/api/applications/1/rules";
        const packagePath = "/api/applications/1/rule-package";
        const baseRule = {
          variableName: "result", outputRootPath: "", priority: 1, ruleName: "Initial",
          description: "Description", ruleJson: { condition: {}, action: {} },
        };
        const created = await request(source.base, rulesPath, "POST", { ...baseRule, approvalStatus: "approved", active: true });
        assert.equal(created.status, 201);
        const draft = await request(source.base, `/api/rules/${created.body.id}`, "PUT", { ...baseRule, ruleName: "Draft" });
        assert.equal(draft.body.approvalStatus, "draft");
        const inactiveApproved = await request(source.base, rulesPath, "POST", {
          ...baseRule, ruleName: "Inactive approved", priority: 2, approvalStatus: "approved", active: false,
        });
        const inactiveDraft = await request(source.base, rulesPath, "POST", {
          ...baseRule, ruleName: "Inactive draft", priority: 3, approvalStatus: "draft", active: false,
        });
        const activeApproved = await request(source.base, rulesPath, "POST", {
          ...baseRule, ruleName: "Active approved", priority: 4, approvalStatus: "approved", active: true,
        });
        assert.deepEqual([inactiveApproved.status, inactiveDraft.status, activeApproved.status], [201, 201, 201]);

        const packageV2 = await request(source.base, `${packagePath}?formatVersion=2`);
        assert.equal(packageV2.status, 200);
        assert.equal(packageV2.body.rules.length, 4);
        assert.deepEqual(packageV2.body.rules[0].versions.map((version) => version.version), [2, 1]);
        const filtered = await request(source.base, `${packagePath}?formatVersion=2&approval=draft&state=active`);
        assert.deepEqual(filtered.body.rules.map((rule) => rule.ruleUid), [draft.body.ruleUid]);
        const inactive = await request(source.base, `${packagePath}?formatVersion=2&approval=approved&state=inactive`);
        assert.deepEqual(inactive.body.rules.map((rule) => rule.ruleUid), [inactiveApproved.body.ruleUid]);
        assert.equal((await request(source.base, `${packagePath}?formatVersion=2&approval=bad`)).status, 400);
        assert.equal((await request(source.base, packagePath)).body.formatVersion, 1);

        const imported = await request(target.base, packagePath, "POST", packageV2.body);
        assert.equal(imported.status, 200);
        const importedDraft = imported.body.rules.find((rule) => rule.ruleUid === draft.body.ruleUid);
        assert.equal(importedDraft.approvalStatus, "draft");
        assert.equal(importedDraft.approvedVersion, 1);
        assert.equal(importedDraft.active, true);
        assert.equal((await request(target.base, "/api/applications/1/active-rules")).body.find((rule) => rule.id === importedDraft.id).ruleName, "Initial");
        assert.deepEqual((await request(target.base, `/api/rules/${importedDraft.id}/versions`)).body,
          (await request(source.base, `/api/rules/${draft.body.id}/versions`)).body);
        const repeated = await request(target.base, packagePath, "POST", packageV2.body);
        assert.equal(repeated.status, 200);
        assert.equal(repeated.body.rules.find((rule) => rule.id === importedDraft.id).updatedAt, importedDraft.updatedAt);
        assert.equal((await request(target.base, `/api/rules/${importedDraft.id}/state`, "PUT", { version: importedDraft.version, active: false })).status, 200);
        const restoredState = await request(target.base, packagePath, "POST", packageV2.body);
        assert.equal(restoredState.body.rules.find((rule) => rule.id === importedDraft.id).active, true);

        const invalid = structuredClone(packageV2.body);
        invalid.rules[2].active = true;
        assert.equal((await request(target.base, packagePath, "POST", invalid)).status, 400);
        const local = await request(target.base, `/api/rules/${importedDraft.id}`, "PUT", { ...baseRule, ruleName: "Local edit" });
        assert.equal(local.status, 200);
        const historyBefore = (await request(target.base, `/api/rules/${importedDraft.id}/versions`)).body;
        const rejected = await request(target.base, packagePath, "POST", packageV2.body);
        assert.equal(rejected.status, 409);
        assert.deepEqual(rejected.body.conflicts, [{ ruleUid: draft.body.ruleUid, ruleName: "Draft", reason: "history" }]);
        assert.deepEqual((await request(target.base, `/api/rules/${importedDraft.id}/versions`)).body, historyBefore);
        const renamed = await request(target.base, packagePath, "POST", {
          ...packageV2.body, renames: { [draft.body.ruleUid]: "Imported copy" },
        });
        assert.equal(renamed.status, 200);
        const copy = renamed.body.rules.find((rule) => rule.ruleName === "Imported copy");
        assert.ok(copy);
        assert.notEqual(copy.ruleUid, draft.body.ruleUid);
        assert.equal(copy.version, 3);
        assert.equal(copy.approvedVersion, 1);
        assert.equal(copy.active, true);
        assert.deepEqual((await request(target.base, `/api/rules/${importedDraft.id}/versions`)).body, historyBefore);
        const copyHistory = (await request(target.base, `/api/rules/${copy.id}/versions`)).body;
        assert.equal(copyHistory[0].ruleName, "Imported copy");
        assert.deepEqual(copyHistory.slice(1), (await request(source.base, `/api/rules/${draft.body.id}/versions`)).body);

        const targetDuplicate = await request(target.base, rulesPath, "POST", { ...baseRule, ruleName: "Duplicate name" });
        const sourceDuplicate = await request(source.base, rulesPath, "POST", {
          ...baseRule, ruleName: "Duplicate name", approvalStatus: "approved", active: true,
        });
        const allRules = (await request(source.base, `${packagePath}?formatVersion=2`)).body;
        const duplicatePackage = { ...allRules, rules: allRules.rules.filter((rule) => rule.ruleUid === sourceDuplicate.body.ruleUid) };
        const nameConflict = await request(target.base, packagePath, "POST", duplicatePackage);
        assert.equal(nameConflict.status, 409);
        assert.deepEqual(nameConflict.body.conflicts, [{ ruleUid: sourceDuplicate.body.ruleUid, ruleName: "Duplicate name", reason: "name" }]);
        const nameResolved = await request(target.base, packagePath, "POST", {
          ...duplicatePackage, renames: { [sourceDuplicate.body.ruleUid]: "Separate approved copy" },
        });
        assert.equal(nameResolved.status, 200);
        assert.ok(nameResolved.body.rules.some((rule) => rule.id === targetDuplicate.body.id && rule.ruleName === "Duplicate name"));
        const approvedCopy = nameResolved.body.rules.find((rule) => rule.ruleName === "Separate approved copy");
        assert.equal(approvedCopy.approvedVersion, approvedCopy.version);
        assert.equal(approvedCopy.active, true);

        const time = new Date().toISOString();
        const bulk = {
          format: "decision-engine-rules", formatVersion: 2, sourceApplication: "Bulk",
          rules: Array.from({ length: 1001 }, (_, index) => ({
            ruleUid: randomUUID(), version: 1, approvedVersion: null, active: false, createdAt: time,
            versions: [{
              version: 1, variableName: "result", outputRootPath: "", priority: 1,
              ruleName: `Bulk ${index}`, letterCode: "", description: "Description",
              ruleJson: { condition: {}, action: {} }, createdAt: time, letter: null,
            }],
          })),
        };
        assert.equal((await request(source.base, packagePath, "POST", bulk)).status, 200);
        const exportedBulk = (await request(source.base, `${packagePath}?formatVersion=2&approval=draft&state=inactive`)).body;
        const ids = new Set(bulk.rules.map((rule) => rule.ruleUid));
        exportedBulk.rules = exportedBulk.rules.filter((rule) => ids.has(rule.ruleUid));
        assert.equal(exportedBulk.rules.length, 1001);
        const importedBulk = await request(target.base, packagePath, "POST", exportedBulk);
        assert.equal(importedBulk.status, 200);
        assert.equal(importedBulk.body.rules.filter((rule) => ids.has(rule.ruleUid)).length, 1001);

        assert.equal(packageV2.body.application.name, "Figma");
        assert.equal(packageV2.body.application.category, "Design");
        const applicationInput = { ...packageV2.body.application, name: "Figma" };
        const appRequest = { workspaceId: 1, application: applicationInput, package: packageV2.body };
        const existingName = await request(target.base, "/api/import-application", "POST", appRequest);
        assert.equal(existingName.status, 409);
        assert.equal(existingName.body.applicationConflict, true);

        const duplicateRules = structuredClone(packageV2.body);
        duplicateRules.rules[1].versions.find((version) => version.version === duplicateRules.rules[1].version).ruleName = "Draft";
        const duplicateRequest = {
          workspaceId: 1, application: { ...applicationInput, name: "Imported application" }, package: duplicateRules,
        };
        const duplicateResponse = await request(target.base, "/api/import-application", "POST", duplicateRequest);
        assert.equal(duplicateResponse.status, 409);
        assert.equal(duplicateResponse.body.conflicts[0].reason, "name");
        assert.ok(!(await request(target.base, "/api/applications")).body.some((item) => item.name === "Imported application"));
        const duplicateUid = duplicateResponse.body.conflicts[0].ruleUid;
        const newApp = await request(target.base, "/api/import-application", "POST", {
          ...duplicateRequest, renames: { [duplicateUid]: "Renamed rule" },
        });
        assert.equal(newApp.status, 201);
        assert.equal(newApp.body.application.name, "Imported application");
        assert.equal(newApp.body.application.category, "Design");
        assert.equal(newApp.body.rules.length, 4);
        assert.equal(newApp.body.rules.find((rule) => rule.ruleUid === draft.body.ruleUid).active, true);
        assert.ok(newApp.body.rules.some((rule) => rule.ruleName === "Renamed rule"));
        assert.equal((await request(target.base, `/api/applications/${newApp.body.application.id}/active-rules`)).status, 200);

        const invalidApp = await request(target.base, "/api/import-application", "POST", {
          ...appRequest, application: { ...applicationInput, name: "Must roll back" },
          package: { ...packageV2.body, formatVersion: 99 },
        });
        assert.equal(invalidApp.status, 400);
        assert.ok(!(await request(target.base, "/api/applications")).body.some((item) => item.name === "Must roll back"));

        const legacyPackage = (await request(source.base, packagePath)).body;
        const legacyApp = await request(target.base, "/api/import-application", "POST", {
          workspaceId: 1, application: { name: "Legacy imported", category: "Other", status: "Active" },
          package: legacyPackage,
        });
        assert.equal(legacyApp.status, 201);
        assert.ok(legacyApp.body.rules.every((rule) => rule.approvalStatus === "approved" && !rule.active));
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

    await test("application export includes its definition and optionally round-trips input adapters", async () => {
      const dir = mkdtempSync(join(tmpdir(), "decision-application-export-"));
      const servers = [];
      try {
        writeFileSync(join(dir, "lookup.json"), JSON.stringify([{ id: 1, label: "Cached" }]));
        const sourceOptions = { SECONDARY_SOURCE_DIRECTORY: dir };
        const source = await startApi(join(dir, "source.sqlite"), sourceOptions);
        servers.push(source);
        const targetPath = join(dir, "target.sqlite");
        const target = await startApi(targetPath, sourceOptions);
        servers.push(target);
        const applicationPath = "/api/applications/1";
        const packagePath = `${applicationPath}/rule-package?formatVersion=2`;

        assert.equal((await request(source.base, `${applicationPath}/letters`, "POST", {
          name: "Unused letter", code: "UNUSED",
        })).status, 201);
        assert.equal((await request(source.base, `${applicationPath}/letters`, "POST", {
          name: "Leave", code: "LEAVE",
        })).status, 201);
        const rule = await request(source.base, `${applicationPath}/rules`, "POST", {
          variableName: "result", outputRootPath: "", priority: 1, ruleName: "Leave rule",
          letterCode: "LEAVE", description: "Application export test",
          ruleJson: { condition: { field: "id", operator: "eq", value: 1 }, action: { value: true } },
          approvalStatus: "approved", active: true,
        });
        assert.equal(rule.status, 201);
        const draftV2 = await request(source.base, `/api/rules/${rule.body.id}`, "PUT", {
          variableName: "result", outputRootPath: "", priority: 1, ruleName: "Leave rule v2",
          letterCode: "LEAVE", description: "Application export test",
          ruleJson: { condition: { field: "id", operator: "eq", value: 1 }, action: { value: true } },
        });
        assert.equal(draftV2.body.version, 2);
        const draftV3 = await request(source.base, `/api/rules/${rule.body.id}`, "PUT", {
          variableName: "result", outputRootPath: "", priority: 1, ruleName: "Leave rule v3",
          letterCode: "LEAVE", description: "Application export test",
          ruleJson: { condition: { field: "id", operator: "eq", value: 1 }, action: { value: true } },
        });
        assert.equal(draftV3.body.version, 3);

        const sample = await request(source.base, `${applicationPath}/input-adapters`, "POST", {
          fileName: "sample.json", format: "json", fields: [{ name: "id", isArray: false }],
          records: [{ id: 1 }],
        });
        assert.equal(sample.status, 201);
        assert.equal((await request(source.base, `${applicationPath}/primary-input`, "PUT", {
          adapterId: sample.body.id, type: "hot_directory", hotDirectory: dir,
        })).status, 200);
        assert.equal((await request(source.base, `${applicationPath}/input-sources`, "POST", {
          name: "Lookup", fileName: "lookup.json", primaryKey: "id", secondaryKey: "id", intervalSeconds: 3600,
        })).status, 201);

        const withoutAdapters = await request(source.base, packagePath);
        assert.equal(withoutAdapters.status, 200);
        assert.equal(withoutAdapters.body.rules.length, 1);
        assert.deepEqual(withoutAdapters.body.rules[0].versions.map((version) => version.version), [3, 2, 1]);
        assert.ok(withoutAdapters.body.application.letters.some((letter) => letter.code === "UNUSED"));
        assert.equal(withoutAdapters.body.application.input, undefined);
        const draftActive = await request(source.base, `${packagePath}&approval=draft&state=active`);
        assert.deepEqual(draftActive.body.rules.map((item) => item.ruleUid), [rule.body.ruleUid]);
        const approvedOnly = await request(source.base, `${packagePath}&approval=approved&state=active`);
        assert.deepEqual(approvedOnly.body.rules, []);
        const inactiveOnly = await request(source.base, `${packagePath}&approval=draft&state=inactive`);
        assert.deepEqual(inactiveOnly.body.rules, []);
        const withAdapters = await request(source.base, `${packagePath}&includeAdapters=true`);
        assert.equal(withAdapters.status, 200);
        assert.equal(withAdapters.body.application.input.adapters.length, 1);
        assert.equal(withAdapters.body.application.input.primaryAdapterKey, 0);
        assert.equal(withAdapters.body.application.input.secondarySources.length, 1);
        assert.equal(JSON.stringify(withAdapters.body.application.input).includes(dir), false);
        const latestOnly = await request(source.base, `${packagePath}&includeAdapters=true&history=latest`);
        assert.deepEqual(latestOnly.body.rules[0].versions.map((version) => version.version), [3, 1]);

        const imported = await request(target.base, "/api/import-application", "POST", {
          workspaceId: 1,
          application: { ...withAdapters.body.application, name: "Imported Figma" },
          package: withAdapters.body,
        });
        assert.equal(imported.status, 201);
        const importedApplicationId = imported.body.application.id;
        const importedAdapters = await request(target.base, `/api/applications/${importedApplicationId}/input-adapters`);
        assert.equal(importedAdapters.body.length, 1);
        assert.deepEqual(importedAdapters.body[0].records, [{ id: 1 }]);
        const inputSources = await request(target.base, `/api/applications/${importedApplicationId}/input-sources`);
        assert.equal(inputSources.body.primaryAdapterId, importedAdapters.body[0].id);
        assert.equal(inputSources.body.primaryType, null);
        assert.equal(inputSources.body.hotDirectory, "");
        assert.equal(inputSources.body.secondarySources[0].name, "Lookup");
        assert.equal(inputSources.body.secondarySources[0].rowCount, 1);
        const importedLetters = await request(target.base, `/api/applications/${importedApplicationId}/letters`);
        assert.ok(importedLetters.body.some((letter) => letter.code === "UNUSED"));
        const importedRule = imported.body.rules[0];
        assert.deepEqual((await request(target.base, `/api/rules/${importedRule.id}/versions`)).body.map((version) => version.version), [3, 2, 1]);

        const latestImport = await request(target.base, "/api/import-application", "POST", {
          workspaceId: 1,
          application: { ...latestOnly.body.application, name: "Latest Figma" },
          package: latestOnly.body,
        });
        assert.equal(latestImport.status, 201);
        assert.deepEqual((await request(target.base, `/api/rules/${latestImport.body.rules[0].id}/versions`)).body.map((version) => version.version), [3, 1]);

        const emptySource = await request(source.base, "/api/applications", "POST", {
          workspaceId: 1, name: "Empty source", category: "Other", status: "Active",
        });
        const emptyPackage = await request(source.base, `/api/applications/${emptySource.body.id}/rule-package?formatVersion=2`);
        assert.deepEqual(emptyPackage.body.rules, []);
        const emptyImport = await request(target.base, "/api/import-application", "POST", {
          workspaceId: 1, application: { ...emptyPackage.body.application, name: "Empty imported" },
          package: emptyPackage.body,
        });
        assert.equal(emptyImport.status, 201);
        assert.deepEqual(emptyImport.body.rules, []);

        const importedRuleIds = (await request(target.base, `/api/applications/${importedApplicationId}/rules`))
          .body.map((item) => item.id);
        const deletion = await request(target.base, `/api/applications/${importedApplicationId}`, "DELETE");
        assert.deepEqual(deletion, { status: 200, body: { deleted: 1 } });
        assert.equal((await request(target.base, `/api/applications/${importedApplicationId}/rules`)).status, 404);
        assert.equal((await request(target.base, `/api/applications/${importedApplicationId}`, "DELETE")).status, 404);
        const cascade = spawnSync(".venv/bin/python", ["-c", `
import sqlite3, sys
connection = sqlite3.connect(sys.argv[1])
application_id = int(sys.argv[2])
rule_ids = [int(value) for value in sys.argv[3:]]
tables = ("application_letters", "decision_rules", "input_adapters", "primary_input_sources", "secondary_file_sources")
count = sum(connection.execute(f"SELECT COUNT(*) FROM {table} WHERE application_id = ?", (application_id,)).fetchone()[0] for table in tables)
if rule_ids:
    placeholders = ",".join("?" for _ in rule_ids)
    count += connection.execute(f"SELECT COUNT(*) FROM decision_rule_versions WHERE rule_id IN ({placeholders})", rule_ids).fetchone()[0]
print(count)
connection.close()
`.trim(), targetPath, String(importedApplicationId), ...importedRuleIds], { encoding: "utf8" });
        assert.equal(cascade.status, 0, cascade.stderr);
        assert.equal(cascade.stdout.trim(), "0");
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
