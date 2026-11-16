import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:net";
import { once } from "node:events";

async function unusedPort() {
  const listener = createServer();
  await new Promise((resolve) => listener.listen(0, "127.0.0.1", resolve));
  const port = listener.address().port;
  await new Promise((resolve, reject) => listener.close((error) => error ? reject(error) : resolve()));
  return port;
}

async function request(base, path, method = "GET", body) {
  const response = await fetch(`${base}${path}`, {
    method,
    ...(body === undefined ? {} : { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }),
  });
  return { status: response.status, body: await response.json() };
}

test("primary sample and scheduled secondary files are persisted and isolated", { timeout: 25000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "decision-input-sources-"));
  const dbPath = join(dir, "app.sqlite");
  const legacySchema = `CREATE TABLE primary_input_sources (
    application_id INTEGER PRIMARY KEY REFERENCES applications(id) ON DELETE CASCADE,
    adapter_id INTEGER NOT NULL REFERENCES input_adapters(id) ON DELETE CASCADE
  )`;
  const legacy = spawnSync(".venv/bin/python", [
    "-c",
    "import sqlite3, sys; connection = sqlite3.connect(sys.argv[1]); connection.execute(sys.argv[2]); connection.close()",
    dbPath,
    legacySchema,
  ], { encoding: "utf8" });
  assert.equal(legacy.status, 0, legacy.stderr);
  const file = join(dir, "lookup.json");
  writeFileSync(file, JSON.stringify([{ id: "1", value: "first" }]));
  writeFileSync(join(dir, "large.json"), Buffer.alloc(5_000_001));
  writeFileSync(join(dir, "many.json"), JSON.stringify(Array.from({ length: 10_001 }, () => ({ id: 1 }))));
  symlinkSync(file, join(dir, "link.json"));
  const port = await unusedPort();
  const base = `http://127.0.0.1:${port}`;
  let child;
  let output = "";
  async function startServer() {
    child = spawn(".venv/bin/python", ["-m", "server_python"], {
      env: { ...process.env, API_PORT: String(port), DATABASE_PATH: dbPath, SECONDARY_SOURCE_DIRECTORY: dir },
      stdio: ["ignore", "pipe", "pipe"],
    });
    child.stdout.on("data", (chunk) => { output += chunk; });
    child.stderr.on("data", (chunk) => { output += chunk; });
    let ready = false;
    for (let attempt = 0; attempt < 100; attempt += 1) {
      if (child.exitCode !== null) throw new Error(`API exited: ${output}`);
      try {
        if ((await fetch(`${base}/api/health`)).ok) { ready = true; break; }
      } catch (error) {
        if (error.cause?.code !== "ECONNREFUSED") throw error;
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.ok(ready, output);
  }
  try {
    await startServer();
    const adaptersPath = "/api/applications/1/input-adapters";
    const sourcesPath = "/api/applications/1/input-sources";
    const sample = await request(base, adaptersPath, "POST", {
      fileName: "sample.json", format: "json", fields: [{ name: "id", isArray: false }],
      records: [{ id: "1" }],
    });
    assert.equal(sample.status, 201);
    const settings = { name: "Lookup", fileName: "lookup.json", format: "json", primaryKey: "id", secondaryKey: "id", intervalSeconds: 5 };
    assert.equal((await request(base, sourcesPath, "POST", settings)).status, 409);
    assert.equal((await request(base, "/api/applications/1/primary-input", "PUT", { adapterId: sample.body.id })).status, 200);
    assert.equal((await request(base, sourcesPath)).body.primaryType, null);
    assert.equal((await request(base, "/api/applications/1/primary-input", "PUT", { adapterId: sample.body.id, type: "hot_directory", hotDirectory: "relative/path" })).status, 400);
    const rest = await request(base, "/api/applications/1/primary-input", "PUT", { adapterId: sample.body.id, type: "rest_api" });
    assert.equal(rest.body.primaryType, "rest_api");
    const hot = await request(base, "/api/applications/1/primary-input", "PUT", { adapterId: sample.body.id, type: "hot_directory", hotDirectory: "/data/input" });
    assert.equal(hot.body.hotDirectory, "/data/input");
    assert.equal((await request(base, sourcesPath, "POST", { ...settings, fileName: "../lookup.json" })).status, 400);
    assert.equal((await request(base, sourcesPath, "POST", { ...settings, fileName: "link.json" })).status, 400);
    assert.equal((await request(base, sourcesPath, "POST", { ...settings, secondaryKey: "missing" })).status, 400);
    assert.match((await request(base, sourcesPath, "POST", { ...settings, fileName: "large.json" })).body.error, /5 MB/);
    assert.match((await request(base, sourcesPath, "POST", { ...settings, fileName: "many.json" })).body.error, /10,000 rows/);
    const { format, ...autoSettings } = settings;
    const created = await request(base, sourcesPath, "POST", autoSettings);
    assert.equal(created.status, 201);
    assert.equal(created.body.format, format);
    assert.equal(created.body.rowCount, 1);
    assert.deepEqual(created.body.fields.map((field) => field.name), ["id", "value"]);
    assert.equal((await request(base, sourcesPath, "POST", { ...settings, name: "lookup" })).status, 409);
    assert.equal((await request(base, `${sourcesPath}/${created.body.id}`, "PUT", { ...settings, intervalSeconds: 4 })).status, 400);
    const updated = await request(base, `${sourcesPath}/${created.body.id}`, "PUT", { ...settings, name: "Renamed" });
    assert.equal(updated.status, 200);
    assert.equal(updated.body.name, "Renamed");
    const second = await request(base, sourcesPath, "POST", { ...settings, name: "Other" });
    assert.equal(second.status, 201);
    assert.equal((await request(base, `${sourcesPath}/${created.body.id}`, "PUT", { ...settings, name: "Other" })).status, 409);
    assert.equal((await request(base, `${sourcesPath}/${second.body.id}`, "DELETE")).status, 200);
    assert.equal((await request(base, `${adaptersPath}/${sample.body.id}`, "DELETE")).status, 409);
    assert.equal((await request(base, adaptersPath, "DELETE")).status, 409);
    assert.equal((await request(base, "/api/applications/1/primary-input", "PUT", { adapterId: null })).status, 409);
    const anotherSample = await request(base, adaptersPath, "POST", {
      fileName: "other.json", format: "json", fields: [{ name: "other", isArray: false }],
      records: [{ other: "1" }],
    });
    assert.equal((await request(base, "/api/applications/1/primary-input", "PUT", { adapterId: anotherSample.body.id })).status, 409);
    const countBefore = (await request(base, adaptersPath)).body.length;
    const failedReplacement = await request(base, "/api/applications/1/primary-input", "PUT", {
      type: "rest_api",
      sample: { fileName: "bad.json", format: "json", fields: [{ name: "other", isArray: false }], records: [{ other: "1" }] },
    });
    assert.equal(failedReplacement.status, 409);
    assert.equal((await request(base, adaptersPath)).body.length, countBefore);
    assert.equal((await request(base, sourcesPath)).body.primaryType, "hot_directory");
    const uploaded = await request(base, "/api/applications/1/primary-input", "PUT", {
      type: "rest_api",
      sample: { fileName: "new.json", format: "json", fields: [{ name: "id", isArray: false }], records: [{ id: "2" }] },
    });
    assert.equal(uploaded.status, 200);
    assert.equal(uploaded.body.sample.fileName, "new.json");
    assert.equal(uploaded.body.primaryType, "rest_api");
    const compatible = await request(base, adaptersPath, "POST", {
      fileName: "compatible.json", format: "json", fields: [{ name: "id", isArray: false }],
      records: [{ id: "2" }],
    });
    assert.equal((await request(base, "/api/applications/1/primary-input", "PUT", { adapterId: compatible.body.id })).status, 200);
    assert.equal((await request(base, "/api/applications/1/primary-input", "PUT", { adapterId: sample.body.id, type: "hot_directory", hotDirectory: "/data/input" })).status, 200);
    writeFileSync(file, JSON.stringify([{ id: "1", value: "updated" }, { id: "2", value: "next" }]));
    let source;
    for (let attempt = 0; attempt < 80; attempt += 1) {
      source = (await request(base, sourcesPath)).body.secondarySources[0];
      if (source.rowCount === 2) break;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    assert.equal(source.rowCount, 2);
    const stored = spawnSync(".venv/bin/python", [
      "-c",
      "import sqlite3, sys; connection = sqlite3.connect(sys.argv[1]); print(connection.execute('SELECT records_json FROM secondary_file_sources WHERE id = ?', (int(sys.argv[2]),)).fetchone()[0]); connection.close()",
      dbPath,
      String(source.id),
    ], { encoding: "utf8" });
    assert.equal(stored.status, 0, stored.stderr);
    const cached = JSON.parse(stored.stdout);
    assert.equal(cached[0].value, "updated");
    unlinkSync(file);
    for (let attempt = 0; attempt < 80; attempt += 1) {
      source = (await request(base, sourcesPath)).body.secondarySources[0];
      if (source.lastError) break;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    assert.match(source.lastError, /unavailable/);
    assert.equal(source.rowCount, 2);
    child.kill("SIGTERM");
    await once(child, "exit");
    await startServer();
    const restored = (await request(base, sourcesPath)).body;
    assert.equal(restored.primaryAdapterId, sample.body.id);
    assert.equal(restored.primaryType, "hot_directory");
    assert.equal(restored.hotDirectory, "/data/input");
    assert.equal(restored.secondarySources[0].rowCount, 2);
    assert.equal(restored.secondarySources[0].id, source.id);
    assert.equal((await request(base, `${sourcesPath}/${source.id}`, "DELETE")).status, 200);
    assert.equal((await request(base, `${adaptersPath}/${sample.body.id}`, "DELETE")).status, 200);
    assert.equal((await request(base, sourcesPath)).body.primaryAdapterId, null);
  } finally {
    if (child.exitCode === null) {
      child.kill("SIGTERM");
      await once(child, "exit");
    }
    rmSync(dir, { recursive: true, force: true });
  }
});
