import { test } from "node:test";
import assert from "node:assert/strict";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer } from "vite";

test("the dashboard exposes the importer with application and rule-status controls", async () => {
  const vite = await createServer({ server: { middlewareMode: true }, appType: "custom", logLevel: "silent" });
  const previousWindow = globalThis.window;
  try {
    globalThis.window = { location: { search: "" } };
    const { default: App } = await vite.ssrLoadModule("/src/App.jsx");
    const dashboard = renderToStaticMarkup(React.createElement(App));
    assert.match(dashboard, /<span>Importer<\/span>/);

    const { default: RuleImporter } = await vite.ssrLoadModule("/src/RuleImporter.jsx");
    const importer = renderToStaticMarkup(React.createElement(RuleImporter, {
      applications: [{ id: 1, name: "Application A" }], loading: false, applicationsError: "",
    }));
    assert.match(importer, /Select an application/);
    assert.match(importer, /Application A/);
    for (const label of ["Draft", "Approved", "Active", "Inactive"]) assert.match(importer, new RegExp(`> ${label}<`));
    assert.match(importer, /Export rules/);
    assert.match(importer, /Import as new application/);
  } finally {
    if (previousWindow === undefined) delete globalThis.window;
    else globalThis.window = previousWindow;
    await vite.close();
  }
});
