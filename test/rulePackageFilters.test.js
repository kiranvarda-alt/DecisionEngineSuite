import { test } from "node:test";
import assert from "node:assert/strict";
import { filterRulePackage } from "../src/rulePackageFilters.js";

test("package filters combine approval status and activation while preserving rule history", () => {
  const rules = [
    { version: 2, approvedVersion: 1, active: true, versions: [1, 2] },
    { version: 1, approvedVersion: 1, active: true, versions: [1] },
    { version: 1, approvedVersion: null, active: false, versions: [1] },
    { version: 1, approvedVersion: 1, active: false, versions: [1] },
  ];
  const payload = { format: "decision-engine-rules", formatVersion: 2, sourceApplication: "Source", rules };
  assert.deepEqual(filterRulePackage(payload, ["draft"], ["active"]).rules, [rules[0]]);
  assert.deepEqual(filterRulePackage(payload, ["approved"], ["inactive"]).rules, [rules[3]]);
  assert.deepEqual(filterRulePackage(payload, ["draft", "approved"], ["active", "inactive"]).rules, rules);
  assert.equal(payload.rules.length, 4);
  assert.throws(() => filterRulePackage({ ...payload, rules: [{ ...rules[0], active: "active" }] }, ["draft"], ["active"]), /invalid rule status/);
});

test("legacy packages require both activation states because they do not contain activation data", () => {
  const payload = { format: "decision-engine-rules", formatVersion: 1, sourceApplication: "Source", rules: [{}] };
  assert.throws(() => filterRulePackage(payload, ["approved"], ["active"]), /do not contain activation/);
  assert.throws(() => filterRulePackage(payload, ["draft"], ["active", "inactive"]), /No rules/);
  assert.deepEqual(filterRulePackage(payload, ["approved"], ["active", "inactive"]).rules, payload.rules);
});
