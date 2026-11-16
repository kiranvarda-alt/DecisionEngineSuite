import { useState } from "react";
import { filterRulePackage } from "./rulePackageFilters.js";
import { chooseApplicationName } from "./applicationNamePrompt.js";
import "./rule-importer.css";

const MAX_PACKAGE_BYTES = 10_000_000;

export default function RuleImporter({ operation, applications, workspaceId, workspaceName, loading, applicationsError, onImported }) {
  const [applicationId, setApplicationId] = useState("");
  const [approvals, setApprovals] = useState(["draft", "approved"]);
  const [states, setStates] = useState(["active", "inactive"]);
  const [exportApprovals, setExportApprovals] = useState(["draft", "approved"]);
  const [exportStates, setExportStates] = useState(["active", "inactive"]);
  const [includeAdapters, setIncludeAdapters] = useState(false);
  const [includeImportHistory, setIncludeImportHistory] = useState(true);
  const [includeExportHistory, setIncludeExportHistory] = useState(true);
  const [selectedPackage, setSelectedPackage] = useState(null);
  const [selectedFileName, setSelectedFileName] = useState("");
  const [applicationName, setApplicationName] = useState("");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const application = applications.find((item) => String(item.id) === applicationId);
  const isImport = operation === "import";
  const filtersDisabled = busy || !approvals.length || !states.length;
  const exportDisabled = busy || loading || Boolean(applicationsError) || !application
    || !exportApprovals.length || !exportStates.length;
  const importDisabled = filtersDisabled || !workspaceId || !selectedPackage || !applicationName.trim();

  function toggle(value, setValues) {
    setValues((values) => values.includes(value) ? values.filter((item) => item !== value) : [...values, value]);
  }

  async function exportApplication() {
    setBusy(true);
    setError("");
    setMessage("");
    try {
      const query = new URLSearchParams({
        formatVersion: "2",
        approval: exportApprovals.join(","),
        state: exportStates.join(","),
        history: includeExportHistory ? "all" : "latest",
      });
      if (includeAdapters) query.set("includeAdapters", "true");
      const response = await fetch(`/api/applications/${application.id}/rule-package?${query}`);
      const result = await response.json();
      if (!response.ok) throw new Error(result.error || "Application could not be exported.");
      if (result.formatVersion !== 2 || !result.application) throw new Error("The API server needs to be restarted before exporting application details.");
      const exportName = chooseApplicationName(result.application.name, {
        question: `Use a different name in the exported application? Choose Cancel to keep "${application.name}". The existing application will not be renamed.`,
        prompt: "Application name for the exported application:",
        keepOnDecline: true,
      });
      if (exportName === null) {
        setMessage("Export cancelled; no changes were made.");
        return;
      }
      result.application.name = exportName;
      const blob = new Blob([JSON.stringify(result, null, 2)], { type: "application/json" });
      if (blob.size > MAX_PACKAGE_BYTES) throw new Error("The application export exceeds the 10 MB import limit. Turn off adapter inclusion or reduce the input data.");
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement("a");
      anchor.href = url;
      const fileName = result.application.name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/(^-|-$)/g, "") || "application";
      anchor.download = `${fileName}.json`;
      anchor.click();
      window.setTimeout(() => URL.revokeObjectURL(url), 0);
      const adapterCount = result.application.input?.adapters.length ?? 0;
      setMessage(`Exported "${exportName}" with ${result.rules.length} rules${includeExportHistory ? " and full version history" : " with latest and approved versions"}${includeAdapters ? `, ${adapterCount} input samples, and ${result.application.input.secondarySources.length} secondary sources` : ""}.`);
    } catch (caught) {
      setError(caught.message);
    } finally {
      setBusy(false);
    }
  }

  async function selectApplicationPackage(event) {
    const file = event.target.files?.[0];
    event.target.value = "";
    setSelectedPackage(null);
    setSelectedFileName(file?.name ?? "");
    setApplicationName("");
    setError("");
    setMessage("");
    if (!file) return;
    try {
      if (file.size > MAX_PACKAGE_BYTES) throw new Error("Application package must be 10 MB or smaller.");
      let payload;
      try {
        payload = JSON.parse(await file.text());
      } catch {
        throw new Error("Application package must be valid JSON.");
      }
      filterRulePackage(payload, ["draft", "approved"], ["active", "inactive"]);
      setSelectedPackage(payload);
      const suggestedName = typeof payload.application?.name === "string"
        ? payload.application.name
        : typeof payload.sourceApplication === "string" ? payload.sourceApplication : "";
      setApplicationName(suggestedName);
    } catch (caught) {
      setError(caught.message);
    }
  }

  async function importApplication() {
    setBusy(true);
    setError("");
    setMessage("");
    try {
      if (!selectedPackage) throw new Error("Choose an application package to import.");
      const payload = filterRulePackage(selectedPackage, approvals, states, includeImportHistory);
      const packageApplication = payload.application;
      if (packageApplication !== undefined && (!packageApplication || typeof packageApplication !== "object"
        || Array.isArray(packageApplication) || typeof packageApplication.name !== "string"
        || typeof packageApplication.category !== "string" || !["Active", "Pending"].includes(packageApplication.status))) {
        throw new Error("The application details in the package are invalid.");
      }
      let name = applicationName.trim();
      if (!name.trim() || name.trim().length > 100) throw new Error("Application name must be 1–100 characters.");
      let category = packageApplication?.category;
      let status = packageApplication?.status;
      if (!packageApplication) {
        category = window.prompt("This older package has no application category. Enter a category:", "");
        if (category === null) {
          setMessage("Import cancelled; no changes were made.");
          return;
        }
        status = window.prompt("Enter the application status: Active or Pending.", "Active");
        if (status === null) {
          setMessage("Import cancelled; no changes were made.");
          return;
        }
        category = category.trim();
        status = status.trim();
      }
      if (!category.trim() || category.trim().length > 60 || !["Active", "Pending"].includes(status)) {
        throw new Error("Provide an application category of up to 60 characters and status Active or Pending.");
      }
      const warning = payload.formatVersion === 2
        ? "Source activation states will be copied and active rules can take effect immediately."
        : "This legacy package contains only approved versions and no activation states. Imported rules start inactive.";
      if (!window.confirm(`Create "${name}" in "${workspaceName}" and import ${payload.rules.length} rules from "${payload.sourceApplication}"? ${warning}`)) {
        setMessage("Import cancelled; no changes were made.");
        return;
      }
      const renames = {};
      while (true) {
        const response = await fetch("/api/import-application", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            workspaceId, application: { name, category: category.trim(), status, metadata: packageApplication?.metadata },
            package: payload, renames,
          }),
        });
        const result = await response.json();
        if (response.status === 409 && result.applicationConflict) {
          setError(`An application named "${name}" already exists. Enter a different name and try again.`);
          return;
        }
        if (response.status === 409 && Array.isArray(result.conflicts) && result.conflicts.length) {
          for (const conflict of result.conflicts) {
            const reason = conflict.reason === "name" ? `A destination or package rule is already named "${conflict.ruleName}".` : `The history of "${conflict.ruleName}" conflicts with a destination rule.`;
            const name = window.prompt(`${reason} Enter a new name to import it as a separate rule, or cancel to reject the whole import. The copy may also be active, and older versions retain their original names.`, `${conflict.ruleName} (imported)`);
            if (name === null) {
              setMessage("Import cancelled; no changes were made.");
              return;
            }
            if (!name.trim()) throw new Error("A new rule name is required; no changes were made.");
            renames[conflict.ruleUid] = name.trim();
          }
          continue;
        }
        if (!response.ok) throw new Error(result.error || "Application could not be imported.");
        onImported();
        setMessage(`Created ${result.application.name} and imported ${payload.rules.length} rules${includeImportHistory ? " with full history" : " with latest and approved versions"}.`);
        return;
      }
    } catch (caught) {
      setError(caught.message);
    } finally {
      setBusy(false);
    }
  }

  return <>
    <div className="page-heading"><div><div className="eyebrow">Workspace settings</div><h1 id="page-title">{isImport ? "Importer" : "Exporter"}</h1><p className="subtitle">{isImport ? "Import an application package into this workspace." : "Export an application from this workspace."}</p></div></div>
    <div className="importer-card">
      {isImport && <section className="importer-panel" aria-label="Import application">
        <label className="field">Application package
          <input type="file" accept=".json,application/json" onChange={selectApplicationPackage} disabled={busy} />
          {selectedFileName && <span className="muted-copy">Selected: {selectedFileName}</span>}
        </label>
        <label className="field">Application name
          <input value={applicationName} onChange={(event) => setApplicationName(event.target.value)} maxLength={100} placeholder="Name for the imported application" disabled={!selectedPackage || busy} />
        </label>
        <div className="importer-filters">
          <fieldset><legend>Rules to import</legend>
            <label><input type="checkbox" checked={approvals.includes("draft")} onChange={() => toggle("draft", setApprovals)} disabled={busy} /> Draft</label>
            <label><input type="checkbox" checked={approvals.includes("approved")} onChange={() => toggle("approved", setApprovals)} disabled={busy} /> Approved</label>
          </fieldset>
          <fieldset><legend>Activation state to import</legend>
            <label><input type="checkbox" checked={states.includes("active")} onChange={() => toggle("active", setStates)} disabled={busy} /> Active</label>
            <label><input type="checkbox" checked={states.includes("inactive")} onChange={() => toggle("inactive", setStates)} disabled={busy} /> Inactive</label>
          </fieldset>
        </div>
        <p className="muted-copy">Filters apply to the imported rules. The application details and included adapters are imported with the package.</p>
        <label className="include-adapters"><input type="checkbox" checked={includeImportHistory} onChange={(event) => setIncludeImportHistory(event.target.checked)} disabled={busy} /> Include full version history</label>
        <p className="muted-copy">When unchecked, each imported rule keeps its latest version and its approved version if different.</p>
        <div className="rule-package-actions">
          <button className="button-primary" type="button" onClick={importApplication} disabled={importDisabled}>{busy ? "Importing..." : "Import application"}</button>
        </div>
        <p className="muted-copy">Imported activation states may activate rules immediately. Conflicting rule names can be renamed during import.</p>
      </section>}
      {!isImport && <section className="importer-panel" aria-label="Export application">
        {applicationsError && <p className="load-error" role="alert">{applicationsError}</p>}
        <label className="field">Application to export
          <select value={applicationId} onChange={(event) => setApplicationId(event.target.value)} disabled={busy || loading || Boolean(applicationsError)}>
            <option value="">{loading ? "Loading applications..." : "Select an application"}</option>
            {applications.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
          </select>
        </label>
        <div className="importer-filters">
          <fieldset><legend>Rule status to export</legend>
            <label><input type="checkbox" checked={exportApprovals.includes("draft")} onChange={() => toggle("draft", setExportApprovals)} disabled={busy} /> Draft</label>
            <label><input type="checkbox" checked={exportApprovals.includes("approved")} onChange={() => toggle("approved", setExportApprovals)} disabled={busy} /> Approved</label>
          </fieldset>
          <fieldset><legend>Activation state to export</legend>
            <label><input type="checkbox" checked={exportStates.includes("active")} onChange={() => toggle("active", setExportStates)} disabled={busy} /> Active</label>
            <label><input type="checkbox" checked={exportStates.includes("inactive")} onChange={() => toggle("inactive", setExportStates)} disabled={busy} /> Inactive</label>
          </fieldset>
        </div>
        <p className="muted-copy">Only rules matching both selected criteria are exported.</p>
        <label className="include-adapters"><input type="checkbox" checked={includeAdapters} onChange={(event) => setIncludeAdapters(event.target.checked)} disabled={busy} /> Include input samples and cached secondary-source data</label>
        <p className="muted-copy">When included, adapter records and secondary-source settings are exported. Machine-specific hot-directory paths are excluded.</p>
        <label className="include-adapters"><input type="checkbox" checked={includeExportHistory} onChange={(event) => setIncludeExportHistory(event.target.checked)} disabled={busy} /> Include full version history</label>
        <p className="muted-copy">When unchecked, exports include each rule's latest version and approved version if different. All rules, activation states, and configured letters are still included.</p>
        <div className="rule-package-actions">
          <button className="button-primary" type="button" onClick={exportApplication} disabled={exportDisabled}>{busy ? "Exporting..." : "Export application"}</button>
        </div>
      </section>}
      {message && <p role="status">{message}</p>}
      {error && <p className="load-error" role="alert">{error}</p>}
    </div>
  </>;
}
