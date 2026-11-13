export default function RuleImporter({ application, applicationFileName, busy, setBusy, onImported, onMessage }) {
  async function exportRulePackage() {
    setBusy(true);
    try {
      const response = await fetch(`/api/applications/${application.id}/rule-package`);
      const result = await response.json();
      if (!response.ok) throw new Error(result.error || "Rule package could not be exported.");
      if (!result.rules.length) throw new Error("There are no approved rule versions to export.");
      const url = URL.createObjectURL(new Blob([JSON.stringify(result, null, 2)], { type: "application/json" }));
      const anchor = document.createElement("a");
      anchor.href = url;
      anchor.download = `${applicationFileName}-approved-rules.json`;
      anchor.click();
      window.setTimeout(() => URL.revokeObjectURL(url), 0);
      onMessage(`Exported ${result.rules.length} approved rule versions.`);
    } catch (error) {
      onMessage(error.message);
    } finally {
      setBusy(false);
    }
  }

  async function importRulePackage(event) {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file) return;
    setBusy(true);
    try {
      if (file.size > 10_000_000) throw new Error("Rule package must be 10 MB or smaller.");
      let payload;
      try {
        payload = JSON.parse(await file.text());
      } catch {
        throw new Error("Rule package must be valid JSON.");
      }
      if (typeof payload?.sourceApplication !== "string" || !payload.sourceApplication.trim()) throw new Error("Rule package is missing its source application.");
      if (!window.confirm(`Import rules from "${payload.sourceApplication}" into "${application.name}"? Matching rules will be updated, which may replace local drafts. Existing activation states will be kept; new rules start inactive.`)) return;
      const response = await fetch(`/api/applications/${application.id}/rule-package`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error || "Rule package could not be imported.");
      onImported(result);
      onMessage("Approved rule package imported.");
    } catch (error) {
      onMessage(error.message);
    } finally {
      setBusy(false);
    }
  }

  return <section className="workspace-panel" role="tabpanel">
    <div className="panel-heading"><div><h2>Importer</h2><p>Move approved rule packages between regions.</p></div></div>
    <div className="rule-package-actions">
      <button className="button-secondary" type="button" onClick={exportRulePackage} disabled={busy}>Export approved rules</button>
      <label className={`upload-button button-secondary${busy ? " upload-disabled" : ""}`}>Import rule package<input type="file" accept=".json,application/json" onChange={importRulePackage} disabled={busy} /></label>
    </div>
    <p className="muted-copy">New imported rules start inactive. Updates retain the target region’s activation state.</p>
  </section>;
}
