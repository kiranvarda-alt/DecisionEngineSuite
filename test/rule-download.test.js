import { test } from "node:test";
import assert from "node:assert/strict";
import { resolveObjectURL } from "node:buffer";
import { createServer } from "vite";

test("downloads validated XML with a safe filename and the processed field", async () => {
  const vite = await createServer({ server: { middlewareMode: true }, appType: "custom", logLevel: "silent" });
  const previousDocument = globalThis.document;
  const previousWindow = globalThis.window;
  let anchor;
  let cleanup;
  try {
    globalThis.document = {
      createElement(tag) {
        assert.equal(tag, "a");
        anchor = { click() { this.clicked = true; } };
        return anchor;
      },
    };
    globalThis.window = { setTimeout(callback) { cleanup = callback; } };
    const { downloadProcessedXml } = await vite.ssrLoadModule("/src/ApplicationWorkspace.jsx");
    const file = new File(["<record><id>1</id></record>"], "My Input.XML", { type: "application/xml" });
    await downloadProcessedXml(file, file.name, [{ decision: "approved" }], "decision", "", []);
    assert.equal(anchor.clicked, true);
    assert.equal(anchor.download, "my-input-updated.xml");
    assert.match(await resolveObjectURL(anchor.href).text(), /<decision>approved<\/decision>/);
    cleanup();
    assert.equal(resolveObjectURL(anchor.href), undefined);
  } finally {
    if (previousDocument === undefined) delete globalThis.document;
    else globalThis.document = previousDocument;
    if (previousWindow === undefined) delete globalThis.window;
    else globalThis.window = previousWindow;
    await vite.close();
  }
});
