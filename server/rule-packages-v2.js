import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";

function packageError(message, status = 400, conflicts) {
  return Object.assign(new Error(message), { status, conflicts });
}

function object(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function createRulePackagesV2(database, helpers) {
  const { listRules, findRuleByUid, listRuleVersions, findApplicationLetter,
    insertApplicationLetter, insertRule, updateRule, insertRuleVersion, serializeRule, serializeRuleVersion,
    serializeApplicationLetter, listApplicationLetters, validOutputRootPath, validRulePriority, validLetterCode } = helpers;

  function exportPackage(applicationId, application, params) {
    function filterValues(key, allowed) {
      const values = params.has(key) ? params.get(key).split(",") : allowed;
      if (!values.length || values.some((value) => !allowed.includes(value))) {
        throw packageError(`Choose valid ${key} filters.`);
      }
      return new Set(values);
    }
    const approvals = filterValues("approval", ["draft", "approved"]);
    const states = filterValues("state", ["active", "inactive"]);
    const rules = listRules.all(applicationId).filter((rule) =>
      approvals.has(rule.approved_version === rule.version ? "approved" : "draft")
      && states.has(rule.is_active ? "active" : "inactive")
    ).map((rule) => {
      const versions = listRuleVersions.all(rule.id).map((version) => {
        const letter = version.letter_code ? findApplicationLetter.get(applicationId, version.letter_code) : null;
        if (version.letter_code && !letter && (version.version === rule.version || version.version === rule.approved_version)) {
          throw packageError(`Letter code ${version.letter_code} required by rule ${rule.id} is missing.`, 409);
        }
        return { ...serializeRuleVersion(version), letter: letter ? { code: letter.code, name: letter.name } : null };
      });
      if (!versions.some((version) => version.version === rule.version)
        || (rule.approved_version != null && !versions.some((version) => version.version === rule.approved_version))) {
        throw packageError(`A required version of rule ${rule.id} is missing.`, 409);
      }
      if (rule.is_active && rule.approved_version == null) throw packageError(`Active rule ${rule.id} has no approved version.`, 409);
      return {
        ruleUid: rule.rule_uid, version: rule.version, approvedVersion: rule.approved_version,
        active: Boolean(rule.is_active), createdAt: rule.created_at, versions,
      };
    });
    return {
      format: "decision-engine-rules",
      formatVersion: 2,
      sourceApplication: application.name,
      application: {
        name: application.name,
        category: application.category,
        status: application.status,
        metadata: JSON.parse(application.metadata),
      },
      rules,
    };
  }

  function importPackage(applicationId, body, { withinTransaction = false } = {}) {
    if (!object(body) || body.format !== "decision-engine-rules" || body.formatVersion !== 2
      || typeof body.sourceApplication !== "string" || !body.sourceApplication.trim() || body.sourceApplication.length > 100
      || !Array.isArray(body.rules) || !body.rules.length
      || (body.renames !== undefined && !object(body.renames))) {
      throw packageError("Choose a valid, non-empty rule package.");
    }
    const seen = new Set();
    const packageLetters = new Map();
    const invalid = () => { throw packageError("The rule package contains invalid or duplicate rule data."); };
    for (const rule of body.rules) {
      if (!object(rule) || typeof rule.ruleUid !== "string"
        || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(rule.ruleUid)
        || seen.has(rule.ruleUid) || !Number.isSafeInteger(rule.version) || rule.version < 1
        || !(rule.approvedVersion === null || (Number.isSafeInteger(rule.approvedVersion) && rule.approvedVersion > 0))
        || typeof rule.active !== "boolean" || (rule.active && rule.approvedVersion === null)
        || typeof rule.createdAt !== "string" || !Number.isFinite(Date.parse(rule.createdAt))
        || !Array.isArray(rule.versions) || !rule.versions.length) invalid();
      seen.add(rule.ruleUid);
      const versions = new Set();
      for (const version of rule.versions) {
        if (!object(version) || !Number.isSafeInteger(version.version) || version.version < 1 || version.version > rule.version
          || versions.has(version.version) || typeof version.variableName !== "string" || !version.variableName.trim()
          || typeof version.ruleName !== "string" || !version.ruleName.trim()
          || typeof version.description !== "string" || !version.description.trim()
          || typeof version.outputRootPath !== "string" || !validOutputRootPath(version.outputRootPath)
          || !validRulePriority(version.priority) || typeof version.letterCode !== "string"
          || (version.letterCode && !validLetterCode(version.letterCode)) || !object(version.ruleJson)
          || typeof version.createdAt !== "string" || !Number.isFinite(Date.parse(version.createdAt))
          || (version.letter !== null && (!object(version.letter) || version.letter.code !== version.letterCode
            || typeof version.letter.name !== "string" || !version.letter.name.trim() || version.letter.name.length > 100))
          || (!version.letterCode && version.letter !== null)
          || (version.letterCode && !version.letter && (version.version === rule.version || version.version === rule.approvedVersion))) invalid();
        versions.add(version.version);
        if (version.letter) {
          const previousName = packageLetters.get(version.letterCode);
          if (previousName && previousName !== version.letter.name) invalid();
          packageLetters.set(version.letterCode, version.letter.name);
        }
      }
      if (!versions.has(rule.version) || (rule.approvedVersion !== null && !versions.has(rule.approvedVersion))) invalid();
    }

    if (!withinTransaction) database.exec("BEGIN IMMEDIATE");
    try {
      for (const [code, name] of packageLetters) {
        const existing = findApplicationLetter.get(applicationId, code);
        if (existing && existing.name !== name) throw packageError(`Letter code ${code} has a different name in the target application.`, 409);
      }
      const conflicts = [];
      const existingRules = listRules.all(applicationId);
      const existingNames = new Set(existingRules.map((rule) => rule.rule_name.toLowerCase()));
      const packageNames = new Set();
      for (const rule of body.rules) {
        const current = findRuleByUid.get(applicationId, rule.ruleUid);
        const source = new Map(rule.versions.map((version) => [version.version, version]));
        const latestName = source.get(rule.version).ruleName;
        const normalizedName = latestName.toLowerCase();
        const preservesExistingName = current && current.rule_name.toLowerCase() === normalizedName;
        const nameConflict = !preservesExistingName && (packageNames.has(normalizedName) || existingNames.has(normalizedName));
        packageNames.add(normalizedName);
        const targetVersions = current ? listRuleVersions.all(current.id) : [];
        const diverged = current && (current.version > rule.version || targetVersions.some((version) => {
          const incoming = source.get(version.version);
          if (!incoming) return true;
          const { letter, ...incomingVersion } = incoming;
          return !isDeepStrictEqual(serializeRuleVersion(version), incomingVersion);
        }));
        if (diverged || nameConflict) {
          conflicts.push({ ruleUid: rule.ruleUid, ruleName: latestName, reason: diverged ? "history" : "name" });
        }
      }
      const renames = body.renames ?? {};
      const conflictUids = new Set(conflicts.map((conflict) => conflict.ruleUid));
      if (Object.keys(renames).some((uid) => !conflictUids.has(uid))) {
        throw packageError("The conflicts changed. Review the package and try again.", 409);
      }
      const unresolved = conflicts.filter((conflict) => !Object.hasOwn(renames, conflict.ruleUid));
      if (unresolved.length) throw packageError("Some rule histories conflict. Rename the incoming rules or cancel the import.", 409, unresolved);
      const names = new Set(existingNames);
      for (const rule of body.rules) {
        if (!conflictUids.has(rule.ruleUid)) {
          names.add(rule.versions.find((version) => version.version === rule.version).ruleName.toLowerCase());
        }
      }
      for (const conflict of conflicts) {
        const name = renames[conflict.ruleUid];
        if (typeof name !== "string" || !name.trim() || name.trim().length > 256
          || name.trim().toLowerCase() === conflict.ruleName.toLowerCase() || names.has(name.trim().toLowerCase())) {
          throw packageError("Choose a different, unused name of at most 256 characters for each conflicting rule.");
        }
        names.add(name.trim().toLowerCase());
      }

      const now = new Date().toISOString();
      for (const [code, name] of packageLetters) {
        if (!findApplicationLetter.get(applicationId, code)) insertApplicationLetter.run(applicationId, name, code, now, now);
      }
      for (const rule of body.rules) {
        const renamed = Object.hasOwn(renames, rule.ruleUid);
        const current = renamed ? null : findRuleByUid.get(applicationId, rule.ruleUid);
        const latest = rule.versions.find((version) => version.version === rule.version);
        let id = current?.id;
        if (!current) {
          id = insertRule.run(applicationId, latest.variableName, latest.outputRootPath, latest.priority, rule.version,
            latest.ruleName, latest.letterCode, latest.description, JSON.stringify(latest.ruleJson),
            rule.createdAt, now, renamed ? randomUUID() : rule.ruleUid).lastInsertRowid;
        }
        const targetVersions = current ? new Set(listRuleVersions.all(id).map((version) => version.version)) : new Set();
        for (const version of rule.versions) {
          if (!targetVersions.has(version.version)) {
            insertRuleVersion.run(id, version.version, version.variableName, version.outputRootPath, version.priority,
              version.ruleName, version.letterCode, version.description, JSON.stringify(version.ruleJson), version.createdAt);
          }
        }
        let finalVersion = rule.version;
        let finalName = latest.ruleName;
        let approvedVersion = rule.approvedVersion;
        if (renamed) {
          if (finalVersion >= Number.MAX_SAFE_INTEGER) throw packageError("Rule version is too large to rename.");
          finalVersion += 1;
          finalName = renames[rule.ruleUid].trim();
          insertRuleVersion.run(id, finalVersion, latest.variableName, latest.outputRootPath, latest.priority,
            finalName, latest.letterCode, latest.description, JSON.stringify(latest.ruleJson), now);
          if (rule.approvedVersion === rule.version) approvedVersion = finalVersion;
        }
        const changed = !current || targetVersions.size !== rule.versions.length || current.version !== finalVersion
          || current.approved_version !== approvedVersion || Boolean(current.is_active) !== rule.active;
        if (changed) {
          updateRule.run(latest.variableName, latest.outputRootPath, latest.priority, finalVersion, finalName,
            latest.letterCode, latest.description, JSON.stringify(latest.ruleJson), now, id);
          database.prepare("UPDATE decision_rules SET approved_version = ?, is_active = ? WHERE id = ?")
            .run(approvedVersion, Number(rule.active), id);
        }
      }
      if (!withinTransaction) database.exec("COMMIT");
    } catch (error) {
      if (!withinTransaction) database.exec("ROLLBACK");
      throw error;
    }
    return {
      rules: listRules.all(applicationId).map(serializeRule),
      letters: listApplicationLetters.all(applicationId).map(serializeApplicationLetter),
    };
  }

  return { exportPackage, importPackage };
}
