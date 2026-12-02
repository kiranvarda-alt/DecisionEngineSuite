import { useEffect, useRef, useState } from "react";
import { readInputFile } from "./adapters.js";

const emptySource = { name: "", fileName: "", primaryKey: "", secondaryKey: "", intervalSeconds: 60 };

function fieldName(field) {
  return typeof field === "string" ? field : field.name;
}

export default function InputSources({ applicationId, adapters, sources, onChange, onPrimarySaved, onRemoveAdapter, onRemoveAll, busy, setBusy }) {
  const [form, setForm] = useState(emptySource);
  const [editing, setEditing] = useState(null);
  const [error, setError] = useState("");
  const [primaryType, setPrimaryType] = useState(sources.primaryType ?? "");
  const [hotDirectory, setHotDirectory] = useState(sources.hotDirectory);
  const [sampleId, setSampleId] = useState(sources.primaryAdapterId ? String(sources.primaryAdapterId) : "");
  const [sampleFile, setSampleFile] = useState(null);
  const [sampleFormat, setSampleFormat] = useState("");
  const sampleInput = useRef(null);
  const path = `/api/applications/${applicationId}/input-sources`;
  const primary = adapters.find((adapter) => adapter.id === sources.primaryAdapterId);
  const selectedSample = adapters.find((adapter) => String(adapter.id) === sampleId);
  const displayedSampleFormat = sampleFile ? sampleFormat : selectedSample?.format ?? "";
  const primaryConfigured = Boolean(primary && sources.primaryType);
  const endpointPath = `/api/applications/${applicationId}/runtime?letter={letter}`;
  const endpointUrl = typeof window !== "undefined"
    ? `${window.location.origin}${endpointPath}`
    : endpointPath;

  useEffect(() => {
    setSampleId(sources.primaryAdapterId ? String(sources.primaryAdapterId) : "");
  }, [sources.primaryAdapterId]);
  useEffect(() => {
    setPrimaryType(sources.primaryType ?? "");
    setHotDirectory(sources.hotDirectory);
  }, [sources.primaryType, sources.hotDirectory]);

  async function send(url, method, body) {
    const response = await fetch(url, {
      method,
      ...(body === undefined ? {} : { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }),
    });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || "Input source request failed.");
    return result;
  }

  async function refresh() {
    onChange(await send(path, "GET"));
  }

  async function savePrimary(event) {
    event.preventDefault();
    setBusy(true);
    setError("");
    try {
      if (!sampleFile && !adapters.some((adapter) => String(adapter.id) === sampleId)) throw new Error("Upload a sample file or select an existing sample.");
      if (sampleFile && !sampleFormat) throw new Error("Choose the input file format.");
      const parsed = sampleFile ? await readInputFile(sampleFile, sampleFormat) : null;
      const result = await send(`/api/applications/${applicationId}/primary-input`, "PUT", {
        type: primaryType,
        hotDirectory: primaryType === "hot_directory" ? hotDirectory : "",
        ...(parsed ? { sample: parsed } : { adapterId: Number(sampleId) }),
      });
      onPrimarySaved(result, sampleFile, parsed);
      setSampleFile(null);
      if (sampleInput.current) sampleInput.current.value = "";
    } catch (requestError) {
      setError(requestError.message);
    } finally {
      setBusy(false);
    }
  }

  async function save(event) {
    event.preventDefault();
    setBusy(true);
    setError("");
    try {
      const original = sources.secondarySources.find((source) => source.id === editing);
      await send(editing === null ? path : `${path}/${editing}`, editing === null ? "POST" : "PUT", {
        ...form, format: original?.fileName === form.fileName ? original.format : "", intervalSeconds: Number(form.intervalSeconds),
      });
      await refresh();
      setEditing(null);
      setForm(emptySource);
    } catch (requestError) {
      setError(requestError.message);
    } finally {
      setBusy(false);
    }
  }

  async function remove(source) {
    if (!window.confirm(`Remove secondary source ${source.name} and its cached data?`)) return;
    setBusy(true);
    setError("");
    try {
      await send(`${path}/${source.id}`, "DELETE");
      await refresh();
      if (editing === source.id) { setEditing(null); setForm(emptySource); }
    } catch (requestError) {
      setError(requestError.message);
    } finally {
      setBusy(false);
    }
  }

  async function refreshStatus() {
    setBusy(true);
    setError("");
    try {
      await refresh();
    } catch (requestError) {
      setError(requestError.message);
    } finally {
      setBusy(false);
    }
  }

  function change(field, value) {
    setForm((current) => ({ ...current, [field]: value }));
  }

  return <section className="input-sources">
    <div className="input-section-heading">
      <div><h3>Primary adapter</h3><p>Choose the entry point and define its input format.</p></div>
      {primary && <span className="input-status-badge">{sources.primaryType === "rest_api" ? "REST API" : "Hot directory"}</span>}
    </div>
    {error && <p className="validation-message invalid" role="alert">{error}</p>}
    <form className="source-form primary-source-form" onSubmit={savePrimary}>
      <div className="primary-fields">
        <label className="field">Primary adapter
          <select value={primaryType} onChange={(event) => setPrimaryType(event.target.value)} required disabled={busy}>
            <option value="">Choose an adapter</option><option value="hot_directory">Hot directory</option><option value="rest_api">REST API</option>
          </select>
        </label>
        <label className="field">{primaryType === "rest_api" ? "Sample request" : "Sample input"}
          <input ref={sampleInput} type="file" accept=".xml,.txt,.csv,.tsv,.json,.parquet,.arrow,.feather" onChange={(event) => { setSampleFile(event.target.files?.[0] ?? null); setSampleFormat(""); if (event.target.files?.length) setSampleId(""); }} disabled={busy} />
          <span className="muted-copy">XML, CSV/TSV, JSON, Parquet or Arrow · 5 MB · 10,000 rows</span>
        </label>
        <label className="field">Input format
          <select value={displayedSampleFormat} onChange={(event) => setSampleFormat(event.target.value)} required={Boolean(sampleFile)} disabled={busy || !sampleFile}>
            <option value="">Choose file first</option><option value="xml">XML</option><option value="delimited">CSV / TSV</option><option value="json">JSON</option><option value="columnar">Columnar</option>
          </select>
          <span className="muted-copy">Controls the generated output format.</span>
        </label>
        {adapters.length > 0 && <label className="field">Saved sample
          <select value={sampleId} onChange={(event) => { setSampleId(event.target.value); setSampleFile(null); if (sampleInput.current) sampleInput.current.value = ""; }} disabled={busy}>
            <option value="">Choose saved sample</option>{adapters.map((adapter) => <option key={adapter.id} value={adapter.id}>{adapter.fileName}</option>)}
          </select>
        </label>}
        {primaryType === "hot_directory" && <label className="field primary-field-wide">Server hot directory
          <input value={hotDirectory} onChange={(event) => setHotDirectory(event.target.value)} placeholder="/absolute/path/to/input-directory" required disabled={busy} />
          <span className="muted-copy">Configuration only; the directory is not monitored.</span>
        </label>}
      </div>
      {primaryType === "rest_api" && <div className="rest-api-config">
        <div className="rest-api-summary">
          <span>REST API</span><span>{primary?.format === "xml" ? "XML" : primary?.format === "json" ? "JSON" : "Select a JSON or XML sample"}</span>
        </div>
        {primaryConfigured && primary?.format && <details open>
          <summary>Endpoint and request details</summary>
          <div className="rest-api-details">
            <label className="field">POST endpoint
              <input readOnly value={`${endpointUrl}&deliver=false`} onFocus={(event) => event.target.select()} />
            </label>
            <ul>
              <li>Use <code>{primary.format === "xml" ? "application/xml" : "application/json"}</code>.</li>
              <li>Replace <code>{"{letter}"}</code> with a letter name or code.</li>
              <li>Set <code>deliver=true</code> to use the configured Output adapter.</li>
              <li>Remote output credentials use the <code>X-Output-Credentials</code> JSON header.</li>
            </ul>
            <p className="input-security-note">No authentication is configured. Restrict access to trusted callers.</p>
          </div>
        </details>}
      </div>}
      <div className="primary-form-footer">
        <span>{primary ? `Current: ${primary.fileName}` : "Configure JSON or XML for REST API use."}</span>
        <button className="button-primary" type="submit" disabled={busy}>{primaryConfigured ? "Save changes" : "Save primary adapter"}</button>
      </div>
    </form>
    {adapters.length > 0 && <details className="saved-input-samples"><summary>Show saved samples ({adapters.length})</summary><div className="adapter-list">{adapters.map((adapter) => <article className="adapter-item" key={adapter.id}><div className="adapter-item-head"><div><h3>{adapter.fileName}</h3><p>{adapter.format} · {adapter.records.length.toLocaleString()} rows · {adapter.fields.length} fields</p></div><button className="button-secondary" type="button" onClick={() => onRemoveAdapter(adapter)} disabled={busy}>Remove</button></div><details><summary>Show fields ({adapter.fields.length})</summary><div className="field-chips">{adapter.fields.map((field) => <span className="field-chip" key={fieldName(field)}>{fieldName(field)}{typeof field === "object" && field.isArray && <span className="array-field-indicator">Array</span>}</span>)}</div></details><details><summary>Preview first row</summary><pre>{JSON.stringify(adapter.records[0], null, 2)}</pre></details></article>)}</div><button className="button-secondary" type="button" onClick={onRemoveAll} disabled={busy}>Remove all samples</button></details>}
    {!primaryConfigured && !sources.secondarySources.length && <p className="muted-copy">Add the primary adapter to configure secondary adapters.</p>}
    {(primaryConfigured || sources.secondarySources.length > 0) && <>
    <h3>Secondary adapters</h3>
    {!primaryConfigured && <p className="validation-message invalid" role="alert">Finish configuring the primary adapter before adding or editing secondary adapters.</p>}
    {!sources.directoryConfigured && <p className="validation-message invalid" role="alert">Set SECONDARY_SOURCE_DIRECTORY to an absolute, dedicated server directory and restart the API before adding files.</p>}
    <p className="muted-copy">Only directory sources are available. Choose individual file names directly inside the configured server directory, not paths. Files are cached for future use and are not used in validation or execution yet. Only trusted users should have access: authentication is not yet implemented.</p>
    <form className="source-form" onSubmit={save}>
      <h3>{editing === null ? "Add secondary file source" : "Edit secondary file source"}</h3>
      <label className="field">Secondary adapter<select defaultValue="directory" disabled={busy}><option value="directory">Directory</option></select></label>
      <div className="field-row">
        <label className="field">Source name<input value={form.name} onChange={(event) => change("name", event.target.value)} placeholder="e.g. Customer" pattern="[A-Za-z][A-Za-z0-9_]{0,63}" title="Start with a letter; use only letters, numbers, and underscores." required disabled={busy} /></label>
        <label className="field">Server file name<input value={form.fileName} onChange={(event) => change("fileName", event.target.value)} placeholder="e.g. customers.json" required disabled={busy} /></label>
      </div>
      <label className="field">Refresh interval (seconds)<input type="number" min="5" max="86400" step="1" value={form.intervalSeconds} onChange={(event) => change("intervalSeconds", event.target.value)} required disabled={busy} /></label>
      <div className="field-row">
        <label className="field">Primary matching field<select value={form.primaryKey} onChange={(event) => change("primaryKey", event.target.value)} required disabled={busy || !primary}><option value="">Choose a field</option>{primary?.fields.map((field) => <option key={fieldName(field)} value={fieldName(field)}>{fieldName(field)}</option>)}</select></label>
        <label className="field">Secondary matching field<input value={form.secondaryKey} onChange={(event) => change("secondaryKey", event.target.value)} placeholder="Field name in the file" required disabled={busy} /></label>
      </div>
      <div className="rule-actions"><button className="button-primary" type="submit" disabled={busy || !primaryConfigured || !sources.directoryConfigured}>{editing === null ? "Add source" : "Save source"}</button>{editing !== null && <button className="button-secondary" type="button" onClick={() => { setEditing(null); setForm(emptySource); }} disabled={busy}>Cancel edit</button>}</div>
    </form>
    <div className="adapter-item-head"><h3>Secondary sources ({sources.secondarySources.length})</h3><button className="button-secondary" type="button" onClick={refreshStatus} disabled={busy}>Refresh status</button></div>
    <div className="adapter-list">{sources.secondarySources.map((source) => <article className="adapter-item" key={source.id}>
      <div className="adapter-item-head"><div><h3>{source.name}</h3><p>{source.fileName} · {source.format} · {source.rowCount.toLocaleString()} cached rows · every {source.intervalSeconds}s</p><p>Match {source.primaryKey} to {source.secondaryKey} · Last successful refresh: {new Date(source.lastSuccessAt).toLocaleString()}</p></div><div className="adapter-item-actions"><button className="button-secondary" type="button" disabled={busy} onClick={() => { setEditing(source.id); setForm({ name: source.name, fileName: source.fileName, primaryKey: source.primaryKey, secondaryKey: source.secondaryKey, intervalSeconds: source.intervalSeconds }); }}>Edit</button><button className="button-secondary" type="button" disabled={busy} onClick={() => remove(source)}>Remove</button></div></div>
      {source.lastError && <p className="validation-message invalid" role="alert">Last refresh failed: {source.lastError} Cached data is retained. Checked {new Date(source.lastCheckedAt).toLocaleString()}.</p>}
      <details><summary>Show fields ({source.fields.length})</summary><div className="field-chips">{source.fields.map((field) => <span className="field-chip" key={fieldName(field)}>{fieldName(field)}</span>)}</div></details>
    </article>)}</div>
    </>}
  </section>;
}
