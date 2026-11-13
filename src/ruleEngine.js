function fieldMatches(record, fieldPath) {
  if (Object.hasOwn(record, fieldPath)) {
    const direct = record[fieldPath];
    return (Array.isArray(direct) ? direct.flat(Infinity) : [direct]).map((value) => ({ value, indices: {} }));
  }

  const normalizedPath = fieldPath.replace(/\[\*\]/g, ".*");
  const parts = normalizedPath.split(".").filter(Boolean);
  const matches = [];
  function collectPath(value, remaining, offset, indices) {
    if (!remaining.length) {
      const values = Array.isArray(value) ? value.flat(Infinity) : [value];
      values.forEach((item) => matches.push({ value: item, indices }));
      return;
    }
    const [part, ...rest] = remaining;
    if (part === "*") {
      if (Array.isArray(value)) value.forEach((item, index) => collectPath(item, rest, offset + 1, { ...indices, [offset]: index }));
    } else if (Array.isArray(value)) {
      value.forEach((item) => collectPath(item, remaining, offset, indices));
    } else if (value && typeof value === "object" && Object.hasOwn(value, part)) {
      collectPath(value[part], rest, offset + 1, indices);
    }
  }

  for (const [key, value] of Object.entries(record)) {
    if (normalizedPath.startsWith(`${key}.`)) {
      const keyDepth = key.split(".").length;
      collectPath(value, parts.slice(keyDepth), keyDepth, {});
    }
  }
  if (matches.length) return matches;

  const fieldParts = parts.filter((part) => part !== "*").map((part) => part.toLowerCase());
  function collect(value) {
    if (Array.isArray(value)) {
      value.forEach(collect);
    } else if (value && typeof value === "object") {
      for (const [key, nested] of Object.entries(value)) {
        const keyParts = key.split(".").map((part) => part.toLowerCase());
        const pathMatches = keyParts.length <= fieldParts.length
          && keyParts.every((part, index) => part === fieldParts[fieldParts.length - keyParts.length + index]);
        if (pathMatches) {
          const values = Array.isArray(nested) ? nested.flat(Infinity) : [nested];
          values.forEach((item) => matches.push({ value: item, indices: {} }));
        }
        else collect(nested);
      }
    }
  }
  collect(record);
  return matches;
}

function fieldValues(record, fieldPath) {
  return fieldMatches(record, fieldPath).map(({ value }) => value);
}

function comparable(value) {
  if (typeof value === "number") return value;
  if (typeof value === "string" && value.trim() !== "" && Number.isFinite(Number(value))) return Number(value);
  return value;
}

const dateFormatTokens = ["yyyy", "SSS", "XXX", "XX", "yy", "MM", "dd", "HH", "mm", "ss", "M", "d", "H", "m", "s", "a", "Z"];

function tokenizeDateFormat(format) {
  if (typeof format !== "string" || !format.trim()) return null;
  if (/^yyyy-mm-dd$/i.test(format)) format = "yyyy-MM-dd";
  const parts = [];
  const fields = [];
  for (let index = 0; index < format.length;) {
    if (format[index] === "'") {
      const end = format.indexOf("'", index + 1);
      if (end < 0) return null;
      parts.push({ literal: format.slice(index + 1, end) });
      index = end + 1;
      continue;
    }
    const token = dateFormatTokens.find((item) => format.startsWith(item, index));
    if (token) {
      parts.push({ token });
      fields.push(token);
      index += token.length;
      continue;
    }
    if (/[A-Za-z]/.test(format[index])) return null;
    parts.push({ literal: format[index] });
    index += 1;
  }
  const hasYear = fields.some((token) => token === "yyyy" || token === "yy");
  const hasMonth = fields.some((token) => token === "MM" || token === "M");
  const hasDay = fields.some((token) => token === "dd" || token === "d");
  return hasYear && hasMonth && hasDay ? parts : null;
}

export function isValidDateFormat(format) {
  return tokenizeDateFormat(format) !== null;
}

