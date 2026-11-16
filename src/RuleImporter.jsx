import { useState } from "react";
import { filterRulePackage } from "./rulePackageFilters.js";
import { chooseApplicationName } from "./applicationNamePrompt.js";
import "./rule-importer.css";

const MAX_PACKAGE_BYTES = 10_000_000;

export default function RuleImporter({ applications, workspaceId, workspaceName, loading, applicationsError, onImported }) {
  const [applicationId, setApplicationId] = useState("");
  const [approvals, setApprovals] = useState(["draft", "approved"]);
  const [states, setStates] = useState(["active", "inactive"]);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const application = applications.find((item) => String(item.id) === applicationId);
  const filtersDisabled = busy || !approvals.length || !states.length;
  const exportDisabled = filtersDisabled || loading || Boolean(applicationsError) || !application;
  const importDisabled = filtersDisabled || !workspaceId;

  function toggle(value, setValues) {
    setValues((values) => values.includes(value) ? values.filter((item) => item !== value) : [...values, value]);
  }

  async function exportRulePackage() {
    setBusy(true);
    setError("");
    setMessage("");
    try {
      const query = new URLSearchParams({ formatVersion: "2", approval: approvals.join(","), state: states.join(",") });
      const response = await fetch(`/api/applications/${application.id}/rule-package?${query}`);
      const result = await response.json();
      if (!response.ok) throw new Error(result.error || "Rule package could not be exported.");
      if (result.formatVersion !== 2 || !result.application) throw new Error("The API server needs to be restarted before exporting application details.");
      if (!result.rules.length) throw new Error("No rules match the selected status and state.");
      const exportName = chooseApplicationName(result.application.name, {
        question: `Use a different name in the exported package? Choose Cancel to keep "${application.name}". The existing application will not be renamed.`,
        prompt: "Application name for the exported package:",
        keepOnDecline: true,
      });
      if (exportName === null) {
        setMessage("Export cancelled; no changes were made.");
        return;
      }
      result.application.name = exportName;
      const blob = new Blob([JSON.stringify(result, null, 2)], { type: "application/json" });
      if (blob.size > MAX_PACKAGE_BYTES) throw new Error("The rule package exceeds the 10 MB import limit. Select fewer rule statuses or states.");
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement("a");
      anchor.href = url;
      const fileName = result.application.name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/(^-|-$)/g, "") || "application";
      anchor.download = `${fileName}-rules.json`;
      anchor.click();
      window.setTimeout(() => URL.revokeObjectURL(url), 0);
      setMessage(`Exported ${result.rules.length} rules with their available version history.`);
    } catch (caught) {
      setError(caught.message);
    } finally {
      setBusy(false);
    }
  }

  async function importRulePackage(event) {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file) return;
    setBusy(true);
    setError("");
    setMessage("");
    try {
      if (file.size > MAX_PACKAGE_BYTES) throw new Error("Rule package must be 10 MB or smaller.");
      let payload;
      try {
        payload = JSON.parse(await file.text());
      } catch {
        throw new Error("Rule package must be valid JSON.");
      }
      payload = filterRulePackage(payload, approvals, states);
      const packageApplication = payload.application;
      if (packageApplication !== undefined && (!packageApplication || typeof packageApplication !== "object"
        || Array.isArray(packageApplication) || typeof packageApplication.name !== "string"
        || typeof packageApplication.category !== "string" || !["Active", "Pending"].includes(packageApplication.status))) {
        throw new Error("The application details in the package are invalid.");
      }
      let name = packageApplication?.name ?? payload.sourceApplication;
      name = chooseApplicationName(name, {
        question: `Rename the new application before importing? Choose Cancel to keep "${name}".`,
        prompt: "Name for the new application:",
        keepOnDecline: true,
      });
      if (name === null) {
        setMessage("Import cancelled; no changes were made.");
        return;
      }
      if (!name.trim() || name.trim().length > 100) throw new Error("Application name must be 1–100 characters.");
      name = name.trim();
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
          const replacement = chooseApplicationName(name, {
            question: `An application named "${name}" already exists. Rename the new application? Choose Cancel to reject the import.`,
            prompt: "Choose a different application name:",
            keepOnDecline: false,
          });
          if (replacement === null) {
            setMessage("Import cancelled; no changes were made.");
            return;
          }
          name = replacement;
          continue;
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
        if (!response.ok) throw new Error(result.error || "Rule package could not be imported.");
        onImported();
        setMessage(`Created ${result.application.name} and imported ${payload.rules.length} rules.`);
        return;
      }
    } catch (caught) {
      setError(caught.message);
    } finally {
      setBusy(false);
    }
  }

  return <>
    <div className="page-heading"><div><div className="eyebrow">Workspace settings</div><h1 id="page-title">Importer</h1><p className="subtitle">Move application rules between regions.</p></div></div>
    <div className="importer-card">
      {applicationsError && <p className="load-error" role="alert">{applicationsError}</p>}
      <label className="field">Application to export
        <select value={applicationId} onChange={(event) => setApplicationId(event.target.value)} disabled={busy || loading || Boolean(applicationsError)}>
          <option value="">{loading ? "Loading applications..." : "Select an application"}</option>
          {applications.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
        </select>
      </label>
      <div className="importer-filters">
        <fieldset><legend>Rule status</legend>
          <label><input type="checkbox" checked={approvals.includes("draft")} onChange={() => toggle("draft", setApprovals)} disabled={busy} /> Draft</label>
          <label><input type="checkbox" checked={approvals.includes("approved")} onChange={() => toggle("approved", setApprovals)} disabled={busy} /> Approved</label>
        </fieldset>
        <fieldset><legend>Activation state</legend>
          <label><input type="checkbox" checked={states.includes("active")} onChange={() => toggle("active", setStates)} disabled={busy} /> Active</label>
          <label><input type="checkbox" checked={states.includes("inactive")} onChange={() => toggle("inactive", setStates)} disabled={busy} /> Inactive</label>
        </fieldset>
      </div>
      <p className="muted-copy">Both filters apply to the latest version and regional activation state. All available history is included for each selected rule.</p>
      <div className="rule-package-actions">
        <button className="button-secondary" type="button" onClick={exportRulePackage} disabled={exportDisabled}>Export rules</button>
        <label className={`upload-button button-secondary${importDisabled ? " upload-disabled" : ""}`}>Import as new application<input type="file" accept=".json,application/json" onChange={importRulePackage} disabled={importDisabled} /></label>
      </div>
      <p className="muted-copy">Import creates a new application in this workspace. Imported activation states may activate rules immediately. Conflicting names can be renamed, or the import can be cancelled.</p>
      {message && <p role="status">{message}</p>}
      {error && <p className="load-error" role="alert">{error}</p>}
    </div>
  </>;
}
