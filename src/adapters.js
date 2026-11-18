import Papa from "papaparse";
import { XMLBuilder, XMLParser } from "fast-xml-parser";

function flattenObject(value, prefix = "", result = {}) {
  for (const [key, nested] of Object.entries(value ?? {})) {
    const field = prefix ? `${prefix}.${key}` : key;
    if (Array.isArray(nested)) {
      result[field] = nested.map(normalizeNestedValue);
    } else if (nested && typeof nested === "object" && !Array.isArray(nested) && !(nested instanceof Date)) {
      flattenObject(nested, field, result);
    } else {
      result[field] = nested instanceof Date ? nested.toISOString() : typeof nested === "bigint" ? nested.toString() : nested;
    }
  }
  return result;
}

function normalizeNestedValue(value) {
  if (Array.isArray(value)) return value.map(normalizeNestedValue);
  if (value instanceof Date) return value.toISOString();
  if (typeof value === "bigint") return value.toString();
  if (value && typeof value === "object") return flattenObject(value);
  return value;
}

function findRecordArray(value) {
  if (Array.isArray(value) && value.every((item) => item && typeof item === "object" && !Array.isArray(item))) return value;
  if (value && typeof value === "object") {
    for (const nested of Object.values(value)) {
      const rows = findRecordArray(nested);
      if (rows) return rows;
    }
  }
  return null;
}

function collectFieldDescriptors(records) {
  const descriptors = new Map();

  function visit(name, values, insideArray = false) {
    const isArray = insideArray || values.some(Array.isArray);
    const existing = descriptors.get(name);
    descriptors.set(name, { name, isArray: Boolean(existing?.isArray || isArray) });

    const objects = values.flatMap((value) => Array.isArray(value) ? value : [value])
      .filter((value) => value && typeof value === "object" && !Array.isArray(value) && !(value instanceof Date));
    const childKeys = [...new Set(objects.flatMap((value) => Object.keys(value)))];
    for (const key of childKeys) {
      visit(`${name}${isArray ? "[*]" : ""}.${key}`, objects.map((value) => value[key]), insideArray || isArray);
    }
  }

  const names = [...new Set(records.flatMap((record) => Object.keys(record)))];
  for (const name of names) visit(name, records.map((record) => record[name]));
  return [...descriptors.values()];
}

function findBestXmlRecordArray(value, path = [], candidates = []) {
  if (Array.isArray(value)) {
    value.forEach((item, index) => findBestXmlRecordArray(item, [...path, index], candidates));
    return candidates;
  }
  if (!value || typeof value !== "object") return candidates;
  for (const [key, nested] of Object.entries(value)) {
    const childPath = [...path, key];
    const insideRecord = path.some((part) => typeof part === "string" && /^(row|record|item|employee|application|transaction|claim|person|member|user|account|result|entry|dependent)$/i.test(part));
    if (!insideRecord && Array.isArray(nested) && nested.length && nested.every((item) => item && typeof item === "object" && !Array.isArray(item))) {
      const fieldCount = new Set(nested.flatMap((item) => Object.keys(flattenObject(item)))).size;
      const parentKey = String(path.at(-1) ?? "").toLowerCase();
      const childKey = key.toLowerCase();
      const pluralContainer = parentKey === `${childKey}s`
        || parentKey === `${childKey}es`
        || parentKey === `${childKey.slice(0, -1)}ies`;
      const standardRecordNode = /^(row|record|item|employee|application|transaction|claim|leaveperiod)s?$/i.test(key);
      const recordNode = standardRecordNode ? 10_000_000 : pluralContainer ? 1_000_000 : 0;
      candidates.push({ rows: nested, path: childPath, score: fieldCount * 1000 + recordNode + Math.min(nested.length, 999) - childPath.length });
    }
    findBestXmlRecordArray(nested, childPath, candidates);
  }
  return candidates;
}

