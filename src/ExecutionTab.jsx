import { useMemo, useState } from "react";
import { exportProcessedXml, exportRecords, readInputFile, redactXmlTemplate } from "./adapters.js";
import { containsSecondaryReference, executeSelectedRules } from "./execution.js";
import ExecutionResults from "./ExecutionResults.jsx";
import { filterRulesByLetter, NO_LETTER_FILTER } from "./ruleFilters.js";
import { downloadExecutionFile, saveExecutionFile, saveExecutionRun } from "./executionDelivery.js";
import "./execution-tab.css";

function safeFileName(value) {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/(^-|-$)/g, "").slice(0, 80) || "application";
}

function timestamp() {
  return new Date().toISOString().replace(/[:.]/g, "-");
}

function outputTargets(rules) {
  const names = new Set();
  return rules.flatMap((rule) => {
    if (names.has(rule.variableName)) return [];
    names.add(rule.variableName);
    return [{ fieldName: rule.variableName, rootPath: rule.outputRootPath ?? "" }];
  });
}

function scenarioFile(name, xml) {
  const blob = new Blob([xml], { type: "application/xml" });
  return {
    name,
    size: blob.size,
    text: () => blob.text(),
    arrayBuffer: () => blob.arrayBuffer(),
  };
}

async function responseJson(response, message) {
  const result = await response.json();
  if (!response.ok) throw new Error(result.error || message);
  return result;
}

