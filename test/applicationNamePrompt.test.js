import { test } from "node:test";
import assert from "node:assert/strict";
import { chooseApplicationName } from "../src/applicationNamePrompt.js";

test("application rename choices preserve, replace, or cancel the proposed name", () => {
  const options = { question: "Rename?", prompt: "Name?", keepOnDecline: true };
  const decline = { confirm: () => false, prompt: () => assert.fail("Name should not be requested") };
  assert.equal(chooseApplicationName("Original", options, decline), "Original");
  assert.equal(chooseApplicationName("Original", { ...options, keepOnDecline: false }, decline), null);
  assert.equal(chooseApplicationName("Original", options, { confirm: () => true, prompt: () => "  Renamed  " }), "Renamed");
  assert.equal(chooseApplicationName("Original", options, { confirm: () => true, prompt: () => null }), null);
  assert.throws(() => chooseApplicationName("Original", options, { confirm: () => true, prompt: () => " " }), /Application name/);
});
