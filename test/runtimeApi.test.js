import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:net";
import { once } from "node:events";

async function unusedPort() {
  const server = createServer();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  return port;
}

async function startApi(databasePath, outputDirectory) {
  const port = await unusedPort();
  const child = spawn(".venv/bin/python", ["-m", "server_python"], {
    env: { ...process.env, API_PORT: String(port), DATABASE_PATH: databasePath, OUTPUT_DIRECTORY: outputDirectory },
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

async function jsonRequest(base, path, method = "GET", body) {
  const response = await fetch(`${base}${path}`, {
    method,
    ...(body === undefined ? {} : { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }),
  });
  return { status: response.status, body: await response.json() };
}

test("REST API runtime executes letter rules and optionally delivers output", async () => {
  const directory = mkdtempSync(join(tmpdir(), "decision-runtime-api-"));
  const outputDirectory = join(directory, "exports");
  let server;
  try {
    server = await startApi(join(directory, "runtime.sqlite"), outputDirectory);
    const app = await jsonRequest(server.base, "/api/applications", "POST", {
      name: "Runtime application", category: "Rules",
    });
    const root = `/api/applications/${app.body.id}`;
    assert.equal((await jsonRequest(server.base, `${root}/letters`, "POST", { name: "Adult", code: "ADULT" })).status, 201);
    const rule = await jsonRequest(server.base, `${root}/rules`, "POST", {
      variableName: "decision", outputRootPath: "", priority: 1,
      ruleName: "Adult approval", letterCode: "ADULT", description: "Age greater than 18",
      ruleJson: { condition: { field: "Age", operator: "gt", value: 18 }, action: { type: "decision", value: "approved" } },
      approvalStatus: "approved", active: true,
    });
    assert.equal(rule.status, 201);
    const sample = await jsonRequest(server.base, `${root}/input-adapters`, "POST", {
      fileName: "people.json", format: "json", fields: [{ name: "Age", isArray: false }],
      records: [{ Age: 18 }], outputRootPaths: [], outputRootPathBase: "",
    });
    assert.equal((await jsonRequest(server.base, `${root}/primary-input`, "PUT", {
      adapterId: sample.body.id, type: "rest_api",
    })).status, 200);
    assert.equal((await jsonRequest(server.base, `${root}/output-adapter`, "PUT", {
      destination: "directory", settings: { path: "runtime" },
    })).status, 200);

    const wrongFormat = await fetch(`${server.base}${root}/runtime?letter=Adult`, {
      method: "POST", headers: { "Content-Type": "application/xml" }, body: "<Case><Age>21</Age></Case>",
    });
    assert.equal(wrongFormat.status, 415);

    const response = await fetch(`${server.base}${root}/runtime?letter=Adult&deliver=true`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify([{ Age: 21 }, { Age: 16 }]),
    });
    assert.equal(response.status, 200);
    const result = await response.json();
    assert.equal(result.rulesExecuted, 1);
    assert.equal(result.matched, 1);
    assert.deepEqual(result.records.map((record) => record.decision), ["approved", null]);
    assert.equal(result.letter.code, "ADULT");
    assert.equal(result.outputDelivery.destination, "directory");
    const delivered = readFileSync(join(outputDirectory, result.outputDelivery.location), "utf8");
    assert.deepEqual(JSON.parse(delivered), [{ Age: 21, decision: "approved" }, { Age: 16, decision: null }]);
    assert.match(readdirSync(join(outputDirectory, "runtime"))[0], /runtime-application-adult-.*\.json/);

    const unknownLetter = await fetch(`${server.base}${root}/runtime?letter=Unknown`, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: '{"Age":21}',
    });
    assert.equal(unknownLetter.status, 400);

    const xmlSample = await jsonRequest(server.base, `${root}/input-adapters`, "POST", {
      fileName: "people.xml", format: "xml", fields: [{ name: "Age", isArray: false }],
      records: [{ Age: "18" }], outputRootPaths: ["Cases", "Cases.Case"], outputRootPathBase: "Cases.Case",
    });
    assert.equal((await jsonRequest(server.base, `${root}/primary-input`, "PUT", {
      adapterId: xmlSample.body.id, type: "rest_api",
    })).status, 200);
    const xmlResponse = await fetch(`${server.base}${root}/runtime?letter=ADULT`, {
      method: "POST", headers: { "Content-Type": "application/xml" },
      body: "<Cases><Case><Age>21</Age></Case><Case><Age>16</Age></Case></Cases>",
    });
    assert.equal(xmlResponse.status, 200);
    const xmlResult = await xmlResponse.json();
    assert.equal(xmlResult.inputFormat, "xml");
    assert.match(xmlResult.output, /<decision>approved<\/decision>/);
    assert.match(xmlResult.output, /<decision \/>/);
  } finally {
    if (server?.child.exitCode === null) {
      server.child.kill("SIGTERM");
      await once(server.child, "exit");
    }
    rmSync(directory, { recursive: true, force: true });
  }
});