function collectXmlOutputPaths(records) {
  const paths = new Set();
  function visit(value, prefix = "") {
    if (Array.isArray(value)) {
      value.forEach((item) => visit(item, prefix));
      return;
    }
    if (!value || typeof value !== "object") return;
    for (const [key, nested] of Object.entries(value)) {
      if (!nested || typeof nested !== "object") continue;
      const path = prefix ? `${prefix}.${key}` : key;
      paths.add(path);
      if (Array.isArray(nested)) {
        paths.add(`${path}[*]`);
        nested.forEach((item) => visit(item, `${path}[*]`));
      } else {
        visit(nested, path);
      }
    }
  }
  records.forEach((record) => visit(record));
  return [...paths].sort();
}

export function getXmlRootPathSuggestions(fields, rootPathBase = "", existingPaths = []) {
  const rootElementName = rootPathBase.split(".")[0];
  const paths = new Set(existingPaths.filter((path) => (
    typeof path === "string"
    && (!rootPathBase || !path.startsWith(`${rootPathBase}.${rootElementName}.`))
  )));
  const nestedPaths = new Set();
  for (const field of fields) {
    const name = typeof field === "string" ? field : field?.name;
    if (typeof name !== "string") continue;
    const parts = name.split(".");
    for (let index = 1; index < parts.length; index += 1) {
      nestedPaths.add(parts.slice(0, index).join("."));
    }
  }
  for (const path of nestedPaths) {
    if (!rootPathBase || path === rootPathBase || path.startsWith(`${rootPathBase}.`)
      || path === rootElementName || path.startsWith(`${rootElementName}.`)) {
      paths.add(path);
    } else {
      paths.add(`${rootPathBase}.${path}`);
    }
  }
  return [...paths].sort();
}

function omitXmlPath(value, path, depth = 0) {
  if (depth === path.length) return undefined;
  if (Array.isArray(value)) {
    return value.map((item, index) => index === path[depth] ? omitXmlPath(item, path, depth + 1) : item).filter((item) => item !== undefined);
  }
  if (!value || typeof value !== "object") return value;
  const result = {};
  for (const [key, nested] of Object.entries(value)) {
    const child = key === path[depth] ? omitXmlPath(nested, path, depth + 1) : nested;
    if (child !== undefined) result[key] = child;
  }
  return result;
}

function addFieldAtPath(record, rootPath, fieldName, value) {
  const parts = rootPath.split(".").filter(Boolean).map((part) => part.replace(/\[\*\]$/, ""));
  let parents = [record];
  for (const part of parts) {
    parents = parents.flatMap((parent) => {
      const nested = parent?.[part];
      return (Array.isArray(nested) ? nested.flat(Infinity) : [nested])
        .filter((item) => item && typeof item === "object" && !Array.isArray(item));
    });
    if (!parents.length) throw new Error(`The XML root path "${rootPath}" was not found. Choose a path from the uploaded XML.`);
  }
  if (parents.some((parent) => Object.hasOwn(parent, fieldName))) {
    throw new Error(`The XML path "${rootPath || "(record root)"}" already contains "${fieldName}". Choose another field name or root path.`);
  }
  parents.forEach((parent) => { parent[fieldName] = value; });
  return record;
}

function addFieldsAtPath(value, rootPath, fieldName, values) {
  let parents = [value];
  for (const part of rootPath.split(".").filter(Boolean).map((segment) => segment.replace(/\[\*\]$/, ""))) {
    parents = parents.flatMap((parent) => {
      const nested = parent?.[part];
      return (Array.isArray(nested) ? nested.flat(Infinity) : [nested])
        .filter((item) => item && typeof item === "object" && !Array.isArray(item));
    });
    if (!parents.length) throw new Error(`The XML root path "${rootPath}" was not found. Choose a path from the uploaded XML.`);
  }
  if (parents.length !== values.length) {
    if (parents.length && values.length && values.every((value) => Object.is(value, values[0]))) {
      parents.forEach((parent) => addFieldAtPath(parent, "", fieldName, values[0]));
      return parents;
    }
    throw new Error(`The XML root path "${rootPath}" matches ${parents.length} insertion points for ${values.length} records. Choose a root inside the repeated XML records.`);
  }
  parents.forEach((parent, index) => addFieldAtPath(parent, "", fieldName, values[index]));
  return parents;
}

