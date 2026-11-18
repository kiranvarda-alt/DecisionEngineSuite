import test from "node:test";
import assert from "node:assert/strict";
import { redactXmlTemplate } from "../src/adapters.js";
import { executeSelectedRules } from "../src/execution.js";

test("redacts XML text and attribute values while keeping the sample structure", () => {
  const template = redactXmlTemplate(
    '<?xml version="1.0"?><Root xmlns="urn:case"><Cases><Case id="private-id"><Name>Alice</Name><Age>37</Age></Case></Cases></Root>',
  );
  assert.match(template, /xmlns="urn:decision-engine-template"/);
  assert.match(template, /id=""/);
  assert.doesNotMatch(template, /urn:case|Alice|37|private-id|version="1.0"/);
  assert.match(template, /<Name/);
  assert.match(template, /<Age/);
});

test("compacts repeated redacted records while retaining distinct XML structures", () => {
  const repeated = Array.from({ length: 10_000 }, (_, index) => `<Case id="${index}"><Name>Private</Name><Age>37</Age></Case>`).join("");
  const optionalVariant = "<Case><Name>Private</Name><Age>37</Age><Region>NW</Region></Case>";
  const template = redactXmlTemplate(`<Root><Cases>${repeated}${optionalVariant}</Cases></Root>`);
  assert.equal((template.match(/<Case(?:\s|>)/g) ?? []).length, 2);
  assert.doesNotMatch(template, /\n|\s{2,}/);
  assert.ok(template.length < 100_000);
  assert.doesNotMatch(template, /Private|37|NW/);
});

test("rejects XML entities before preparing an AI template", () => {
  assert.throws(
    () => redactXmlTemplate('<!DOCTYPE Case [<!ENTITY x "sensitive">]><Case><Name>&x;</Name></Case>'),
    /document types and entities are not supported/,
  );
});

test("executes every selected rule and returns per-rule match counts", () => {
  const rules = [
    {
      id: 1, ruleName: "Adult", letterCode: "ADULT", variableName: "adult",
      ruleJson: { condition: { field: "Age", operator: "gt", value: 18 }, action: { type: "decision", value: true } },
    },
    {
      id: 2, ruleName: "US case", letterCode: "", variableName: "usCase",
      ruleJson: { condition: { field: "Country", operator: "eq", value: "US" }, action: { type: "decision", value: true } },
    },
  ];
  const result = executeSelectedRules([
    { Age: 21, Country: "US" },
    { Age: 16, Country: "CA" },
  ], rules);

  assert.equal(result.error, "");
  assert.deepEqual(result.ruleResults.map(({ ruleName, matched, total }) => ({ ruleName, matched, total })), [
    { ruleName: "Adult", matched: 1, total: 2 },
    { ruleName: "US case", matched: 1, total: 2 },
  ]);
  assert.deepEqual(result.result.records, [
    { Age: 21, Country: "US", adult: true, usCase: true },
    { Age: 16, Country: "CA", adult: null, usCase: null },
  ]);
});

test("reports invalid rules instead of skipping their execution details", () => {
  const result = executeSelectedRules([{ Age: 21 }], [
    {
      id: 1, ruleName: "Valid", variableName: "valid",
      ruleJson: { condition: { field: "Age", operator: "gt", value: 18 }, action: { type: "decision", value: true } },
    },
    {
      id: 2, ruleName: "Missing input", variableName: "missing",
      ruleJson: { condition: { field: "Unknown", operator: "eq", value: "x" }, action: { type: "decision", value: true } },
    },
  ]);

  assert.equal(result.result, null);
  assert.equal(result.ruleResults[0].valid, true);
  assert.equal(result.ruleResults[1].valid, false);
  assert.match(result.ruleResults[1].error, /does not contain the field "Unknown"/);
});
