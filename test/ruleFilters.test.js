import { test } from "node:test";
import assert from "node:assert/strict";
import { filterRulesByLetter, NO_LETTER_FILTER } from "../src/ruleFilters.js";

test("filters rules by letter type or absence of a letter", () => {
  const rules = [
    { id: 1, letterCode: "LEAVE" },
    { id: 2, letterCode: "" },
    { id: 3, letterCode: "OFFER" },
    { id: 4, letterCode: "LEAVE" },
  ];
  assert.deepEqual(filterRulesByLetter(rules, "").map((rule) => rule.id), [1, 2, 3, 4]);
  assert.deepEqual(filterRulesByLetter(rules, "LEAVE").map((rule) => rule.id), [1, 4]);
  assert.deepEqual(filterRulesByLetter(rules, NO_LETTER_FILTER).map((rule) => rule.id), [2]);
  assert.deepEqual(filterRulesByLetter(rules, "OTHER"), []);
});
