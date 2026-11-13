export const NO_LETTER_FILTER = "__no_letter__";

export function filterRulesByLetter(rules, filter) {
  if (!filter) return rules;
  return rules.filter((rule) => filter === NO_LETTER_FILTER ? !rule.letterCode : rule.letterCode === filter);
}