function dateTimestampForFormat(value, format) {
  const parts = tokenizeDateFormat(format);
  if (!parts || typeof value !== "string") return undefined;
  const dateOnly = !parts.some((part) => part.token && ["HH", "H", "mm", "m", "ss", "s", "SSS", "a", "XXX", "XX", "Z"].includes(part.token));
  const tokenPatterns = {
    yyyy: "\\d{4}", yy: "\\d{2}", MM: "\\d{1,2}", M: "\\d{1,2}", dd: "\\d{1,2}", d: "\\d{1,2}",
    HH: "\\d{1,2}", H: "\\d{1,2}", mm: "\\d{1,2}", m: "\\d{1,2}", ss: "\\d{1,2}", s: "\\d{1,2}",
    SSS: "\\d{1,3}", a: "AM|PM", XXX: "Z|[+-]\\d{2}:\\d{2}", XX: "Z|[+-]\\d{4}", Z: "Z|[+-]\\d{4}",
  };
  let pattern = "^";
  const captures = [];
  for (const part of parts) {
    if (part.token) {
      pattern += `(${tokenPatterns[part.token]})`;
      captures.push(part.token);
    } else {
      pattern += part.literal.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    }
  }
  if (dateOnly) pattern += "(?:[T ]\\d{2}:\\d{2}(?::\\d{2}(?:\\.\\d{1,3})?)?(?:Z|[+-]\\d{2}:?\\d{2})?)?";
  const match = value.trim().match(new RegExp(`${pattern}$`, "i"));
  if (!match) return undefined;
  const parsed = {};
  captures.forEach((token, index) => {
    const raw = match[index + 1];
    if (token === "yyyy" || token === "yy") parsed.year = token === "yy" ? Number(raw) + (Number(raw) < 70 ? 2000 : 1900) : Number(raw);
    else if (token === "MM" || token === "M") parsed.month = Number(raw);
    else if (token === "dd" || token === "d") parsed.day = Number(raw);
    else if (token === "HH" || token === "H") parsed.hour = Number(raw);
    else if (token === "mm" || token === "m") parsed.minute = Number(raw);
    else if (token === "ss" || token === "s") parsed.second = Number(raw);
    else if (token === "SSS") parsed.millisecond = Number(raw);
    else if (token === "a") parsed.meridiem = raw.toUpperCase();
    else if (token === "XXX" || token === "XX" || token === "Z") parsed.timezone = raw.toUpperCase();
  });
  if (parsed.meridiem) {
    if (parsed.hour < 1 || parsed.hour > 12) return undefined;
    parsed.hour = (parsed.hour % 12) + (parsed.meridiem === "PM" ? 12 : 0);
  }
  const year = parsed.year;
  const month = parsed.month;
  const day = parsed.day;
  const hour = parsed.hour ?? 0;
  const minute = parsed.minute ?? 0;
  const second = parsed.second ?? 0;
  const millisecond = parsed.millisecond ?? 0;
  if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59 || second > 59 || millisecond > 999) return undefined;
  const date = new Date(0);
  date.setUTCHours(hour, minute, second, millisecond);
  date.setUTCFullYear(year, month - 1, day);
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) return undefined;
  let offset = 0;
  if (parsed.timezone && parsed.timezone !== "Z") {
    const digits = parsed.timezone.replace(":", "");
    const hours = Number(digits.slice(1, 3));
    const minutes = Number(digits.slice(3, 5));
    if (hours > 14 || minutes > 59) return undefined;
    offset = (hours * 60 + minutes) * (digits[0] === "+" ? 1 : -1);
  }
  return date.getTime() - offset * 60_000;
}

function dateTimestamp(value, format = "") {
  if (format) return dateTimestampForFormat(value, format);
  if (typeof value !== "string") return undefined;
  const text = value.trim();
  const isoDate = text.match(/^(\d{4})-(\d{2})-(\d{2})(?:$|[T ])/);
  const usDate = text.match(/^(\d{1,2})[/-](\d{1,2})[/-](\d{4})$/);
  if (!isoDate && !usDate) return undefined;
  const year = Number(isoDate?.[1] ?? usDate[3]);
  const month = Number(isoDate?.[2] ?? usDate[1]);
  const day = Number(isoDate?.[3] ?? usDate[2]);
  const date = new Date(0);
  date.setUTCHours(0, 0, 0, 0);
  date.setUTCFullYear(year, month - 1, day);
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) return undefined;
  if (usDate) return date.getTime();
  const timestamp = Date.parse(text);
  return Number.isNaN(timestamp) ? undefined : timestamp;
}

function compareAggregateValues(left, right, useDates, dateFormat) {
  if (useDates) return dateTimestamp(left, dateFormat) - dateTimestamp(right, dateFormat);
  const leftValue = comparable(left);
  const rightValue = comparable(right);
  if (leftValue > rightValue) return 1;
  if (leftValue < rightValue) return -1;
  return 0;
}

