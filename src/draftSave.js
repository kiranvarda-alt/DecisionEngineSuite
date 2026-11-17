export function confirmDraftSave({ approvalStatus, active, approvedVersion, validated }, confirm) {
  if (approvalStatus !== "draft") return active;

  const mustBeInactive = active && !approvedVersion;
  const warnings = [];
  if (!validated) warnings.push("This draft has not passed validation.");
  if (mustBeInactive) warnings.push("A rule without an approved version cannot be active. It will be saved as inactive.");
  if (warnings.length && !confirm(`${warnings.join(" ")} Save the draft to the database?`)) return null;
  return mustBeInactive ? false : active;
}
