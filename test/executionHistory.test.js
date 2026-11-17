import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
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

async function startApi(databasePath) {
  const port = await unusedPort();
  const child = spawn(".venv/bin/python", ["-m", "server_python"], {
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

test("execution results persist and can be filtered by UTC date", async () => {
  const directory = mkdtempSync(join(tmpdir(), "decision-execution-history-"));
  let server;
  try {
    server = await startApi(join(directory, "application.sqlite"));
    const path = "/api/applications/1/execution-runs";
    const payload = {
      mode: "manual",
      summary: "Executed one rule across two records.",
      results: [{
        ruleId: 1,
        ruleName: "Check age",
        letterCode: "AGE",
        valid: true,
        matched: 1,
        total: 2,
        scenarioKey: "manual",
        scenarioName: "sample.xml",
        objective: "Manual sample",
        letterName: "Age check",
      }],
    };
    const saved = await request(server.base, path, "POST", payload);
    assert.equal(saved.status, 201);
    assert.deepEqual(saved.body.results, payload.results);

    const today = new Date().toISOString().slice(0, 10);
    const filtered = await request(server.base, `${path}?from=${today}&to=${today}`);
    assert.equal(filtered.status, 200);
    assert.equal(filtered.body.runs.length, 1);
    assert.equal(filtered.body.runs[0].mode, "manual");
    assert.equal(filtered.body.runs[0].summary, payload.summary);

    const older = await request(server.base, `${path}?to=2000-01-01`);
    assert.equal(older.body.runs.length, 0);
    assert.equal((await request(server.base, `${path}?from=2026-02-30`)).status, 400);
    assert.equal((await request(server.base, `${path}?from=2026-12-01&to=2026-11-01`)).status, 400);
    assert.equal((await request(server.base, path, "POST", { ...payload, mode: "unknown" })).status, 400);
  } finally {
    if (server?.child.exitCode === null) {
      server.child.kill("SIGTERM");
      await once(server.child, "exit");
    }
    rmSync(directory, { recursive: true, force: true });
  }
});
