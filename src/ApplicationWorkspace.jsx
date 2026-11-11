import { useEffect, useMemo, useState } from "react";
import { exportProcessedXml, exportRecords, readInputFile } from "./adapters.js";
import { processRule } from "./ruleEngine.js";

const tabs = ["Decision engine rules", "Input adapters", "Output adapters"];

function safeFileName(value) {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/(^-|-$)/g, "") || "application";
}

function AdapterFormat({ format }) {
  return format === "columnar" ? "Columnar (Parquet / Arrow)" : format[0].toUpperCase() + format.slice(1);
}

function AdapterField({ field }) {
  const name = typeof field === "string" ? field : field.name;
  const isArray = typeof field === "object" && field.isArray;
  return <span className="field-chip" title={isArray ? `${name} (array)` : name}>{name}{isArray && <span className="array-field-indicator">Array</span>}</span>;
}

function ApplicationWorkspace({ applicationId }) {
  const [application, setApplication] = useState(null);
  const [activeTab, setActiveTab] = useState(tabs[0]);
  const [rules, setRules] = useState([]);
  const [adapters, setAdapters] = useState([]);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [converting, setConverting] = useState(false);
  const [testing, setTesting] = useState(false);
  const [message, setMessage] = useState("");
  const [mode, setMode] = useState("new");
  const [selectedRule, setSelectedRule] = useState("");
  const [variableName, setVariableName] = useState("");
  const [outputRootPath, setOutputRootPath] = useState("");
  const [ruleName, setRuleName] = useState("");
  const [description, setDescription] = useState("");
  const [jsonRule, setJsonRule] = useState("");
  const [showJson, setShowJson] = useState(false);
  const [testFile, setTestFile] = useState(null);
  const [outputFormat, setOutputFormat] = useState("json");
  const [parseError, setParseError] = useState("");
  const [inputFormat, setInputFormat] = useState("");
  const [validation, setValidation] = useState(null);
  const [processedRecords, setProcessedRecords] = useState(null);
  const records = useMemo(() => adapters.flatMap((adapter) => adapter.records), [adapters]);
  const outputRecords = processedRecords ?? records;
  const inputFields = useMemo(() => [...new Set(adapters.flatMap((adapter) => adapter.fields.map((field) => typeof field === "string" ? field : field.name)))].sort(), [adapters]);
  const outputRootPathSuggestions = testFile?.outputRootPaths ?? [];
  const [rootPathSuggestionsOpen, setRootPathSuggestionsOpen] = useState(false);
  const [activeRootPathSuggestion, setActiveRootPathSuggestion] = useState(-1);
  const matchingRootPathSuggestions = outputRootPathSuggestions.filter((path) => path.toLowerCase().includes(outputRootPath.trim().toLowerCase()));
  const descriptionToken = description.match(/[\w.-]+$/)?.[0] ?? "";
  const descriptionFieldSuggestions = useMemo(() => {
    if (!descriptionToken) return [];
    const fields = [...new Set([...inputFields, ...(testFile?.fields ?? [])])];
    return fields.filter((field) => {
      const leaf = field.split(".").at(-1);
      return field.toLowerCase().startsWith(descriptionToken.toLowerCase())
        || leaf.toLowerCase().startsWith(descriptionToken.toLowerCase());
    }).slice(0, 12);
  }, [descriptionToken, inputFields, testFile]);

  useEffect(() => {
    let active = true;
    Promise.all([
      fetch("/api/applications").then((response) => {
        if (!response.ok) throw new Error("Could not load the application.");
        return response.json();
      }),
      fetch(`/api/applications/${applicationId}/rules`).then((response) => {
        if (!response.ok) throw new Error("Could not load decision rules.");
        return response.json();
      }),
      fetch(`/api/applications/${applicationId}/input-adapters`).then((response) => {
        if (!response.ok) throw new Error("Could not load input adapters.");
        return response.json();
      }),
    ]).then(([applications, savedRules, savedAdapters]) => {
      if (!active) return;
      const current = applications.find((item) => item.id === Number(applicationId));
      if (!current) throw new Error("This application could not be found.");
      setApplication(current);
      setRules(savedRules);
      setAdapters(savedAdapters);
      document.title = `${current.name} | Decision Engine Suite`;
    }).catch((error) => {
      if (active) setMessage(error.message);
    }).finally(() => {
      if (active) setLoading(false);
    });
    return () => { active = false; };
  }, [applicationId]);

  useEffect(() => {
    if (!message) return undefined;
    const timer = window.setTimeout(() => setMessage(""), 5000);
    return () => window.clearTimeout(timer);
  }, [message]);

  function chooseMode(nextMode) {
    setMode(nextMode);
    setProcessedRecords(null);
    if (nextMode === "new") {
      setSelectedRule("");
      setVariableName("");
      setOutputRootPath("");
      setRuleName("");
      setDescription("");
      setJsonRule("");
      setShowJson(false);
      setTestFile(null);
      setValidation(null);
    } else if (rules.length) {
      selectRule(String(rules[0].id));
    }
  }

  function selectRule(id) {
    setSelectedRule(id);
    setProcessedRecords(null);
    const rule = rules.find((item) => String(item.id) === id);
    if (!rule) return;
    setVariableName(rule.variableName);
    setOutputRootPath(rule.outputRootPath ?? "");
    setRuleName(rule.ruleName);
    setDescription(rule.description);
    setJsonRule(JSON.stringify(rule.ruleJson, null, 2));
    setShowJson(false);
    setValidation(null);
  }

  async function convertDescription() {
    const outputField = variableName.trim();
    if (!outputField || !ruleName.trim() || !description.trim()) {
      throw new Error("New field name, rule name, and rule description are required.");
    }
    const response = await fetch(`/api/applications/${applicationId}/convert-rule`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        variableName: outputField,
        ruleName: ruleName.trim(),
        description: description.trim(),
        inputFields: testFile ? testFile.fields : inputFields,
      }),
    });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || "Copilot could not convert this rule.");
    return result.ruleJson;
  }

  async function toggleJsonView() {
    if (showJson) {
      setShowJson(false);
      return;
    }
    setConverting(true);
    try {
      if (!jsonRule.trim()) setJsonRule(JSON.stringify(await convertDescription(), null, 2));
      setShowJson(true);
    } catch (error) {
      setMessage(error.message);
    } finally {
      setConverting(false);
    }
  }

  function changeDescription(value) {
    setDescription(value);
    setJsonRule("");
    setValidation(null);
    setProcessedRecords(null);
  }

  function insertDescriptionField(field) {
    const typedToken = description.match(/[\w.-]+$/)?.[0] ?? "";
    changeDescription(`${description.slice(0, description.length - typedToken.length)}${field} `);
  }

  function parseRule(source = jsonRule) {
    let parsed;
    try {
      parsed = JSON.parse(source);
    } catch {
      throw new Error("The rule JSON has a formatting error. Check that the braces, commas, and quotation marks are complete.");
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("The rule must be a JSON object.");
    if (!parsed.condition || typeof parsed.condition !== "object" || Array.isArray(parsed.condition)
      || !parsed.action || typeof parsed.action !== "object" || Array.isArray(parsed.action)) {
      throw new Error("The rule needs both a condition and an action.");
    }
    return parsed;
  }

  async function explainValidationError(error, ruleJson) {
    try {
      const response = await fetch(`/api/applications/${applicationId}/explain-rule-error`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          ruleName: ruleName.trim(),
          description: description.trim(),
          ruleJson,
          inputFields: testFile?.fields ?? inputFields,
          error: error.message,
        }),
      });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error || "Copilot could not explain the error.");
      return result.explanation;
    } catch (explanationError) {
      return `Copilot could not explain this error: ${explanationError.message}`;
    }
  }

  function validateOutputField() {
    const name = variableName.trim();
    if (!/^[A-Za-z_][A-Za-z0-9_.-]*$/.test(name)) {
      throw new Error("New field name must start with a letter or underscore and contain only letters, numbers, underscores, dots, or hyphens.");
    }
    const path = outputRootPath.trim();
    if (path.length > 500 || (path && !/^[A-Za-z_][A-Za-z0-9_:-]*(?:\[\*\])?(?:\.[A-Za-z_][A-Za-z0-9_:-]*(?:\[\*\])?)*$/.test(path))) {
      throw new Error("XML root path must contain dot-separated element names from the uploaded XML.");
    }
    if (path.split(".").some((part) => ["__proto__", "prototype", "constructor"].includes(part.replace(/\[\*\]$/, ""))) || ["__proto__", "prototype", "constructor"].includes(name)) {
      throw new Error("XML root path and new field name cannot use reserved property names.");
    }
    if (path && !testFile?.outputRootPaths.includes(path)) {
      throw new Error("Choose an XML root path from the uploaded file's suggestions.");
    }
    const targetPath = `${path ? `${path}.` : ""}${name}`.replace(/\[\*\]/g, "");
    if (testFile?.fields.some((field) => field.replace(/\[\*\]/g, "") === targetPath)) {
      throw new Error(`The input XML already contains "${name}" at "${path || "record root"}". Choose another field name or root path.`);
    }
    return name;
  }

  function chooseRootPathSuggestion(path) {
    setOutputRootPath(path);
    setRootPathSuggestionsOpen(false);
    setActiveRootPathSuggestion(-1);
    setValidation(null);
    setProcessedRecords(null);
  }

  function handleRootPathKeyDown(event) {
    if (event.key === "Escape") {
      setRootPathSuggestionsOpen(false);
      setActiveRootPathSuggestion(-1);
    } else if (event.key === "ArrowDown" && matchingRootPathSuggestions.length) {
      event.preventDefault();
      setRootPathSuggestionsOpen(true);
      setActiveRootPathSuggestion((index) => (index + 1) % matchingRootPathSuggestions.length);
    } else if (event.key === "ArrowUp" && matchingRootPathSuggestions.length) {
      event.preventDefault();
      setRootPathSuggestionsOpen(true);
      setActiveRootPathSuggestion((index) => index <= 0 ? matchingRootPathSuggestions.length - 1 : index - 1);
    } else if (event.key === "Enter" && rootPathSuggestionsOpen && activeRootPathSuggestion >= 0) {
      event.preventDefault();
      chooseRootPathSuggestion(matchingRootPathSuggestions[activeRootPathSuggestion]);
    }
  }

  async function selectTestFile(event) {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file) return;
    try {
      if (!file.name.toLowerCase().endsWith(".xml")) throw new Error("Choose an XML file to test the rule.");
      const parsed = await readInputFile(file, "xml");
      const fields = parsed.fields.map((field) => typeof field === "string" ? field : field.name);
      if (fields.length > 500) throw new Error("The XML file contains more than 500 fields; simplify the file and upload it again.");
      if (fields.some((field) => field.length > 500)) throw new Error("An XML field name is longer than 500 characters and cannot be sent to Copilot.");
      setTestFile({ file, fileName: file.name, records: parsed.records, fields, outputRootPaths: parsed.outputRootPaths ?? [] });
      setProcessedRecords(null);
      setValidation(null);
      setJsonRule("");
      setMessage(`${file.name} loaded with ${parsed.records.length} record${parsed.records.length === 1 ? "" : "s"}.`);
    } catch (error) {
      setTestFile(null);
      setProcessedRecords(null);
      setValidation({ valid: false, error: error.message });
      setMessage(error.message);
    }
  }

  async function validateRule() {
    setTesting(true);
    let ruleJsonForExplanation = jsonRule.trim();
    try {
      if (!testFile) throw new Error("Upload an XML file before validating the rule.");
      if (!variableName.trim() || !ruleName.trim() || !description.trim()) {
        throw new Error("New field name, rule name, and rule description are required.");
      }
      const outputField = validateOutputField();
      const source = ruleJsonForExplanation || JSON.stringify(await convertDescription());
      ruleJsonForExplanation = source;
      const parsed = parseRule(source);
      if (!jsonRule.trim()) setJsonRule(JSON.stringify(parsed, null, 2));
      const result = processRule(testFile.records, parsed, outputField);
      setProcessedRecords(result.records);
      let explanation;
      if (result.matched === 0) {
        explanation = await explainValidationError(
          new Error(`The rule completed successfully but did not match any of the ${result.total} input records. Check whether the condition field, comparison, and expected value match the uploaded XML.`),
          parsed,
        );
      }
      setValidation({ valid: true, ...result, explanation });
      setMessage(result.matched === 0
        ? "The rule matched no records. Copilot provided an explanation."
        : `Rule processed ${result.total} records; ${result.matched} matched. Added "${result.resultField}" at "${outputRootPath.trim() || "record root"}".`);
    } catch (error) {
      setProcessedRecords(null);
      const explainable = Boolean(testFile && description.trim() && ruleJsonForExplanation);
      const explanation = explainable ? await explainValidationError(error, ruleJsonForExplanation) : undefined;
      setValidation({ valid: false, error: error.message, explanation });
      setMessage(explainable ? "Copilot explained why the rule could not be validated." : error.message);
    } finally {
      setTesting(false);
    }
  }

  async function saveRule(event) {
    event.preventDefault();
    let parsed;
    try {
      parsed = parseRule();
    } catch (error) {
      setValidation({ valid: false, error: error.message });
      setMessage(error.message);
      return;
    }
    if (!variableName.trim() || !ruleName.trim() || !description.trim()) {
      setMessage("Variable name, rule name, and description are required.");
      return;
    }
    setBusy(true);
    try {
      const editing = mode === "existing" && selectedRule;
      const response = await fetch(editing ? `/api/rules/${selectedRule}` : `/api/applications/${applicationId}/rules`, {
        method: editing ? "PUT" : "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ variableName, outputRootPath, ruleName, description, ruleJson: parsed }),
      });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error || "Rule could not be saved.");
      setRules((items) => editing ? items.map((item) => item.id === result.id ? result : item) : [result, ...items]);
      setMode("existing");
      setSelectedRule(String(result.id));
      setValidation(null);
      setMessage("Rule saved to the database.");
    } catch (error) {
      setMessage(error.message);
    } finally {
      setBusy(false);
    }
  }

  async function uploadFiles(event) {
    const files = Array.from(event.target.files ?? []);
    event.target.value = "";
    if (!files.length) return;
    if (!inputFormat) {
      setParseError("Choose a file type before uploading.");
      return;
    }
    const selectedFormat = inputFormat;
    setBusy(true);
    setParseError("");
    const added = [];
    try {
      for (const file of files) {
        const parsed = await readInputFile(file, selectedFormat);
        const response = await fetch(`/api/applications/${applicationId}/input-adapters`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(parsed),
        });
        const result = await response.json();
        if (!response.ok) throw new Error(result.error || `Could not save ${file.name}.`);
        added.push(result);
      }
      setAdapters((items) => [...added.reverse(), ...items]);
      setProcessedRecords(null);
      setMessage(`${added.length} input ${added.length === 1 ? "adapter" : "adapters"} saved with their fields and rows.`);
    } catch (error) {
      setParseError(error.message);
      if (added.length) setAdapters((items) => [...added.reverse(), ...items]);
    } finally {
      setBusy(false);
    }
  }

  async function removeAdapter(adapter) {
    if (!window.confirm(`Remove ${adapter.fileName} and its imported fields and rows?`)) return;
    setBusy(true);
    try {
      const response = await fetch(`/api/applications/${applicationId}/input-adapters/${adapter.id}`, { method: "DELETE" });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error || "Input adapter could not be removed.");
      setAdapters((items) => items.filter((item) => item.id !== adapter.id));
      setProcessedRecords(null);
      setMessage(`${adapter.fileName} and its imported fields were removed.`);
    } catch (error) {
      setMessage(error.message);
    } finally {
      setBusy(false);
    }
  }

  async function removeAllAdapters() {
    if (!window.confirm(`Remove all ${adapters.length} input adapters and their imported fields and rows?`)) return;
    setBusy(true);
    try {
      const response = await fetch(`/api/applications/${applicationId}/input-adapters`, { method: "DELETE" });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error || "Input adapters could not be removed.");
      setAdapters([]);
      setProcessedRecords(null);
      setMessage(`${result.deleted} input adapters and their imported fields were removed.`);
    } catch (error) {
      setMessage(error.message);
    } finally {
      setBusy(false);
    }
  }

  async function generateOutput() {
    try {
      if (!processedRecords) throw new Error("Upload an XML test file and validate a rule before generating output.");
      const output = await exportRecords(outputRecords, outputFormat);
      const url = URL.createObjectURL(output.blob);
      const anchor = document.createElement("a");
      anchor.href = url;
      anchor.download = `${safeFileName(application?.name ?? "application")}-output.${output.extension}`;
      anchor.click();
      URL.revokeObjectURL(url);
      setMessage(`${outputRecords.length} processed records exported.`);
    } catch (error) {
      setMessage(error.message);
    }
  }

  async function downloadProcessedXml() {
    try {
      if (!processedRecords || !testFile) throw new Error("Validate a rule against an uploaded XML file first.");
      const output = await exportProcessedXml(testFile.file, processedRecords, variableName.trim(), outputRootPath.trim());
      const url = URL.createObjectURL(output.blob);
      const anchor = document.createElement("a");
      anchor.href = url;
      anchor.download = `${safeFileName(testFile.fileName.replace(/\.xml$/i, ""))}-updated.xml`;
      anchor.click();
      window.setTimeout(() => URL.revokeObjectURL(url), 0);
      setMessage(`Downloaded XML with the "${variableName.trim()}" field added at "${outputRootPath.trim() || "record root"}".`);
    } catch (error) {
      setMessage(error.message);
    }
  }

  if (loading) return <main className="workspace-state">Loading application workspace...</main>;
  if (!application) return <main className="workspace-state"><p>{message || "Application unavailable."}</p><button className="button-secondary" type="button" onClick={() => window.close()}>Close window</button></main>;

  return <main className="application-workspace">
    <header className="detail-topbar"><a className="detail-brand" href="/" target="_self"><span className="brand-mark">DE</span><span>Decision Engine Suite</span></a><div className="detail-breadcrumb"><a href="/">Applications</a><span>/</span><strong>{application.name}</strong></div><span className={`status ${application.status.toLowerCase()}`}>{application.status}</span></header>
    <section className="detail-content">
      <div className="detail-heading"><div className="detail-app-icon">{application.icon}</div><div><div className="eyebrow">Application workspace</div><h1>{application.name}</h1><p>{application.category} · {application.owner}</p></div></div>
      <div className="workspace-tabs" role="tablist" aria-label={`${application.name} settings`}>
        {tabs.map((tab) => <button key={tab} type="button" role="tab" aria-selected={activeTab === tab} className={`workspace-tab${activeTab === tab ? " active" : ""}`} onClick={() => setActiveTab(tab)}>{tab}</button>)}
      </div>

      {activeTab === tabs[0] && <section className="workspace-panel" role="tabpanel">
        <div className="panel-heading"><div><h2>Decision engine rules</h2><p>Define business rules and validate their JSON before saving.</p></div><span className="saved-count">{rules.length} saved</span></div>
        <form className="rule-layout" onSubmit={saveRule}>
          <div className="rule-editor">
            <label className="field">Rule mode<select value={mode} onChange={(event) => chooseMode(event.target.value)}><option value="new">New rule</option><option value="existing" disabled={!rules.length}>Existing rule</option></select></label>
            {mode === "existing" && <label className="field">Select rule<select value={selectedRule} onChange={(event) => selectRule(event.target.value)}>{rules.map((rule) => <option key={rule.id} value={rule.id}>{rule.ruleName}</option>)}</select></label>}
            <div className="field-row"><div className="field-stack"><label className="field">New field name<input value={variableName} onChange={(event) => { setVariableName(event.target.value); setJsonRule(""); setValidation(null); setProcessedRecords(null); }} placeholder="e.g. decision_result" required disabled={converting || testing} /></label><label className="field">XML root path <span className="muted-copy">(optional; blank adds at the record root)</span><div className="root-path-combobox"><input role="combobox" aria-autocomplete="list" aria-expanded={rootPathSuggestionsOpen && outputRootPath.length > 0} aria-controls={`output-paths-popup-${applicationId}`} aria-activedescendant={activeRootPathSuggestion >= 0 ? `output-path-option-${applicationId}-${activeRootPathSuggestion}` : undefined} value={outputRootPath} onFocus={() => setRootPathSuggestionsOpen(true)} onBlur={() => { setRootPathSuggestionsOpen(false); setActiveRootPathSuggestion(-1); }} onKeyDown={handleRootPathKeyDown} onChange={(event) => { setOutputRootPath(event.target.value); setRootPathSuggestionsOpen(true); setActiveRootPathSuggestion(-1); setValidation(null); setProcessedRecords(null); }} placeholder="e.g. LeavePeriod" disabled={converting || testing} />{rootPathSuggestionsOpen && outputRootPath.length > 0 && <div id={`output-paths-popup-${applicationId}`} className="root-path-suggestions">{matchingRootPathSuggestions.length ? <ul id={`output-paths-${applicationId}`} role="listbox" aria-label="Matching XML paths">{matchingRootPathSuggestions.map((path, index) => <li key={path} id={`output-path-option-${applicationId}-${index}`} role="option" aria-selected={activeRootPathSuggestion === index} onMouseDown={(event) => event.preventDefault()} onClick={() => chooseRootPathSuggestion(path)}>{path}</li>)}</ul> : <p role="status">No matching XML paths.</p>}</div>}</div></label></div><label className="field">Rule name<input value={ruleName} onChange={(event) => { setRuleName(event.target.value); setJsonRule(""); setValidation(null); setProcessedRecords(null); }} placeholder="e.g. Approve qualified applicants" required disabled={converting || testing} /></label></div>
            <label className="field">Rule description<textarea value={description} onChange={(event) => changeDescription(event.target.value)} placeholder="Describe the rule in plain language, e.g. If credit_score is greater than 700 then approve." rows="3" required disabled={converting || testing} /></label>
            {descriptionFieldSuggestions.length > 0 && <div className="field-match-list" aria-label="Input field suggestions"><span>Input fields:</span>{descriptionFieldSuggestions.map((field) => <button className="field-chip" key={field} type="button" onClick={() => insertDescriptionField(field)} disabled={converting || testing}>{field}</button>)}</div>}
            <div className="rule-actions">
              <label className={`upload-button button-secondary${busy || converting || testing ? " upload-disabled" : ""}`}>{testFile ? "Replace XML file" : "Upload XML to test rule"}<input type="file" accept=".xml,application/xml,text/xml" onChange={selectTestFile} disabled={busy || converting || testing} /></label>
              <button className="button-primary" type="button" onClick={validateRule} disabled={busy || converting || testing}>{testing ? "Validating..." : "Validate"}</button>
              <button className="button-secondary" type="button" onClick={toggleJsonView} disabled={busy || converting || testing}>{converting ? "Preparing JSON..." : showJson ? "Hide JSON" : "View JSON"}</button>
            </div>
            {testFile && <p className="muted-copy" role="status">Test file: <strong>{testFile.fileName}</strong> · {testFile.records.length.toLocaleString()} records</p>}
            {showJson && <label className="field json-field">JSON rule<textarea value={jsonRule} onChange={(event) => { setJsonRule(event.target.value); setValidation(null); setProcessedRecords(null); }} placeholder={'{\n  "condition": {},\n  "action": {}\n}'} rows="10" spellCheck="false" disabled={converting || testing} /></label>}
            {validation && <div className={`validation-message ${validation.valid ? "valid" : "invalid"}`} role="status">{validation.valid ? `Rule executed: ${validation.matched} of ${validation.total} records matched. Added "${validation.resultField}" at "${outputRootPath.trim() || "record root"}".` : validation.error}{validation.explanation && <p className="validation-explanation">Copilot: {validation.explanation}</p>}</div>}
            {validation?.valid && <div className="rule-actions"><button className="button-secondary" type="button" onClick={downloadProcessedXml}>Download updated XML</button></div>}
            {validation?.valid && processedRecords?.[0] && <details className="processed-preview"><summary>Preview processed record</summary><pre>{JSON.stringify(processedRecords[0], null, 2)}</pre></details>}
            <div className="rule-footer"><button className="button-primary" type="submit" disabled={busy || converting || testing}>{busy ? "Saving..." : "Save rule to DB"}</button></div>
          </div>
          <aside className="rule-aside"><h3>Existing rules</h3>{rules.length ? <ul>{rules.map((rule) => <li key={rule.id}><button type="button" onClick={() => { chooseMode("existing"); selectRule(String(rule.id)); }}>{rule.ruleName}<span>{rule.variableName}</span></button></li>)}</ul> : <p>No rules saved for this application yet.</p>}</aside>
        </form>
      </section>}

      {activeTab === tabs[1] && <section className="workspace-panel" role="tabpanel">
        <div className="panel-heading"><div><h2>Input adapters</h2><p>Load files to extract their fields and save the records for later use.</p></div><div className="panel-actions">{adapters.length > 0 && <button className="button-secondary remove-adapters-button" type="button" onClick={removeAllAdapters} disabled={busy}>Remove all</button>}<span className="saved-count">{adapters.length} loaded</span></div></div>
        <div className="upload-zone"><div className="upload-controls"><label className="field upload-format">File type<select value={inputFormat} onChange={(event) => { setInputFormat(event.target.value); setParseError(""); }} disabled={busy}><option value="">Choose a file type</option><option value="xml">XML</option><option value="delimited">Delimited (CSV / TSV)</option><option value="json">JSON</option><option value="columnar">Columnar (Parquet / Arrow)</option></select></label><label className={`upload-button button-primary${!inputFormat || busy ? " upload-disabled" : ""}`}>{busy ? "Reading files..." : "Upload input files"}<input type="file" multiple accept={inputFormat === "xml" ? ".xml,.txt" : inputFormat === "delimited" ? ".csv,.tsv,.txt" : inputFormat === "json" ? ".json" : inputFormat === "columnar" ? ".parquet,.arrow,.feather" : ""} onChange={uploadFiles} disabled={busy || !inputFormat} /></label></div><span>Choose a file type before selecting files. Up to 5 MB and 10,000 rows per file.</span></div>
        {parseError && <p className="validation-message invalid" role="alert">{parseError}</p>}
        <div className="adapter-list">{adapters.length ? adapters.map((adapter) => <article className="adapter-item" key={adapter.id}><div className="adapter-item-head"><div><h3>{adapter.fileName}</h3><p><AdapterFormat format={adapter.format} /> · {adapter.records.length.toLocaleString()} rows · {adapter.fields.length} fields</p></div><div className="adapter-item-actions"><time>{new Date(adapter.createdAt).toLocaleDateString()}</time><button className="button-secondary remove-adapter-button" type="button" onClick={() => removeAdapter(adapter)} disabled={busy}>Remove</button></div></div><div className="field-chips" aria-label="Extracted fields">{adapter.fields.map((field) => <AdapterField key={typeof field === "string" ? field : field.name} field={field} />)}</div><details><summary>Preview first row</summary><pre>{JSON.stringify(adapter.records[0], null, 2)}</pre></details></article>) : <div className="adapter-empty">No input adapters loaded for this application.</div>}</div>
      </section>}

      {activeTab === tabs[2] && <section className="workspace-panel" role="tabpanel">
        <div className="panel-heading"><div><h2>Output adapters</h2><p>Download the input records with the rule result field added.</p></div><span className="saved-count">{outputRecords.length.toLocaleString()} rows</span></div>
        <div className="output-form"><label className="field">Output format<select value={outputFormat} onChange={(event) => setOutputFormat(event.target.value)}><option value="json">JSON</option><option value="delimited">Delimited (CSV)</option><option value="xml">XML</option><option value="columnar">Columnar (Arrow IPC)</option></select></label><div className="output-summary"><span>Processed input</span><strong>{processedRecords ? `${testFile?.fileName ?? "XML test file"} · ${outputRecords.length.toLocaleString()} rows` : "Rule not yet validated"}</strong></div><button className="button-primary" type="button" onClick={generateOutput} disabled={!processedRecords?.length}>Generate output file</button>{!processedRecords && <p className="muted-copy">Upload an XML test file and validate the rule before generating output.</p>}</div>
      </section>}
    </section>
    {message && <div className="toast" role="status">{message}</div>}
  </main>;
}

export default ApplicationWorkspace;