function normalizeRecords(rows) {
  if (!Array.isArray(rows) || !rows.length) throw new Error("The file contains no data rows.");
  const records = rows.map((row) => flattenObject(row));
  const fields = [...new Set(records.flatMap((record) => Object.keys(record)))];
  if (!fields.length) throw new Error("No fields were found in this file.");
  return {
    fields: collectFieldDescriptors(records),
    records: records.map((record) => Object.fromEntries(fields.map((field) => [field, record[field] ?? null]))),
  };
}

function parseDelimited(text, delimiter) {
  const result = Papa.parse(text, { header: false, delimiter, skipEmptyLines: "greedy" });
  if (result.errors.length) throw new Error(result.errors[0].message);
  const [headerRow, ...rows] = result.data;
  if (!headerRow?.length || !rows.length) throw new Error("The delimited file needs a header row and at least one data row.");
  const columnCount = Math.max(headerRow.length, ...rows.map((row) => row.length));
  const fields = Array.from({ length: columnCount }, (_, index) => {
    const header = String(headerRow[index] ?? "").trim();
    return header || `column_${index + 1}`;
  });
  const uniqueFields = fields.map((field, index) => {
    let unique = field;
    let suffix = 2;
    while (fields.slice(0, index).includes(unique)) unique = `${field}_${suffix++}`;
    return unique;
  });
  return normalizeRecords(rows.map((row) => Object.fromEntries(uniqueFields.map((field, index) => [field, row[index] ?? null]))));
}

function parseXml(text) {
  const parsed = new XMLParser({ ignoreAttributes: false, parseTagValue: false, trimValues: true }).parse(text);
  const bestArray = findBestXmlRecordArray(parsed).sort((left, right) => right.score - left.score)[0];
  if (bestArray) {
    const surroundingFields = flattenObject(omitXmlPath(parsed, bestArray.path));
    const outputRootPathBase = bestArray.path.join(".");
    const normalized = normalizeRecords(bestArray.rows.map((row) => ({ ...surroundingFields, ...flattenObject(row) })));
    const outputRootPaths = collectXmlOutputPaths([parsed]);
    return {
      ...normalized,
      outputRootPaths,
      outputRootPathBase,
    };
  }
  const normalized = normalizeRecords([flattenObject(parsed)]);
  return {
    ...normalized,
    outputRootPaths: collectXmlOutputPaths([parsed]),
  };
}

function looksLikeXml(text) {
  const withoutBom = text.replace(/^\uFEFF/, "").trimStart();
  const afterComments = withoutBom.replace(/^(?:<!--[\s\S]*?-->\s*)+/, "").trimStart();
  return /^(?:<\?xml(?:\s|\?)|<!DOCTYPE\b|<[A-Za-z_:][\w:.-]*(?:\s|>|\/))/i.test(afterComments);
}

function nestDocumentGenerationRecipients(parsed) {
  const document = parsed.DocumentGenerationEngineDataStructure;
  if (!document || !Object.hasOwn(parsed, "Recipients")) return;
  const documentData = document.DocumentGenerationData;
  if (!documentData || typeof documentData !== "object" || Array.isArray(documentData)) {
    throw new Error("Cannot place the top-level Recipients element inside DocumentGenerationData.");
  }
  if (Object.hasOwn(documentData, "Recipients")) {
    throw new Error("The XML contains Recipients both inside and outside DocumentGenerationData.");
  }
  documentData.Recipients = parsed.Recipients;
  delete parsed.Recipients;
}

