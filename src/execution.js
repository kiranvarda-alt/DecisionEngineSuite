import { processRule, processRules } from "./ruleEngine.js";

export function containsSecondaryReference(value) {
  if (!value || typeof value !== "object") return false;
  if (Array.isArray(value)) return value.some(containsSecondaryReference);
  return Object.entries(value).some(([key, item]) =>
    ((key === "field" || key === "variable") && typeof item === "string" && item.startsWith("secondary."))
    || containsSecondaryReference(item));
}

export function executeSelectedRules(records, rules) {
  if (!Array.isArray(records) || !records.length) throw new Error("Load at least one input record before executing rules.");
  if (!Array.isArray(rules) || !rules.length) throw new Error("Select at least one rule before executing.");
  if (rules.some((rule) => containsSecondaryReference(rule.ruleJson))) {
    throw new Error("Secondary source fields cannot be used in rule validation yet.");
  }

  const ruleResults = rules.map((rule) => {
    try {
      const result = processRule(records, rule.ruleJson, rule.variableName);
      return {
        ruleId: rule.id,
        ruleName: rule.ruleName,
        letterCode: rule.letterCode ?? "",
        matched: result.matched,
        total: result.total,
        valid: true,
      };
    } catch (error) {
      return {
        ruleId: rule.id,
        ruleName: rule.ruleName,
        letterCode: rule.letterCode ?? "",
        matched: 0,
        total: records.length,
        valid: false,
        error: error.message,
      };
    }
  });
  const failures = ruleResults.filter((item) => !item.valid);
  if (failures.length) return { ruleResults, result: null, error: `${failures.length} selected rule${failures.length === 1 ? "" : "s"} could not be validated.` };

  try {
    return { ruleResults, result: processRules(records, rules), error: "" };
  } catch (error) {
    return { ruleResults, result: null, error: error.message };
  }
}
