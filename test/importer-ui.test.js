import { test } from "node:test";
import assert from "node:assert/strict";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer } from "vite";

test("the dashboard separates application import and export pages", async () => {
  const vite = await createServer({ server: { middlewareMode: true }, appType: "custom", logLevel: "silent" });
  const previousWindow = globalThis.window;
  try {
    globalThis.window = { location: { search: "" } };
    const { ApplicationRow, default: App } = await vite.ssrLoadModule("/src/App.jsx");
    const dashboard = renderToStaticMarkup(React.createElement(App));
    assert.match(dashboard, /<span>Importer<\/span>/);
    assert.match(dashboard, /<span>Exporter<\/span>/);
    assert.match(dashboard, /Confirm application deletion/);
    assert.match(dashboard, /Delete application<\/button>/);
    assert.match(dashboard, /This action cannot be undone/);
    const applicationRow = renderToStaticMarkup(React.createElement(ApplicationRow, {
      item: { id: 1, name: "Application A", icon: "AA", color: "green", owner: "Owner",
        category: "Rules", status: "Active", members: 1, updated: "Today" },
      onRename() {}, onDelete() {}, onStatusChange() {}, onOpen() {}, deleting: false,
    }));
    assert.match(applicationRow, /aria-label="Delete Application A"/);

    const { default: InputSources } = await vite.ssrLoadModule("/src/InputSources.jsx");
    const inputSources = renderToStaticMarkup(React.createElement(InputSources, {
      applicationId: 1,
      adapters: [],
      sources: { primaryType: "", hotDirectory: "", primaryAdapterId: null, secondarySources: [] },
      onChange() {}, onPrimarySaved() {}, onRemoveAdapter() {}, onRemoveAll() {},
      busy: false, setBusy() {},
    }));
    assert.match(inputSources, /Input format/);
    assert.match(inputSources, /Sample input/);
    assert.match(inputSources, /Choose the entry point and define its input format/);
    assert.match(inputSources, /Controls the generated output format/);

    const { default: ExecutionTab } = await vite.ssrLoadModule("/src/ExecutionTab.jsx");
    const execution = renderToStaticMarkup(React.createElement(ExecutionTab, {
      applicationId: 1,
      applicationName: "Application A",
      rules: [{
        id: 1, ruleName: "Check age", variableName: "ageDecision", letterCode: "AGE",
        priority: 1, approvalStatus: "approved", active: true,
        ruleJson: { condition: { field: "Age", operator: "gt", value: 18 }, action: { type: "decision", value: true } },
      }],
      letters: [{ id: 1, code: "AGE", name: "Age check" }],
      onOpenOutput() {},
    }));
    assert.match(execution, /<h2>Validate rules<\/h2>/);
    assert.doesNotMatch(execution, /Execution output folder/);
    assert.match(execution, />Manual</);
    assert.match(execution, />AI agent</);
    assert.match(execution, /Check age/);
    assert.match(execution, /Output destination/);
    assert.match(execution, /Download to this device/);
    assert.match(execution, /Save to application folder on server/);
    assert.match(execution, /Validate and save output/);
    assert.doesNotMatch(execution, /Configure output destination/);

    const { default: ExecutionHistoryTab } = await vite.ssrLoadModule("/src/ExecutionHistoryTab.jsx");
    const executionHistory = renderToStaticMarkup(React.createElement(ExecutionHistoryTab, { applicationId: 1 }));
    assert.match(executionHistory, /Validation history/);
    assert.match(executionHistory, /Filter by run date \(UTC\)/);
    for (const label of ["All dates", "Today", "This week", "This month", "Custom date range"]) {
      assert.match(executionHistory, new RegExp(label));
    }

    const { default: RuleImporter } = await vite.ssrLoadModule("/src/RuleImporter.jsx");
    const props = {
      applications: [{ id: 1, name: "Application A" }], loading: false, applicationsError: "",
    };
    const importer = renderToStaticMarkup(React.createElement(RuleImporter, { ...props, operation: "import" }));
    assert.match(importer, /<h1 id="page-title">Importer<\/h1>/);
    assert.match(importer, /Application package/);
    assert.match(importer, /Application name/);
    for (const label of ["Draft", "Approved", "Active", "Inactive"]) assert.match(importer, new RegExp(`> ${label}<`));
    assert.match(importer, /Import application/);
    assert.match(importer, /Include full version history/);
    assert.match(importer, /latest version and its approved version if different/);

    const exporter = renderToStaticMarkup(React.createElement(RuleImporter, { ...props, operation: "export" }));
    assert.match(exporter, /<h1 id="page-title">Exporter<\/h1>/);
    assert.match(exporter, /Select an application/);
    assert.match(exporter, /Application A/);
    assert.match(exporter, /Export application/);
    assert.match(exporter, /Rule status to export/);
    assert.match(exporter, /Activation state to export/);
    assert.match(exporter, /Include input samples and cached secondary-source data/);
    assert.match(exporter, /Include full version history/);
  } finally {
    if (previousWindow === undefined) delete globalThis.window;
    else globalThis.window = previousWindow;
    await vite.close();
  }
});
