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

test("application packages may contain no rules but reject filters that exclude every rule", () => {
  const payload = {
    format: "decision-engine-rules", formatVersion: 2, sourceApplication: "Empty application",
    application: { name: "Empty application" }, rules: [],
  };
  assert.deepEqual(filterRulePackage(payload, ["draft", "approved"], ["active", "inactive"]).rules, []);
  const populated = { ...payload, rules: [{ version: 1, approvedVersion: 1, active: true, versions: [1] }] };
  assert.throws(() => filterRulePackage(populated, ["draft"], ["active"]), /No rules/);
});

test("latest-version imports retain the latest and approved versions while full history is optional", () => {
  const rule = { version: 3, approvedVersion: 1, active: true, versions: [{ version: 3 }, { version: 2 }, { version: 1 }] };
  const payload = {
    format: "decision-engine-rules", formatVersion: 2, sourceApplication: "Source", rules: [rule],
  };
  const latest = filterRulePackage(payload, ["draft"], ["active"], false);
  assert.deepEqual(latest.rules[0].versions.map((version) => version.version), [3, 1]);
  assert.deepEqual(filterRulePackage(payload, ["draft"], ["active"]).rules[0].versions, rule.versions);
  assert.deepEqual(rule.versions.map((version) => version.version), [3, 2, 1]);
});
