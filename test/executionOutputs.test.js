import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from "node:fs";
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

async function startApi(databasePath, executionDirectory) {
  const port = await unusedPort();
  const child = spawn(".venv/bin/python", ["-m", "server_python"], {
    env: { ...process.env, API_PORT: String(port), DATABASE_PATH: databasePath, EXECUTION_OUTPUT_DIRECTORY: executionDirectory },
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

test("execution output is saved in its own confined per-application folder", async () => {
  const directory = mkdtempSync(join(tmpdir(), "decision-execution-output-"));
  const executionDirectory = join(directory, "execution");
  const outsideDirectory = join(directory, "outside");
  let server;
  try {
    server = await startApi(join(directory, "application.sqlite"), executionDirectory);
    const settingsPath = "/api/applications/1/execution-settings";
    assert.deepEqual((await request(server.base, settingsPath)).body, {
      outputPath: "application-1", updatedAt: null, isDefault: true,
    });

    assert.equal((await request(server.base, settingsPath, "PUT", { outputPath: "../outside" })).status, 400);
    const saved = await request(server.base, settingsPath, "PUT", { outputPath: "manual/test-runs" });
    assert.equal(saved.status, 200);
    assert.equal(saved.body.outputPath, "manual/test-runs");

    const contents = "<Case><decision>approved</decision></Case>";
    const delivered = await request(server.base, "/api/applications/1/execution-output", "POST", {
      fileName: "case-output.xml",
      contentType: "application/xml",
      contentBase64: Buffer.from(contents).toString("base64"),
    });
    assert.equal(delivered.status, 200);
    assert.equal(delivered.body.location, "manual/test-runs/case-output.xml");
    assert.equal(readFileSync(join(executionDirectory, delivered.body.location), "utf8"), contents);

    mkdirSync(executionDirectory, { recursive: true });
    mkdirSync(outsideDirectory, { recursive: true });
    symlinkSync(outsideDirectory, join(executionDirectory, "linked"));
    await request(server.base, settingsPath, "PUT", { outputPath: "linked" });
    const unsafe = await request(server.base, "/api/applications/1/execution-output", "POST", {
      fileName: "outside.xml",
      contentType: "application/xml",
      contentBase64: Buffer.from(contents).toString("base64"),
    });
    assert.equal(unsafe.status, 400);
    assert.equal(existsSync(join(outsideDirectory, "outside.xml")), false);
  } finally {
    if (server?.child.exitCode === null) {
      server.child.kill("SIGTERM");
      await once(server.child, "exit");
    }
    rmSync(directory, { recursive: true, force: true });
  }
});