export async function readInputFile(file, selectedFormat = "") {
  if (file.size > 5_000_000) throw new Error(`${file.name} is larger than the 5 MB upload limit.`);
  const extension = file.name.split(".").pop().toLowerCase();
  let parsed;
  const text = ["xml", "csv", "tsv", "txt"].includes(extension) || ["xml", "delimited"].includes(selectedFormat)
    ? await file.text()
    : "";
  const format = selectedFormat || (extension === "xml" || looksLikeXml(text)
    ? "xml"
    : ["csv", "tsv", "txt"].includes(extension)
      ? "delimited"
      : extension === "json"
        ? "json"
        : ["parquet", "arrow", "feather"].includes(extension)
          ? "columnar"
          : "");

  if (format === "xml") {
    parsed = parseXml(text);
  } else if (format === "delimited") {
    parsed = parseDelimited(text, extension === "tsv" ? "\t" : "");
  } else if (format === "json") {
    const value = JSON.parse(text || await file.text());
    const rows = Array.isArray(value) ? value : findRecordArray(value) ?? (value && typeof value === "object" ? [value] : null);
    parsed = normalizeRecords(rows);
  } else if (format === "columnar") {
    if (!["parquet", "arrow", "feather"].includes(extension)) {
      throw new Error("Columnar input must use a .parquet, .arrow, or .feather file.");
    }
    const buffer = await file.arrayBuffer();
    let rows;
    if (extension === "parquet") {
      const { parquetReadObjects } = await import("hyparquet");
      rows = await parquetReadObjects({ file: buffer });
    } else {
      const { tableFromIPC } = await import("apache-arrow");
      rows = tableFromIPC(buffer).toArray().map((row) => row.toJSON());
    }
    parsed = normalizeRecords(rows);
  } else {
    throw new Error("Unsupported file type. Use XML, CSV, TSV, JSON, Parquet, or Arrow.");
  }

  if (parsed.records.length > 10_000) throw new Error(`${file.name} has more than 10,000 rows.`);
  return { fileName: file.name, format, ...parsed };
}

export function redactXmlTemplate(xmlText) {
  if (typeof xmlText !== "string" || !xmlText.trim()) throw new Error("Choose a non-empty XML sample.");
  if (/<!DOCTYPE|<!ENTITY/i.test(xmlText)) throw new Error("XML document types and entities are not supported for AI scenario generation.");
  const parsed = new XMLParser({ ignoreAttributes: false, parseTagValue: false, trimValues: true }).parse(xmlText);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("The XML sample has no document structure.");

  function structuralKey(value) {
    if (Array.isArray(value)) return `[${value.map(structuralKey).join(",")}]`;
    if (value && typeof value === "object") {
      return `{${Object.entries(value).map(([key, child]) => `${key}:${structuralKey(child)}`).join(",")}}`;
    }
    return "value";
  }

  function redact(value) {
    if (Array.isArray(value)) {
      const variants = new Map();
      for (const item of value) {
        const redactedItem = redact(item);
        variants.set(structuralKey(redactedItem), redactedItem);
      }
      return [...variants.values()];
    }
    if (value && typeof value === "object") {
      return Object.fromEntries(Object.entries(value).filter(([childKey]) => !childKey.startsWith("?")).map(([childKey, childValue]) => {
        if (childKey === "#text") return [childKey, ""];
        if (/^@_xmlns(?::|$)/.test(childKey)) {
          return [childKey, childKey === "@_xmlns:xml" ? "http://www.w3.org/XML/1998/namespace" : "urn:decision-engine-template"];
        }
        if (childKey.startsWith("@_")) return [childKey, ""];
        return [childKey, redact(childValue)];
      }));
    }
    return "";
  }

  const redacted = redact(parsed);
  const documentElements = Object.keys(redacted).filter((key) => !key.startsWith("?") && key !== "#text");
  if (documentElements.length !== 1) {
    throw new Error("The XML sample must contain exactly one root element before it can be used for AI scenario generation.");
  }
  const template = new XMLBuilder({ ignoreAttributes: false }).build(redacted);
  if (template.length > 100_000) throw new Error("The XML structure still exceeds 100,000 characters after removing repeated records. Use a smaller XML sample with fewer distinct element structures.");
  return template;
}

