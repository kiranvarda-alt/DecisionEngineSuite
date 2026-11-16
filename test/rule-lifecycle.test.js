import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:net";
import { DatabaseSync } from "node:sqlite";
import { once } from "node:events";
import { randomUUID } from "node:crypto";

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
          package: { ...packageV2.body, rules: [] },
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
