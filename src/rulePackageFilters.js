export function filterRulePackage(payload, approvals, states, includeHistory = true) {
  if (payload?.format !== "decision-engine-rules" || ![1, 2].includes(payload.formatVersion)
    || typeof payload.sourceApplication !== "string" || !payload.sourceApplication.trim() || !Array.isArray(payload.rules)) {
    throw new Error("Choose a valid rule package.");
  }
  let rules;
  if (payload.formatVersion === 2) {
    if (payload.rules.some((rule) => !rule || !Number.isSafeInteger(rule.version)
      || !(rule.approvedVersion === null || Number.isSafeInteger(rule.approvedVersion))
      || typeof rule.active !== "boolean" || !Array.isArray(rule.versions))) {
      throw new Error("The rule package contains invalid rule status or history.");
    }
    rules = payload.rules.filter((rule) =>
      approvals.includes(rule.approvedVersion === rule.version ? "approved" : "draft")
      && states.includes(rule.active ? "active" : "inactive")
    );
  } else {
    if (states.length !== 2) throw new Error("Legacy packages do not contain activation states. Select both Active and Inactive to import.");
    rules = approvals.includes("approved") ? payload.rules : [];
  }
  if (!rules.length && (payload.rules.length > 0
    || !payload.application || typeof payload.application !== "object")) {
    throw new Error("No rules in the package match the selected status and state.");
  }
  const selectedRules = includeHistory || payload.formatVersion === 1 ? rules : rules.map((rule) => {
    const requiredVersions = new Set([rule.version, rule.approvedVersion]);
    return { ...rule, versions: rule.versions.filter((version) => version && requiredVersions.has(version.version)) };
  });
  return { ...payload, rules: selectedRules };
}