export async function exportRecords(records, format) {
  if (!records.length) throw new Error("Load an input adapter before generating an output file.");
  if (format === "json") return { blob: new Blob([JSON.stringify(records, null, 2)], { type: "application/json" }), extension: "json" };
  if (format === "delimited") return { blob: new Blob([Papa.unparse(records)], { type: "text/csv;charset=utf-8" }), extension: "csv" };
  if (format === "xml") {
    const xml = new XMLBuilder({ format: true }).build({ records });
    return { blob: new Blob([xml], { type: "application/xml" }), extension: "xml" };
  }
  if (format === "columnar") {
    const { tableFromJSON, tableToIPC } = await import("apache-arrow");
    const arrow = tableToIPC(tableFromJSON(records), "file");
    return { blob: new Blob([arrow], { type: "application/vnd.apache.arrow.file" }), extension: "arrow" };
  }
  throw new Error("Choose a supported output format.");
}

export async function exportProcessedXml(file, records, outputField, outputRootPath = "", outputFields = []) {
  if (!records.length) throw new Error("Validate the rule against an XML file before exporting.");
  const parsed = new XMLParser({ ignoreAttributes: false, parseTagValue: false, trimValues: true }).parse(await file.text());
  nestDocumentGenerationRecipients(parsed);
  const bestArray = findBestXmlRecordArray(parsed).sort((left, right) => right.score - left.score)[0];
  let previewRecord;
  let previewElementName;
  const targets = outputFields.length ? outputFields : [{ fieldName: outputField, rootPath: outputRootPath }];
  const previewTarget = targets.find((target) => target.fieldName === outputField) ?? targets[0];
  if (bestArray) {
    let parent = parsed;
    for (const part of bestArray.path.slice(0, -1)) parent = parent[part];
    const key = bestArray.path.at(-1);
    if (!Array.isArray(parent[key]) || parent[key].length !== records.length) {
      throw new Error("The XML record structure changed. Upload the file again before exporting.");
    }
    for (const target of targets) {
      if (target.rootPath) {
        const inserted = addFieldsAtPath(parsed, target.rootPath, target.fieldName, records.map((record) => record[target.fieldName]))[0];
        if (target === previewTarget) {
          previewRecord = inserted;
          previewElementName = target.rootPath.split(".").at(-1).replace(/\[\*\]$/, "");
        }
      } else {
        parent[key] = parent[key].map((record, index) => addFieldAtPath(record, "", target.fieldName, records[index][target.fieldName]));
        if (target === previewTarget) {
          previewRecord = parent[key][0];
          previewElementName = key;
        }
      }
    }
  } else {
    if (records.length !== 1 || !parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("Could not locate XML records to update.");
    }
    for (const target of targets) {
      if (target.rootPath) {
        const inserted = addFieldsAtPath(parsed, target.rootPath, target.fieldName, [records[0][target.fieldName]])[0];
        if (target === previewTarget) {
          previewRecord = inserted;
          previewElementName = target.rootPath.split(".").at(-1).replace(/\[\*\]$/, "");
        }
      } else {
        const inserted = addFieldAtPath(parsed, "", target.fieldName, records[0][target.fieldName]);
        if (target === previewTarget) previewRecord = inserted;
      }
    }
  }

  const builder = new XMLBuilder({ format: true, ignoreAttributes: false });
  const xml = builder.build(parsed);
  const previewXml = builder.build(previewElementName ? { [previewElementName]: previewRecord } : previewRecord);
  return { blob: new Blob([xml], { type: "application/xml" }), extension: "xml", previewRecord, previewXml };
}