export default function ExecutionTab({ applicationId, applicationName, rules, letters }) {
  const [mode, setMode] = useState("manual");
  const [letterFilter, setLetterFilter] = useState("");
  const [selectedRuleIds, setSelectedRuleIds] = useState(() => new Set(rules.map((rule) => rule.id)));
  const [manualFile, setManualFile] = useState(null);
  const [manualDestination, setManualDestination] = useState("download");
  const [manualRows, setManualRows] = useState([]);
  const [manualMessage, setManualMessage] = useState("");
  const [aiFile, setAiFile] = useState(null);
  const [scenariosPerRule, setScenariosPerRule] = useState("2");
  const [aiConsent, setAiConsent] = useState(false);
  const [saveAiFiles, setSaveAiFiles] = useState(false);
  const [scenarios, setScenarios] = useState([]);
  const [aiRows, setAiRows] = useState([]);
  const [aiMessage, setAiMessage] = useState("");
  const [working, setWorking] = useState(false);
  const [errorPopup, setErrorPopup] = useState("");

  const filteredRules = useMemo(() => filterRulesByLetter(rules, letterFilter), [rules, letterFilter]);
  const selectedRules = useMemo(() => rules.filter((rule) => selectedRuleIds.has(rule.id)), [rules, selectedRuleIds]);
  function reportError(error) {
    const message = error instanceof Error ? error.message : String(error);
    setErrorPopup(message);
    return message;
  }

  function toggleRule(ruleId) {
    setSelectedRuleIds((current) => {
      const next = new Set(current);
      if (next.has(ruleId)) next.delete(ruleId);
      else next.add(ruleId);
      return next;
    });
    setScenarios([]);
    setAiRows([]);
    setAiMessage("");
  }

  function selectVisibleRules(checked) {
    setSelectedRuleIds((current) => {
      const next = new Set(current);
      for (const rule of filteredRules) {
        if (checked) next.add(rule.id);
        else next.delete(rule.id);
      }
      return next;
    });
    setScenarios([]);
    setAiRows([]);
    setAiMessage("");
  }

  async function executeManual() {
    setWorking(true);
    setManualMessage("");
    setManualRows([]);
    let historyError = "";
    try {
      if (!manualFile) throw new Error("Upload a sample file before executing.");
      if (!selectedRules.length) throw new Error("Select at least one rule before executing.");
      const parsed = await readInputFile(manualFile);
      const execution = executeSelectedRules(parsed.records, selectedRules);
      const rows = execution.ruleResults.map((item) => ({
        ...item,
        scenarioKey: "manual",
        scenarioName: manualFile.name,
        objective: "Manual sample",
        letterName: letters.find((letter) => letter.code === item.letterCode)?.name ?? "",
      }));
      setManualRows(rows);
      try {
        await saveExecutionRun(applicationId, {
          mode: "manual",
          summary: execution.error || `Validated ${execution.result.rulesExecuted} rules across ${execution.result.total} records.`,
          results: rows,
        });
      } catch (error) {
        historyError = error.message;
      }
      if (execution.error) throw new Error(execution.error);

      const output = parsed.format === "xml"
        ? await exportProcessedXml(manualFile, execution.result.records, "", "", outputTargets(selectedRules))
        : await exportRecords(execution.result.records, parsed.format);
      const extension = output.extension;
      const name = `${safeFileName(applicationName)}-${safeFileName(manualFile.name.replace(/\.[^.]+$/, ""))}-processed-${timestamp()}.${extension}`;
      if (manualDestination === "download") {
        downloadExecutionFile(name, output.blob);
        setManualMessage(`Validated ${execution.result.rulesExecuted} rules across ${execution.result.total} records. Output downloaded as ${name}.${historyError ? ` Validation history could not be saved: ${historyError}` : " Results saved in Validation history."}`);
      } else {
        const delivered = await saveExecutionFile(applicationId, name, output.blob);
        setManualMessage(`Validated ${execution.result.rulesExecuted} rules across ${execution.result.total} records. Output saved to ${delivered.location}.${historyError ? ` Validation history could not be saved: ${historyError}` : " Results saved in Validation history."}`);
      }
    } catch (error) {
      setManualMessage(`${reportError(error)}${historyError ? ` Validation history could not be saved: ${historyError}` : ""}`);
    } finally {
      setWorking(false);
    }
  }

  async function generateScenarios() {
    setWorking(true);
    setAiRows([]);
    setScenarios([]);
    setAiMessage("");
    try {
      if (!aiFile) throw new Error("Upload an XML sample before generating scenarios.");
      if (!selectedRules.length) throw new Error("Select at least one rule before generating scenarios.");
      if (!aiConsent) throw new Error("Confirm the AI data-use notice before generating scenarios.");
      if (selectedRules.some((rule) => containsSecondaryReference(rule.ruleJson))) {
        throw new Error("Selected rules reference secondary fields, which are not supported for validation.");
      }
      const sampleText = await aiFile.text();
      const xmlTemplate = redactXmlTemplate(sampleText);
      const sample = await readInputFile(aiFile, "xml");
      const response = await fetch(`/api/applications/${applicationId}/execution-scenarios`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          ruleIds: selectedRules.map((rule) => rule.id),
          scenariosPerRule: Number(scenariosPerRule),
          xmlTemplate,
        }),
      });
      const result = await responseJson(response, "AI scenarios could not be generated.");
      const parsedScenarios = [];
      for (const [index, scenario] of result.scenarios.entries()) {
        const file = scenarioFile(`scenario-${index + 1}.xml`, scenario.xml);
        const parsed = await readInputFile(file, "xml");
        if ((parsed.outputRootPathBase ?? "") !== (sample.outputRootPathBase ?? "")) {
          throw new Error(`Scenario "${scenario.name}" does not match the sample XML record structure.`);
        }
        parsedScenarios.push({ ...scenario, file, records: parsed.records });
      }
      setScenarios(parsedScenarios);
      setAiMessage(`Generated ${parsedScenarios.length} XML scenarios from a value-redacted structure.`);
    } catch (error) {
      setAiMessage(reportError(error));
    } finally {
      setWorking(false);
    }
  }

  async function validateScenarios() {
    setWorking(true);
    setAiRows([]);
    setAiMessage("");
    try {
      if (!scenarios.length) throw new Error("Generate XML scenarios before validating.");

      const targets = outputTargets(selectedRules);
      const evaluations = scenarios.map((scenario) => {
        try {
          const execution = executeSelectedRules(scenario.records, selectedRules);
          if (execution.error) return { scenario, execution, error: execution.error, output: null };
          return { scenario, execution, error: "", output: null };
        } catch (error) {
          return { scenario, execution: null, error: error.message, output: null };
        }
      });

      for (const evaluation of evaluations) {
        if (evaluation.error) continue;
        try {
          evaluation.output = await exportProcessedXml(
            evaluation.scenario.file,
            evaluation.execution.result.records,
            "",
            "",
            targets,
          );
        } catch (error) {
          evaluation.error = error.message;
        }
      }

      const rows = evaluations.flatMap((evaluation) => {
        const scenario = evaluation.scenario;
        const ruleRows = evaluation.execution?.ruleResults ?? selectedRules.map((rule) => ({
          ruleId: rule.id,
          ruleName: rule.ruleName,
          letterCode: rule.letterCode ?? "",
          valid: false,
          error: evaluation.error,
        }));
        return ruleRows.map((item) => ({
          ...item,
          valid: item.valid && !evaluation.error,
          error: item.error || evaluation.error,
          scenarioKey: `${scenario.ruleId}-${scenario.scenarioNumber}`,
          scenarioName: `#${scenario.scenarioNumber} ${scenario.name}`,
          objective: scenario.objective,
          letterName: letters.find((letter) => letter.code === item.letterCode)?.name ?? "",
        }));
      });
      setAiRows(rows);

      let historyError = "";
      try {
        await saveExecutionRun(applicationId, {
          mode: "ai",
          summary: `Validated ${scenarios.length} scenarios against ${selectedRules.length} selected rules.`,
          results: rows,
        });
      } catch (error) {
        historyError = error.message;
      }

      if (saveAiFiles) {
        const delivered = [];
        for (const [index, evaluation] of evaluations.entries()) {
          const scenarioName = safeFileName(evaluation.scenario.name);
          const stem = `${safeFileName(applicationName)}-${index + 1}-${scenarioName}-${timestamp()}`;
          try {
            const inputFile = await saveExecutionFile(applicationId, `${stem}-input.xml`, new Blob([evaluation.scenario.xml], { type: "application/xml" }));
            delivered.push(inputFile.location);
            if (evaluation.output) {
              const outputFile = await saveExecutionFile(applicationId, `${stem}-output.xml`, evaluation.output.blob);
              delivered.push(outputFile.location);
            }
          } catch (error) {
            setAiMessage(`${delivered.length} file${delivered.length === 1 ? "" : "s"} saved before writing failed: ${reportError(error)}${historyError ? ` Validation history could not be saved: ${historyError}` : " Results saved in Validation history."}`);
            return;
          }
        }
        setAiMessage(`Validated ${scenarios.length} scenarios against ${selectedRules.length} rules; saved ${delivered.length} files in the application folder on the server.${historyError ? ` Validation history could not be saved: ${historyError}` : " Results saved in Validation history."}`);
      } else {
        setAiMessage(`Validated ${scenarios.length} scenarios against ${selectedRules.length} selected rules. Review each rule result below.${historyError ? ` Validation history could not be saved: ${historyError}` : " Results saved in Validation history."}`);
      }
    } catch (error) {
      setAiMessage(reportError(error));
    } finally {
      setWorking(false);
    }
  }

  return <section className="workspace-panel execution-tab" role="tabpanel">
    <div className="panel-heading"><div><h2>Validate rules</h2><p>Validate selected application rules manually or generate XML scenarios with the AI agent.</p></div><span className="saved-count">{rules.length} rules</span></div>
    <div className="execution-mode-row">
      <div className="execution-mode-tabs" role="tablist" aria-label="Validation mode">
        <button type="button" role="tab" aria-selected={mode === "manual"} className={mode === "manual" ? "active" : ""} onClick={() => { setMode("manual"); setErrorPopup(""); }}>Manual</button>
        <button type="button" role="tab" aria-selected={mode === "ai"} className={mode === "ai" ? "active" : ""} onClick={() => { setMode("ai"); setErrorPopup(""); }}>AI agent</button>
      </div>
      {mode === "ai" && <div className="execution-ai-intro"><strong>AI-generated XML scenarios</strong><span>Use a sample XML as a structure template. Copilot generates scenarios, then each selected rule is evaluated against every generated case.</span></div>}
    </div>

    {mode === "manual" && <section className="execution-source-destination">
      <label className="field">Source file<input type="file" accept=".xml,.csv,.tsv,.txt,.json,.parquet,.arrow,.feather" onChange={(event) => { setManualFile(event.target.files?.[0] ?? null); setManualRows([]); setManualMessage(""); }} disabled={working} /></label>
      <label className="field">Output destination
        <select value={manualDestination} onChange={(event) => { setManualDestination(event.target.value); setManualMessage(""); }} disabled={working}>
          <option value="download">Download to this device</option>
          <option value="server">Save to application folder on server</option>
        </select>
      </label>
      {manualFile && <p className="muted-copy" role="status">Selected: <strong>{manualFile.name}</strong></p>}
    </section>}

    {mode === "ai" && <section className="execution-ai-setup">
      <div className="execution-ai-fields">
        <label className="field">XML source file<input type="file" accept=".xml,application/xml,text/xml" onChange={(event) => { setAiFile(event.target.files?.[0] ?? null); setScenarios([]); setAiRows([]); setAiMessage(""); setAiConsent(false); }} disabled={working} /></label>
        <label className="field">Scenarios per selected rule<select value={scenariosPerRule} onChange={(event) => { setScenariosPerRule(event.target.value); setScenarios([]); setAiRows([]); setAiMessage(""); }} disabled={working}><option value="1">1 scenario</option><option value="2">2 scenarios</option></select></label>
      </div>
      {aiFile && <p className="muted-copy" role="status">Selected: <strong>{aiFile.name}</strong></p>}
      {selectedRules.length * Number(scenariosPerRule) > 100 && <p className="validation-message invalid" role="alert">AI generation is limited to 100 scenarios per run. Choose one scenario per rule or select fewer rules.</p>}
      <label className="execution-consent"><input type="checkbox" checked={aiConsent} onChange={(event) => setAiConsent(event.target.checked)} disabled={working} /><span>Send selected rule names, descriptions and definitions, plus the value-redacted XML structure, to GitHub Copilot. Original sample values stay in this browser.</span></label>
      <label className="execution-save-option"><input type="checkbox" checked={saveAiFiles} onChange={(event) => setSaveAiFiles(event.target.checked)} disabled={working} /><span>Save generated input and processed output XML files in the application folder on the server</span></label>
    </section>}

    <section className="execution-selection">
      <div className="execution-section-heading"><div><h3>Select rules</h3><p>Choose a letter to filter rules, then select one or more rules to validate.</p></div><span>{selectedRules.length} selected</span></div>
      <label className="field">Filter by letter
        <select value={letterFilter} onChange={(event) => setLetterFilter(event.target.value)} disabled={working}>
          <option value="">All letters</option>
          <option value={NO_LETTER_FILTER}>No letter</option>
          {letters.map((letter) => <option key={letter.id} value={letter.code}>{letter.name} ({letter.code})</option>)}
        </select>
      </label>
      <div className="execution-selection-actions">
        <button className="button-secondary" type="button" onClick={() => selectVisibleRules(true)} disabled={working || !filteredRules.length}>Select visible</button>
        <button className="button-secondary" type="button" onClick={() => selectVisibleRules(false)} disabled={working || !filteredRules.length}>Clear visible</button>
      </div>
      <div className="execution-rule-list">
        {filteredRules.length ? filteredRules.map((rule) => <label className="execution-rule" key={rule.id}>
          <input type="checkbox" checked={selectedRuleIds.has(rule.id)} onChange={() => toggleRule(rule.id)} disabled={working} />
          <span><strong>{rule.ruleName}</strong><small>{rule.letterCode ? `${letters.find((letter) => letter.code === rule.letterCode)?.name ?? rule.letterCode} · ` : "No letter · "}Priority {rule.priority} · {rule.approvalStatus === "approved" ? "Approved" : "Draft"} · {rule.active ? "Active" : "Inactive"}</small></span>
        </label>) : <p className="muted-copy">{rules.length ? "No rules match this letter." : "Create rules in the Rules tab before validating."}</p>}
      </div>
    </section>

    {mode === "manual" ? <section className="execution-mode-panel">
      <div className="rule-actions"><button className="button-primary" type="button" onClick={executeManual} disabled={working || !manualFile || !selectedRules.length}>{working ? "Validating..." : "Validate and save output"}</button></div>
      {manualMessage && <p className="execution-message" role="status">{manualMessage}</p>}
      <ExecutionResults rows={manualRows} />
    </section> : <section className="execution-mode-panel">
      <div className="rule-actions"><button className="button-primary" type="button" onClick={generateScenarios} disabled={working || !aiFile || !selectedRules.length || !aiConsent || selectedRules.length * Number(scenariosPerRule) > 100}>{working ? "Generating..." : "Generate XML scenarios"}</button><button className="button-secondary" type="button" onClick={validateScenarios} disabled={working || !scenarios.length}>{working ? "Working..." : "Validate all scenarios"}</button></div>
      {scenarios.length > 0 && <p className="muted-copy">{scenarios.length} scenarios generated. Each uses the sample's record structure.</p>}
      {aiMessage && <p className="execution-message" role="status">{aiMessage}</p>}
      <ExecutionResults rows={aiRows} />
    </section>}
    {errorPopup && <div className="execution-error-backdrop" role="presentation">
      <section className="execution-error-dialog" role="alertdialog" aria-modal="true" aria-labelledby="execution-error-title">
        <div><h3 id="execution-error-title">Validation error</h3><p>{errorPopup}</p></div>
        <button className="button-primary" type="button" onClick={() => setErrorPopup("")}>OK</button>
      </section>
    </div>}
  </section>;
}
