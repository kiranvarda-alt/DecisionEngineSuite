function fieldValues(record, fieldPath) {
  if (Object.hasOwn(record, fieldPath)) {
    const direct = record[fieldPath];
    return Array.isArray(direct) ? direct.flat(Infinity) : [direct];
  }

  const parts = fieldPath.replace(/\[\*\]/g, ".*").split(".").filter(Boolean);
  let values = [record];
  for (const part of parts) {
    if (part === "*") {
      values = values.flatMap((value) => Array.isArray(value) ? value : []);
    } else {
      values = values.flatMap((value) => {
        if (!value || typeof value !== "object") return [];
        if (Array.isArray(value)) return value.flatMap((item) => Object.hasOwn(item ?? {}, part) ? [item[part]] : []);
        return Object.hasOwn(value, part) ? [value[part]] : [];
      });
    }
  }

  if (values.length) return values.flat(Infinity);

  const leafName = parts.filter((part) => part !== "*").at(-1);
  const matches = [];
  function collect(value) {
    if (Array.isArray(value)) {
      value.forEach(collect);
    } else if (value && typeof value === "object") {
      for (const [key, nested] of Object.entries(value)) {
        if (key.toLowerCase() === leafName.toLowerCase()) matches.push(...(Array.isArray(nested) ? nested.flat(Infinity) : [nested]));
        else collect(nested);
      }
    }
  }
  collect(record);
  return matches;
}

function comparable(value) {
  if (typeof value === "number") return value;
  if (typeof value === "string" && value.trim() !== "" && Number.isFinite(Number(value))) return Number(value);
  return value;
}

function compare(value, operator, expected) {
  const actual = comparable(value);
  const target = comparable(expected);
  switch (operator) {
    case "eq":
    case "equals":
    case "equal":
      return actual === target || String(actual).toLowerCase() === String(target).toLowerCase();
    case "ne":
    case "not_equals":
      return !(actual === target || String(actual).toLowerCase() === String(target).toLowerCase());
    case "gt": return actual > target;
    case "gte": return actual >= target;
    case "lt": return actual < target;
    case "lte": return actual <= target;
    case "contains":
      return Array.isArray(value) ? value.some((item) => compare(item, "eq", expected)) : String(value ?? "").toLowerCase().includes(String(expected ?? "").toLowerCase());
    case "in":
      return Array.isArray(expected) && expected.some((item) => compare(value, "eq", item));
    case "exists": return expected === false ? value == null : value != null;
    default: throw new Error(`Unsupported rule operator: ${operator}`);
  }
}

export function evaluateCondition(record, condition) {
  if (!condition || typeof condition !== "object" || Array.isArray(condition)) throw new Error("Rule condition must be an object.");
  if (Array.isArray(condition.all)) return condition.all.every((item) => evaluateCondition(record, item));
  if (Array.isArray(condition.any)) return condition.any.some((item) => evaluateCondition(record, item));
  if (condition.not) return !evaluateCondition(record, condition.not);
  if (typeof condition.expression === "string") throw new Error("Convert the description to a supported JSON condition before validating.");

  const field = condition.field ?? condition.variable;
  const operator = condition.operator ?? "eq";
  if (typeof field !== "string" || !field.trim()) throw new Error("Rule condition must include a field name.");
  const values = fieldValues(record, field);
  if (!values.length) return false;
  return values.some((value) => compare(value, operator, condition.value));
}

function findConditionFields(condition) {
  if (!condition || typeof condition !== "object" || Array.isArray(condition)) return [];
  if (Array.isArray(condition.all)) return condition.all.flatMap(findConditionFields);
  if (Array.isArray(condition.any)) return condition.any.flatMap(findConditionFields);
  if (condition.not) return findConditionFields(condition.not);
  const field = condition.field ?? condition.variable;
  return typeof field === "string" && field.trim() ? [field] : [];
}

function assertFieldsExist(records, fields) {
  for (const field of fields) {
    if (!records.some((record) => fieldValues(record, field).length > 0)) {
      throw new Error(`The input XML does not contain the field "${field}". Check the field name in the rule description.`);
    }
  }
}

export function processRule(records, rule, outputField) {
  if (!records.length) throw new Error("Load at least one input adapter before validating a rule.");
  const resultField = outputField.trim()
    || (typeof rule.resultField === "string" && rule.resultField.trim())
    || "decision_result";
  if (records.some((record) => Object.hasOwn(record, resultField))) {
    throw new Error(`The input already contains "${resultField}". Choose a new output field name.`);
  }
  const actionValue = rule.action.value ?? rule.action.result ?? rule.action.type ?? true;
  let matched = 0;
  if (rule.action.type === "aggregate") {
    if (!["max", "min"].includes(rule.action.operation)) {
      throw new Error(`Unsupported aggregation operation: ${rule.action.operation}`);
    }
    if (typeof rule.action.field !== "string" || !rule.action.field.trim()) {
      throw new Error("An aggregation action must include an input field.");
    }
    assertFieldsExist(records, [rule.action.field]);
    const output = records.map((record) => {
      const values = fieldValues(record, rule.action.field).filter((value) => value != null);
      const extreme = values.reduce((current, value) => (
        current === undefined || (
          rule.action.operation === "max"
            ? comparable(value) > comparable(current)
            : comparable(value) < comparable(current)
        ) ? value : current
      ), undefined);
      if (extreme !== undefined) matched += 1;
      return { ...record, [resultField]: extreme ?? null };
    });
    return { records: output, resultField, matched, total: records.length };
  }

  assertFieldsExist(records, findConditionFields(rule.condition));
  const output = records.map((record) => {
    const passes = evaluateCondition(record, rule.condition);
    if (passes) matched += 1;
    return { ...record, [resultField]: passes ? actionValue : null };
  });
  return { records: output, resultField, matched, total: records.length };
}