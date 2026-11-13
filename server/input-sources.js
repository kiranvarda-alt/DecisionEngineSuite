import { constants } from "node:fs";
import { open, realpath } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { readInputFile } from "../src/adapters.js";

const MAX_FILE_BYTES = 5_000_000;

function sourceError(message, status = 400) {
  return Object.assign(new Error(message), { status });
}

function fieldNames(fields) {
  return fields.map((field) => typeof field === "string" ? field : field.name);
}

export function createInputSources(database, directory) {
  database.exec(`
    CREATE TABLE IF NOT EXISTS primary_input_sources (
      application_id INTEGER PRIMARY KEY REFERENCES applications(id) ON DELETE CASCADE,
      adapter_id INTEGER NOT NULL REFERENCES input_adapters(id) ON DELETE CASCADE
    );
    CREATE TABLE IF NOT EXISTS secondary_file_sources (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      application_id INTEGER NOT NULL REFERENCES applications(id) ON DELETE CASCADE,
      name TEXT NOT NULL COLLATE NOCASE,
      file_name TEXT NOT NULL,
      format TEXT NOT NULL,
      primary_key TEXT NOT NULL,
      secondary_key TEXT NOT NULL,
      interval_seconds INTEGER NOT NULL CHECK (interval_seconds BETWEEN 5 AND 86400),
      fields_json TEXT NOT NULL CHECK (json_valid(fields_json)),
      records_json TEXT NOT NULL CHECK (json_valid(records_json)),
      last_success_at TEXT NOT NULL,
      last_checked_at TEXT NOT NULL,
      last_error TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE (application_id, name)
    );
  `);
  const primaryColumns = database.prepare("PRAGMA table_info(primary_input_sources)").all();
  if (!primaryColumns.some((column) => column.name === "adapter_type")) {
    database.exec("ALTER TABLE primary_input_sources ADD COLUMN adapter_type TEXT CHECK (adapter_type IN ('hot_directory', 'rest_api'))");
  }
  if (!primaryColumns.some((column) => column.name === "hot_directory")) {
    database.exec("ALTER TABLE primary_input_sources ADD COLUMN hot_directory TEXT NOT NULL DEFAULT ''");
  }
  const primary = database.prepare("SELECT adapter_id, adapter_type, hot_directory FROM primary_input_sources WHERE application_id = ?");
  const adapter = database.prepare("SELECT * FROM input_adapters WHERE id = ? AND application_id = ?");
  const sources = database.prepare("SELECT * FROM secondary_file_sources WHERE application_id = ? ORDER BY id");
  const allSources = database.prepare("SELECT * FROM secondary_file_sources ORDER BY id");
  const findSource = database.prepare("SELECT * FROM secondary_file_sources WHERE id = ? AND application_id = ?");
  const findById = database.prepare("SELECT * FROM secondary_file_sources WHERE id = ?");
  const timers = new Map();
  const refreshing = new Set();
  const activeRefreshes = new Set();
  let stopped = false;

  function serialize(row) {
    return {
      id: row.id, name: row.name, fileName: row.file_name, format: row.format,
      primaryKey: row.primary_key, secondaryKey: row.secondary_key, intervalSeconds: row.interval_seconds,
      fields: JSON.parse(row.fields_json), rowCount: JSON.parse(row.records_json).length,
      lastSuccessAt: row.last_success_at, lastCheckedAt: row.last_checked_at, lastError: row.last_error,
    };
  }

  async function loadFile(fileName, format) {
    if (!directory || !isAbsolute(directory)) throw sourceError("SECONDARY_SOURCE_DIRECTORY must be set to an absolute server directory.", 503);
    if (typeof fileName !== "string" || !fileName.trim() || fileName !== fileName.trim()
      || fileName.length > 255 || fileName === "." || fileName === ".." || /[/\\\0]/.test(fileName)) {
      throw sourceError("Enter a file name directly inside the configured source directory.");
    }
    if (!["", "xml", "delimited", "json", "columnar"].includes(format)) throw sourceError("Choose a supported file format.");
    let root;
    try {
      root = await realpath(directory);
    } catch (error) {
      if (["ENOENT", "ENOTDIR", "EACCES"].includes(error.code)) throw sourceError("The configured secondary source directory is not available.", 503);
      throw error;
    }
    let file;
    try {
      file = await open(join(root, fileName), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    } catch (error) {
      if (["ENOENT", "ELOOP", "EACCES", "ENOTDIR"].includes(error.code)) throw sourceError("The secondary file is unavailable, inaccessible, or a symbolic link.");
      throw error;
    }
    try {
      const stat = await file.stat();
      if (!stat.isFile()) throw sourceError("The secondary source must be a regular file.");
      if (stat.size > MAX_FILE_BYTES) throw sourceError("Secondary files must be 5 MB or smaller.");
      const buffer = Buffer.alloc(MAX_FILE_BYTES + 1);
      let total = 0;
      while (total < buffer.length) {
        const { bytesRead } = await file.read(buffer, total, buffer.length - total, null);
        if (!bytesRead) break;
        total += bytesRead;
      }
      if (total > MAX_FILE_BYTES) throw sourceError("Secondary files must be 5 MB or smaller.");
      let parsed;
      try {
        parsed = await readInputFile(new File([buffer.subarray(0, total)], fileName), format);
      } catch (error) {
        throw sourceError(`Secondary file could not be parsed: ${error.message}`);
      }
      if (parsed.fields.length > 500 || fieldNames(parsed.fields).some((name) => name.length > 500)) {
        throw sourceError("Secondary files may contain at most 500 fields, each at most 500 characters.");
      }
      return parsed;
    } finally {
      await file.close();
    }
  }

  function validateSettings(applicationId, body) {
    if (!body || typeof body !== "object" || Array.isArray(body)
      || typeof body.name !== "string" || !/^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(body.name)
      || ["constructor", "prototype"].includes(body.name.toLowerCase())
      || typeof body.primaryKey !== "string" || !body.primaryKey
      || typeof body.secondaryKey !== "string" || !body.secondaryKey
      || !Number.isInteger(body.intervalSeconds) || body.intervalSeconds < 5 || body.intervalSeconds > 86400) {
      throw sourceError("Provide a source name, matching fields, and a refresh interval from 5 to 86400 seconds.");
    }
    const selected = primary.get(applicationId);
    if (!selected) throw sourceError("Choose a primary input sample before adding a secondary source.", 409);
    const sample = adapter.get(selected.adapter_id, applicationId);
    if (!sample || !fieldNames(JSON.parse(sample.fields_json)).includes(body.primaryKey)) {
      throw sourceError("Choose a primary matching field from the primary sample.");
    }
  }

  function schedule(row, delay = row.interval_seconds * 1000) {
    clearTimeout(timers.get(row.id));
    if (stopped) return;
    const timer = setTimeout(() => {
      const task = refresh(row.id).catch((error) => console.error(`Secondary source ${row.id} refresh failed:`, error));
      activeRefreshes.add(task);
      task.finally(() => activeRefreshes.delete(task));
    }, delay);
    timer.unref();
    timers.set(row.id, timer);
  }

  async function refresh(id) {
    timers.delete(id);
    const source = findById.get(id);
    if (!source || stopped || refreshing.has(id)) return;
    refreshing.add(id);
    try {
      const parsed = await loadFile(source.file_name, source.format);
      if (!fieldNames(parsed.fields).includes(source.secondary_key)) throw sourceError(`Secondary matching field "${source.secondary_key}" is missing.`);
      const now = new Date().toISOString();
      database.prepare(`UPDATE secondary_file_sources SET fields_json = ?, records_json = ?, last_success_at = ?, last_checked_at = ?, last_error = NULL
        WHERE id = ? AND updated_at = ?`).run(JSON.stringify(parsed.fields), JSON.stringify(parsed.records), now, now, id, source.updated_at);
    } catch (error) {
      const message = error.status ? error.message : "Unexpected error refreshing the secondary source.";
      database.prepare("UPDATE secondary_file_sources SET last_checked_at = ?, last_error = ? WHERE id = ? AND updated_at = ?")
        .run(new Date().toISOString(), message, id, source.updated_at);
      console.error(`Secondary source ${id} refresh failed:`, error);
    } finally {
      refreshing.delete(id);
      if (!stopped) {
        const current = findById.get(id);
        if (current && !timers.has(id)) schedule(current);
      }
    }
  }

  for (const source of allSources.all()) schedule(source, 0);

  return {
    get(applicationId) {
      const selected = primary.get(applicationId);
      return {
        primaryAdapterId: selected?.adapter_id ?? null,
        primaryType: selected?.adapter_type ?? null,
        hotDirectory: selected?.hot_directory ?? "",
        secondarySources: sources.all(applicationId).map(serialize),
        directoryConfigured: Boolean(directory && isAbsolute(directory)),
      };
    },
    setPrimary(applicationId, adapterId, settings) {
      if (adapterId === null) {
        if (sources.all(applicationId).length) throw sourceError("Remove secondary sources before clearing the primary sample.", 409);
        database.prepare("DELETE FROM primary_input_sources WHERE application_id = ?").run(applicationId);
        return;
      }
      if (!Number.isSafeInteger(adapterId)) throw sourceError("Choose a valid primary sample.");
      const sample = adapter.get(adapterId, applicationId);
      if (!sample) throw sourceError("Primary sample not found.", 404);
      if (settings !== undefined && (!settings || !["hot_directory", "rest_api"].includes(settings.type)
        || (settings.type === "hot_directory" && (typeof settings.hotDirectory !== "string"
          || settings.hotDirectory !== settings.hotDirectory.trim() || !isAbsolute(settings.hotDirectory)
          || settings.hotDirectory.length > 2048 || settings.hotDirectory.includes("\0"))))) {
        throw sourceError("Choose a primary adapter type and provide an absolute server directory for a hot directory.");
      }
      const fields = fieldNames(JSON.parse(sample.fields_json));
      if (sources.all(applicationId).some((source) => !fields.includes(source.primary_key))) {
        throw sourceError("The sample is missing a matching field used by a secondary source.", 409);
      }
      const previous = primary.get(applicationId);
      const type = settings?.type ?? previous?.adapter_type ?? null;
      const hotDirectory = settings ? (settings.type === "hot_directory" ? settings.hotDirectory : "") : previous?.hot_directory ?? "";
      database.prepare(`INSERT INTO primary_input_sources (application_id, adapter_id, adapter_type, hot_directory) VALUES (?, ?, ?, ?)
        ON CONFLICT(application_id) DO UPDATE SET adapter_id = excluded.adapter_id, adapter_type = excluded.adapter_type, hot_directory = excluded.hot_directory`)
        .run(applicationId, adapterId, type, hotDirectory);
    },
    async add(applicationId, body) {
      validateSettings(applicationId, body);
      const parsed = await loadFile(body.fileName, body.format ?? "");
      if (!fieldNames(parsed.fields).includes(body.secondaryKey)) throw sourceError("Choose a secondary matching field from the file.");
      validateSettings(applicationId, body);
      const now = new Date().toISOString();
      let result;
      try {
        result = database.prepare(`INSERT INTO secondary_file_sources
          (application_id, name, file_name, format, primary_key, secondary_key, interval_seconds, fields_json, records_json, last_success_at, last_checked_at, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
          applicationId, body.name, body.fileName, parsed.format, body.primaryKey, body.secondaryKey, body.intervalSeconds,
          JSON.stringify(parsed.fields), JSON.stringify(parsed.records), now, now, now, now,
        );
      } catch (error) {
        if (error.code === "ERR_SQLITE_ERROR" && error.errcode === 2067) throw sourceError("A secondary source with that name already exists.", 409);
        throw error;
      }
      const row = findById.get(result.lastInsertRowid);
      schedule(row);
      return serialize(row);
    },
    async update(applicationId, id, body) {
      const current = findSource.get(id, applicationId);
      if (!current) throw sourceError("Secondary source not found.", 404);
      validateSettings(applicationId, body);
      const parsed = await loadFile(body.fileName, body.format ?? "");
      if (!fieldNames(parsed.fields).includes(body.secondaryKey)) throw sourceError("Choose a secondary matching field from the file.");
      validateSettings(applicationId, body);
      const latest = findSource.get(id, applicationId);
      if (!latest || latest.updated_at !== current.updated_at) throw sourceError("The secondary source changed. Reload it before saving.", 409);
      const now = new Date(Math.max(Date.now(), Date.parse(current.updated_at) + 1)).toISOString();
      try {
        database.prepare(`UPDATE secondary_file_sources SET name = ?, file_name = ?, format = ?, primary_key = ?, secondary_key = ?,
          interval_seconds = ?, fields_json = ?, records_json = ?, last_success_at = ?, last_checked_at = ?, last_error = NULL, updated_at = ?
          WHERE id = ? AND application_id = ?`).run(
          body.name, body.fileName, parsed.format, body.primaryKey, body.secondaryKey, body.intervalSeconds,
          JSON.stringify(parsed.fields), JSON.stringify(parsed.records), now, now, now, id, applicationId,
        );
      } catch (error) {
        if (error.code === "ERR_SQLITE_ERROR" && error.errcode === 2067) throw sourceError("A secondary source with that name already exists.", 409);
        throw error;
      }
      const row = findById.get(id);
      schedule(row);
      return serialize(row);
    },
    remove(applicationId, id) {
      const row = findSource.get(id, applicationId);
      if (!row) throw sourceError("Secondary source not found.", 404);
      database.prepare("DELETE FROM secondary_file_sources WHERE id = ? AND application_id = ?").run(id, applicationId);
      clearTimeout(timers.get(id));
      timers.delete(id);
    },
    assertCanRemoveAdapter(applicationId, adapterId) {
      if (primary.get(applicationId)?.adapter_id === adapterId && sources.all(applicationId).length) {
        throw sourceError("Remove secondary sources before deleting their primary sample.", 409);
      }
    },
    async stop() {
      stopped = true;
      for (const timer of timers.values()) clearTimeout(timer);
      timers.clear();
      await Promise.all(activeRefreshes);
    },
  };
}
