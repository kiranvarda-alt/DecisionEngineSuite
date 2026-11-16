import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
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

async function request(base, path, method = "GET", body) {
  const response = await fetch(`${base}${path}`, {
    method,
    ...(body === undefined ? {} : { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }),
  });
  return { status: response.status, body: await response.json() };
}

test("output destinations are persisted without secrets and directory output is delivered safely", async () => {
  const dir = mkdtempSync(join(tmpdir(), "decision-output-adapters-"));
  const outputDirectory = join(dir, "exports");
  let server;
  try {
    server = await startApi(join(dir, "application.sqlite"), outputDirectory);
    const configPath = "/api/applications/1/output-adapter";
    assert.deepEqual((await request(server.base, configPath)).body, {
      destination: "", settings: {}, updatedAt: null,
    });

    const saved = await request(server.base, configPath, "PUT", {
      destination: "directory", settings: { path: "processed/monthly" },
    });
    assert.equal(saved.status, 200);
    assert.deepEqual(saved.body.settings, { path: "processed/monthly" });
    assert.equal((await request(server.base, configPath, "PUT", {
      destination: "directory", settings: { path: "../outside" },
    })).status, 400);
    assert.equal((await request(server.base, configPath, "PUT", {
      destination: "sftp",
      settings: { host: "sftp.example.com", port: 22, username: "runner", remoteDirectory: "", hostKeyFingerprint: "invalid" },
    })).status, 400);
    const ftpConfig = await request(server.base, configPath, "PUT", {
      destination: "ftp",
      settings: { host: "ftp.example.com", port: 2121, username: "runner", remoteDirectory: "/uploads" },
    });
    assert.equal(ftpConfig.status, 200);
    assert.equal(ftpConfig.body.settings.port, 2121);
    const sftpConfig = await request(server.base, configPath, "PUT", {
      destination: "sftp",
      settings: {
        host: "sftp.example.com", port: 22, username: "runner", remoteDirectory: "/uploads",
        authType: "private_key", hostKeyFingerprint: `SHA256:${"A".repeat(43)}`,
      },
    });
    assert.equal(sftpConfig.status, 200);
    assert.equal(sftpConfig.body.settings.authType, "private_key");

    await request(server.base, configPath, "PUT", {
      destination: "directory", settings: { path: "processed/monthly" },
    });
    const contents = '[{"result":"approved"}]';
    const delivered = await request(server.base, `${configPath}/deliver`, "POST", {
      fileName: "figma-output.json",
      contentType: "application/json",
      contentBase64: Buffer.from(contents).toString("base64"),
      credentials: {},
    });
    assert.equal(delivered.status, 200);
    assert.equal(delivered.body.location, "processed/monthly/figma-output.json");
    assert.equal(readFileSync(join(outputDirectory, delivered.body.location), "utf8"), contents);

    assert.equal((await request(server.base, configPath, "PUT", {
      destination: "s3",
      settings: { bucket: "decision-test-bucket", region: "us-east-1", prefix: "results" },
      credentials: { accessKeyId: "never-save-this", secretAccessKey: "never-save-this" },
    })).status, 400);
    const s3Config = await request(server.base, configPath, "PUT", {
      destination: "s3", settings: { bucket: "decision-test-bucket", region: "us-east-1", prefix: "results" },
    });
    assert.deepEqual(s3Config.body.settings, { bucket: "decision-test-bucket", region: "us-east-1", prefix: "results" });
    assert.equal(JSON.stringify((await request(server.base, configPath)).body).includes("secretAccessKey"), false);

    const missingApplication = await request(server.base, "/api/applications/999999/output-adapter");
    assert.equal(missingApplication.status, 404);
    assert.equal((await request(server.base, configPath, "DELETE")).body.deleted, 1);
    assert.deepEqual((await request(server.base, configPath)).body, {
      destination: "", settings: {}, updatedAt: null,
    });
    await request(server.base, configPath, "PUT", {
      destination: "directory", settings: { path: "" },
    });
    assert.equal((await request(server.base, "/api/applications/1", "DELETE")).status, 200);
    assert.equal((await request(server.base, configPath)).status, 404);
  } finally {
    if (server?.child.exitCode === null) {
      server.child.kill("SIGTERM");
      await once(server.child, "exit");
    }
    rmSync(dir, { recursive: true, force: true });
  }
});