function aggregateScalarValues(value) {
  if (Array.isArray(value)) return value.flatMap(aggregateScalarValues);
  if (value && typeof value === "object" && Object.hasOwn(value, "#text")) {
    return aggregateScalarValues(value["#text"]);
  }
  return [value];
}

function compare(value, operator, expected, dateFormat = "") {
  if (dateFormat && ["eq", "equals", "equal", "ne", "not_equals", "gt", "gte", "lt", "lte"].includes(operator)) {
    const actualDate = dateTimestamp(value, dateFormat);
    const expectedDate = dateTimestamp(expected, dateFormat);
    if (actualDate !== undefined && expectedDate !== undefined) {
      if (operator === "eq" || operator === "equals" || operator === "equal") return actualDate === expectedDate;
      if (operator === "ne" || operator === "not_equals") return actualDate !== expectedDate;
      if (operator === "gt") return actualDate > expectedDate;
      if (operator === "gte") return actualDate >= expectedDate;
      if (operator === "lt") return actualDate < expectedDate;
      if (operator === "lte") return actualDate <= expectedDate;
    }
    if (dateTimestamp(value) !== undefined || dateTimestamp(expected) !== undefined) {
      throw new Error(`Date values do not match the specified format "${dateFormat}".`);
    }
  }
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

function extractionValues(record, condition, fieldPath, dateFormat) {
  const actionMatches = fieldMatches(record, fieldPath);
  if (!condition || typeof condition !== "object" || Array.isArray(condition) || condition.all || condition.any || condition.not) {
    return actionMatches.map(({ value }) => value);
  }
  const conditionField = condition.field ?? condition.variable;
  if (typeof conditionField !== "string") return actionMatches.map(({ value }) => value);
  const conditionMatches = fieldMatches(record, conditionField);
  const conditionParts = conditionField.replace(/\[\*\]/g, ".*").split(".").filter(Boolean);
  const actionParts = fieldPath.replace(/\[\*\]/g, ".*").split(".").filter(Boolean);
  let sharedWildcards = [];
  for (let index = 0; index < Math.min(conditionParts.length, actionParts.length) && conditionParts[index] === actionParts[index]; index += 1) {
    if (conditionParts[index] === "*") sharedWildcards.push(index);
  }
  if (!sharedWildcards.length) return actionMatches.map(({ value }) => value);
  return actionMatches.filter((actionMatch) => conditionMatches.some((conditionMatch) => (
    sharedWildcards.every((index) => actionMatch.indices[index] === conditionMatch.indices[index])
    && compare(conditionMatch.value, condition.operator ?? "eq", condition.value, dateFormat)
  ))).map(({ value }) => value);
}

export function evaluateCondition(record, condition, dateFormat = "") {
  if (!condition || typeof condition !== "object" || Array.isArray(condition)) throw new Error("Rule condition must be an object.");
  if (Array.isArray(condition.all)) return condition.all.every((item) => evaluateCondition(record, item, dateFormat));
  if (Array.isArray(condition.any)) return condition.any.some((item) => evaluateCondition(record, item, dateFormat));
  if (condition.not) return !evaluateCondition(record, condition.not, dateFormat);
  if (typeof condition.expression === "string") throw new Error("Convert the description to a supported JSON condition before validating.");

  const field = condition.field ?? condition.variable;
  const operator = condition.operator ?? "eq";
  if (typeof field !== "string" || !field.trim()) throw new Error("Rule condition must include a field name.");
  const values = fieldValues(record, field);
  if (!values.length) return false;
  return values.some((value) => compare(value, operator, condition.value, dateFormat));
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
  if (rule.dateFormat != null && (typeof rule.dateFormat !== "string" || !isValidDateFormat(rule.dateFormat))) {
    throw new Error("The rule contains an unsupported date format.");
  }
  const resultField = outputField.trim()
    || (typeof rule.resultField === "string" && rule.resultField.trim())
    || "decision_result";
  if (records.some((record) => Object.hasOwn(record, resultField))) {
    throw new Error(`The input already contains "${resultField}". Choose a new output field name.`);
  }
  const actionValue = rule.action.value ?? rule.action.result ?? rule.action.type ?? true;
  let matched = 0;
  if (rule.action.type === "extract") {
    if (typeof rule.action.field !== "string" || !rule.action.field.trim()) {
      throw new Error("An extraction action must include an input field.");
    }
    assertFieldsExist(records, [...findConditionFields(rule.condition), rule.action.field]);
    const matchedRows = [];
    const output = records.map((record) => {
      const passes = evaluateCondition(record, rule.condition, rule.dateFormat);
      matchedRows.push(passes);
      if (!passes) return { ...record, [resultField]: null };
      matched += 1;
      const values = extractionValues(record, rule.condition, rule.action.field, rule.dateFormat).filter((value) => value != null);
      return { ...record, [resultField]: values.length === 0 ? null : values.length === 1 ? values[0] : values };
    });
    return { records: output, resultField, matched, matchedRows, total: records.length };
  }

  if (rule.action.type === "aggregate") {
    if (!["max", "min"].includes(rule.action.operation)) {
      throw new Error(`Unsupported aggregation operation: ${rule.action.operation}`);
    }
    if (typeof rule.action.field !== "string" || !rule.action.field.trim()) {
      throw new Error("An aggregation action must include an input field.");
    }
    assertFieldsExist(records, [rule.action.field]);
    const valuesByRecord = records.map((record) => fieldValues(record, rule.action.field).filter((value) => value != null));
    const values = valuesByRecord.flatMap(aggregateScalarValues);
    if (values.some((value) => value && typeof value === "object")) {
      throw new Error(`Aggregation field "${rule.action.field}" resolves to structured XML elements. Choose a leaf field with scalar values.`);
    }
    const dateValues = values.map((value) => dateTimestamp(value, rule.dateFormat));
    const hasDateValues = dateValues.some((value) => value !== undefined);
    if ((rule.dateFormat || hasDateValues) && dateValues.some((value) => value === undefined)) {
      throw new Error(`Aggregation field "${rule.action.field}" contains invalid or mixed date values.`);
    }
    const useDates = values.length > 0 && hasDateValues;
    const extreme = values.reduce((current, value) => {
      if (current === undefined) return value;
      const comparison = compareAggregateValues(value, current, useDates, rule.dateFormat);
      return (rule.action.operation === "max" ? comparison > 0 : comparison < 0) ? value : current;
    }, undefined);
    matched = valuesByRecord.filter((recordValues) => recordValues.length > 0).length;
    const output = records.map((record) => ({ ...record, [resultField]: extreme ?? null }));
    return { records: output, resultField, matched, matchedRows: records.map(() => extreme !== undefined), total: records.length };
  }

  assertFieldsExist(records, findConditionFields(rule.condition));
  const matchedRows = [];
  const output = records.map((record) => {
    const passes = evaluateCondition(record, rule.condition, rule.dateFormat);
    matchedRows.push(passes);
    if (passes) matched += 1;
    return { ...record, [resultField]: passes ? actionValue : null };
  });
  return { records: output, resultField, matched, matchedRows, total: records.length };
}

export function processRules(records, rules) {
  if (!Array.isArray(rules) || !rules.length) throw new Error("Save or create at least one rule before running the rule set.");
  const orderedRules = [...rules].sort((left, right) => left.priority - right.priority || left.id - right.id);
  const output = records.map((record) => ({ ...record }));
  const assignedFields = records.map(() => new Set());
  const matchedRows = records.map(() => false);

  for (const rule of orderedRules) {
    const variableName = rule.variableName ?? rule.variable;
    if (typeof variableName !== "string" || !variableName.trim() || !rule.ruleJson) {
      throw new Error(`Rule "${rule.ruleName ?? "unnamed"}" is incomplete.`);
    }
    let result;
    try {
      result = processRule(records, rule.ruleJson, variableName);
    } catch (error) {
      throw new Error(`Rule "${rule.ruleName ?? variableName}" failed: ${error.message}`);
    }
    for (let index = 0; index < records.length; index += 1) {
      if (!Object.hasOwn(output[index], variableName)) output[index][variableName] = null;
      if (result.matchedRows[index]) {
        matchedRows[index] = true;
        if (!assignedFields[index].has(variableName)) {
          output[index][variableName] = result.records[index][variableName];
          assignedFields[index].add(variableName);
        }
      }
    }
  }

  return {
    records: output,
    matched: matchedRows.filter(Boolean).length,
    total: records.length,
    rulesExecuted: orderedRules.length,
  };
}