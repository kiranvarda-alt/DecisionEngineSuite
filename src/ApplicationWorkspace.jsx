import { useEffect, useMemo, useState } from "react";
import { exportProcessedXml, exportRecords, getXmlRootPathSuggestions, readInputFile } from "./adapters.js";
import { isValidDateFormat, processRules } from "./ruleEngine.js";
import "./application-navigation.css";

const tabs = [
  { id: "rules", label: "Rules", icon: "rules" },
  { id: "input", label: "Input adapters", icon: "input" },
  { id: "output", label: "Output adapters", icon: "output" },
  { id: "configuration", label: "Configuration", icon: "configuration" },
];

function WorkspaceTabIcon({ name }) {
  const paths = {
    rules: <><path d="M5 6h14M5 12h14M5 18h14" /><circle cx="8" cy="6" r="1.5" fill="currentColor" /><circle cx="15" cy="12" r="1.5" fill="currentColor" /><circle cx="10" cy="18" r="1.5" fill="currentColor" /></>,
    input: <><path d="M12 15V3m0 0L7 8m5-5 5 5" /><path d="M5 13v6a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2v-6" /></>,
    output: <><path d="M12 9v12m0 0 5-5m-5 5-5-5" /><path d="M5 11V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2v6" /></>,
    configuration: <><path d="m10.3 3.6.4-1.1h2.6l.4 1.1a2 2 0 0 0 2.8 1.2l1.1-.5 1.8 1.8-.5 1.1a2 2 0 0 0 1.2 2.8l1.1.4v2.6l-1.1.4a2 2 0 0 0-1.2 2.8l.5 1.1-1.8 1.8-1.1-.5a2 2 0 0 0-2.8 1.2l-.4 1.1h-2.6l-.4-1.1a2 2 0 0 0-2.8-1.2l-1.1.5-1.8-1.8.5-1.1a2 2 0 0 0-1.2-2.8L2.8 13V10.4l1.1-.4a2 2 0 0 0 1.2-2.8l-.5-1.1 1.8-1.8 1.1.5a2 2 0 0 0 2.8-1.2Z" /><circle cx="12" cy="11.7" r="3" /></>,
  };
  return <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">{paths[name]}</svg>;
}

function safeFileName(value) {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/(^-|-$)/g, "") || "application";
}

function needsDateFormat(description, fields) {
  const normalizedDescription = description.replace(/\[\*\]/g, "").toLowerCase();
  const mentionsDateField = fields.some((field) => {
    const normalizedField = field.replace(/\[\*\]/g, "").toLowerCase();
    const leaf = normalizedField.split(".").at(-1);
    return /date|time|timestamp/.test(normalizedField)
      && (normalizedDescription.includes(normalizedField) || normalizedDescription.includes(leaf));
  });
  const mentionsDate = /date|time|timestamp|fecha|datum/i.test(description);
  const compares = /\b(max(?:imum)?|min(?:imum)?|greater|less|after|before|earlier|later|older|newer|compare|equal|equals?)\b|[<>]=?/i.test(description);
  return mentionsDateField || (mentionsDate && compares);
}

function sortRulesByPriority(items) {
  return [...items].sort((left, right) => left.priority - right.priority || left.id - right.id);
}

function nextRulePriority(items) {
  if (!items.length) return "1";
  return String(Math.min(1000, Math.max(...items.map((rule) => Number(rule.priority))) + 1));
}

function normalizeXmlRootPath(value) {
  return value.replaceAll("\\", ".").split(".").map((part) => {
    const tag = part.match(/^<([^<>]+)>(\[\*\])?$/);
    return tag ? `${tag[1]}${tag[2] ?? ""}` : part;
  }).join(".");
}

function AdapterFormat({ format }) {
  return format === "columnar" ? "Columnar (Parquet / Arrow)" : format[0].toUpperCase() + format.slice(1);
}

function AdapterField({ field }) {
  const name = typeof field === "string" ? field : field.name;
  const isArray = typeof field === "object" && field.isArray;
  return <span className="field-chip" title={isArray ? `${name} (array)` : name}>{name}{isArray && <span className="array-field-indicator">Array</span>}</span>;
}

function ApplicationWorkspace({ applicationId }) {
  const [application, setApplication] = useState(null);
  const [activeTab, setActiveTab] = useState(tabs[0].id);
  const [rules, setRules] = useState([]);
  const [letters, setLetters] = useState([]);
  const [ruleVersions, setRuleVersions] = useState([]);
  const [adapters, setAdapters] = useState([]);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [converting, setConverting] = useState(false);
  const [testing, setTesting] = useState(false);
  const [message, setMessage] = useState("");
  const [mode, setMode] = useState("new");
  const [selectedRule, setSelectedRule] = useState("");
  const [variableName, setVariableName] = useState("");
  const [letterCode, setLetterCode] = useState("");
  const [letterName, setLetterName] = useState("");
  const [newLetterCode, setNewLetterCode] = useState("");
  const [priority, setPriority] = useState("1");
  const [outputRootPath, setOutputRootPath] = useState("");
  const [ruleName, setRuleName] = useState("");
  const [description, setDescription] = useState("");
  const [dateFormat, setDateFormat] = useState("");
  const [jsonRule, setJsonRule] = useState("");
  const [showJson, setShowJson] = useState(false);
  const [testFile, setTestFile] = useState(null);
  const [outputFormat, setOutputFormat] = useState("json");
  const [parseError, setParseError] = useState("");
  const [inputFormat, setInputFormat] = useState("");
  const [validation, setValidation] = useState(null);
  const [processedRecords, setProcessedRecords] = useState(null);
  const [processedPreview, setProcessedPreview] = useState(null);
  const records = useMemo(() => adapters.flatMap((adapter) => adapter.records), [adapters]);
  const outputRecords = processedRecords ?? records;
  const inputFields = useMemo(() => [...new Set(adapters.flatMap((adapter) => adapter.fields.map((field) => typeof field === "string" ? field : field.name)))].sort(), [adapters]);
  const descriptionFields = testFile?.fields ?? inputFields;
  const dateFormatRequired = needsDateFormat(description, descriptionFields);
  const selectedSavedRule = rules.find((rule) => String(rule.id) === selectedRule);
  const xmlPathSource = testFile ?? adapters.find((adapter) => adapter.format === "xml");
  const outputRootPathSuggestions = xmlPathSource
    ? getXmlRootPathSuggestions(xmlPathSource.fields, xmlPathSource.outputRootPathBase ?? "", xmlPathSource.outputRootPaths ?? [])
    : [];
  const [rootPathSuggestionsOpen, setRootPathSuggestionsOpen] = useState(false);
  const [activeRootPathSuggestion, setActiveRootPathSuggestion] = useState(-1);
  const normalizedRootPathInput = normalizeXmlRootPath(outputRootPath.trim());
  const outputRootPathBase = xmlPathSource?.outputRootPathBase ?? "";
  const xmlPathSourceFields = xmlPathSource?.fields.map((field) => typeof field === "string" ? field : field.name) ?? [];
  const rootPathHelp = outputRootPathSuggestions.length
    ? "(optional; blank adds at the record root; suggestions come from the loaded XML)"
    : adapters.some((adapter) => adapter.format === "xml")
      ? "(optional; re-upload the saved XML input adapter once to populate path suggestions)"
      : "(optional; blank adds at the record root; upload an XML sample through Input adapters to see suggestions)";
  const matchingRootPathSuggestions = outputRootPathSuggestions.filter((path) => path.toLowerCase().includes(normalizedRootPathInput.toLowerCase()));
  const exactRootPathMatches = outputRootPathSuggestions.filter((path) => path.toLowerCase() === normalizedRootPathInput.toLowerCase());
  const leafRootPathMatches = outputRootPathSuggestions.filter((path) => path.split(".").at(-1).toLowerCase() === normalizedRootPathInput.toLowerCase());
  const matchedRootPath = exactRootPathMatches.length === 1
    ? exactRootPathMatches[0]
    : exactRootPathMatches.length === 0 && leafRootPathMatches.length === 1
      ? leafRootPathMatches[0]
      : "";
  const selectedRootPath = matchedRootPath;
  const selectedRootPathRelative = outputRootPathBase && selectedRootPath
    ? selectedRootPath === outputRootPathBase
      ? ""
      : selectedRootPath.startsWith(`${outputRootPathBase}.`)
        ? selectedRootPath.slice(outputRootPathBase.length + 1)
        : selectedRootPath
    : normalizedRootPathInput;
  const resolvedOutputRootPath = selectedRootPath || normalizedRootPathInput;
  const rootPathInsertionNote = selectedRootPath && !selectedRootPathRelative && selectedRootPath !== outputRootPathBase
    ? ` (field is added to each ${outputRootPathBase.split(".").at(-1)} record)`
    : "";
  const visibleRootPathSuggestions = matchingRootPathSuggestions.slice(0, 12);
  const descriptionToken = description.match(/[\w.-]+$/)?.[0] ?? "";
  const descriptionFieldSuggestions = useMemo(() => {
    if (!descriptionToken) return [];
    const fields = [...new Set([...inputFields, ...(testFile?.fields ?? [])])];
    return fields.filter((field) => {
      const leaf = field.split(".").at(-1);
      return field.toLowerCase().startsWith(descriptionToken.toLowerCase())
        || leaf.toLowerCase().startsWith(descriptionToken.toLowerCase());
    }).slice(0, 12);
  }, [descriptionToken, inputFields, testFile]);

  useEffect(() => {
    let active = true;
    Promise.all([
      fetch("/api/applications").then((response) => {
        if (!response.ok) throw new Error("Could not load the application.");
        return response.json();
      }),
      fetch(`/api/applications/${applicationId}/rules`).then((response) => {
        if (!response.ok) throw new Error("Could not load decision rules.");
        return response.json();
      }),
      fetch(`/api/applications/${applicationId}/letters`).then((response) => {
        if (!response.ok) throw new Error("Could not load application letter codes.");
        return response.json();
      }),
      fetch(`/api/applications/${applicationId}/input-adapters`).then((response) => {
        if (!response.ok) throw new Error("Could not load input adapters.");
        return response.json();
      }),
    ]).then(([applications, savedRules, savedLetters, savedAdapters]) => {
      if (!active) return;
      const current = applications.find((item) => item.id === Number(applicationId));
      if (!current) throw new Error("This application could not be found.");
      setApplication(current);
      setRules(sortRulesByPriority(savedRules));
      setLetters(savedLetters);
      setPriority(nextRulePriority(savedRules));
      setAdapters(savedAdapters);
      document.title = `${current.name} | Decision Engine Suite`;
    }).catch((error) => {
      if (active) setMessage(error.message);
    }).finally(() => {
      if (active) setLoading(false);
    });
    return () => { active = false; };
  }, [applicationId]);

  useEffect(() => {
    if (!message) return undefined;
    const timer = window.setTimeout(() => setMessage(""), 5000);
    return () => window.clearTimeout(timer);
  }, [message]);

  function chooseMode(nextMode) {
    setMode(nextMode);
    setProcessedRecords(null);
    if (nextMode === "new") {
      setSelectedRule("");
      setVariableName("");
      setLetterCode("");
      setPriority(nextRulePriority(rules));
      setRuleVersions([]);
      setOutputRootPath("");
      setRuleName("");
      setDescription("");
      setDateFormat("");
      setJsonRule("");
      setShowJson(false);
      setTestFile(null);
      setValidation(null);
    } else if (rules.length) {
      selectRule(String(rules[0].id));
    }
  }

  function selectRule(id) {
    setSelectedRule(id);
    setProcessedRecords(null);
    const rule = rules.find((item) => String(item.id) === id);
    if (!rule) return;
    setVariableName(rule.variableName);
    setLetterCode(rule.letterCode ?? "");
    setPriority(String(rule.priority));
    setOutputRootPath(rule.outputRootPath ?? "");
    setRuleName(rule.ruleName);
    setDescription(rule.description);
    setDateFormat(typeof rule.ruleJson?.dateFormat === "string" ? rule.ruleJson.dateFormat : "");
    setJsonRule(JSON.stringify(rule.ruleJson, null, 2));
    setShowJson(false);
    setValidation(null);
    setRuleVersions([]);
    fetch(`/api/rules/${id}/versions`).then(async (response) => {
      const result = await response.json();
      if (!response.ok) throw new Error(result.error || "Could not load rule history.");
      setRuleVersions(result);
    }).catch((error) => setMessage(error.message));
  }

  async function addLetter(event) {
    event.preventDefault();
    const name = letterName.trim();
    const code = newLetterCode.trim().toUpperCase();
    if (!name || !code) {
      setMessage("Enter both a letter name and code.");
      return;
    }
    setBusy(true);
    try {
      const response = await fetch(`/api/applications/${applicationId}/letters`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name, code }),
      });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error || "Letter code could not be saved.");
      setLetters((items) => [...items, result].sort((left, right) => left.code.localeCompare(right.code)));
      setLetterName("");
      setNewLetterCode("");
      setMessage(`Added ${result.name} (${result.code}).`);
    } catch (error) {
      setMessage(error.message);
    } finally {
      setBusy(false);
    }
  }

  async function removeLetter(letter) {
    if (rules.some((rule) => rule.letterCode === letter.code)) {
      setMessage("Remove this letter tag from its rules before deleting the code.");
      return;
    }
    if (!window.confirm(`Delete ${letter.name} (${letter.code})?`)) return;
    setBusy(true);
    try {
      const response = await fetch(`/api/applications/${applicationId}/letters/${letter.id}`, { method: "DELETE" });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error || "Letter code could not be deleted.");
      setLetters((items) => items.filter((item) => item.id !== letter.id));
      setMessage(`Deleted ${letter.name} (${letter.code}).`);
    } catch (error) {
      setMessage(error.message);
    } finally {
      setBusy(false);
    }
  }

  function getDateFormatForRule() {
    if (!dateFormatRequired) return "";
    const format = dateFormat.trim();
    if (!format) throw new Error("Enter the input date format before converting this date rule.");
    if (!isValidDateFormat(format)) {
      throw new Error("Use a supported date format with year, month, and day tokens, such as yyyy-MM-dd, yyyy-mm-dd, or dd/MM/yyyy.");
    }
    return format;
  }

  async function convertDescription() {
    const outputField = variableName.trim();
    if (!outputField || !ruleName.trim() || !description.trim()) {
      throw new Error("New field name, rule name, and rule description are required.");
    }
    const requestedDateFormat = getDateFormatForRule();
    const response = await fetch(`/api/applications/${applicationId}/convert-rule`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        variableName: outputField,
        ruleName: ruleName.trim(),
        description: description.trim(),
        dateFormat: requestedDateFormat,
        inputFields: testFile ? testFile.fields : inputFields,
      }),
    });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || "Copilot could not convert this rule.");
    return result.ruleJson;
  }

  async function toggleJsonView() {
    if (showJson) {
      setShowJson(false);
      return;
    }
    setConverting(true);
    try {
      if (!jsonRule.trim()) setJsonRule(JSON.stringify(await convertDescription(), null, 2));
      setShowJson(true);
    } catch (error) {
      setMessage(error.message);
    } finally {
      setConverting(false);
    }
  }

  function changeDescription(value) {
    setDescription(value);
    setDateFormat("");
    setJsonRule("");
    setValidation(null);
    setProcessedRecords(null);
  }

  function insertDescriptionField(field) {
    const typedToken = description.match(/[\w.-]+$/)?.[0] ?? "";
    changeDescription(`${description.slice(0, description.length - typedToken.length)}${field} `);
  }

  function parseRule(source = jsonRule) {
    let parsed;
    try {
      parsed = JSON.parse(source);
    } catch {
      throw new Error("The rule JSON has a formatting error. Check that the braces, commas, and quotation marks are complete.");
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("The rule must be a JSON object.");
    if (!parsed.condition || typeof parsed.condition !== "object" || Array.isArray(parsed.condition)
      || !parsed.action || typeof parsed.action !== "object" || Array.isArray(parsed.action)) {
      throw new Error("The rule needs both a condition and an action.");
    }
    return parsed;
  }

  async function explainValidationError(error, ruleJson) {
    try {
      const response = await fetch(`/api/applications/${applicationId}/explain-rule-error`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          ruleName: ruleName.trim(),
          description: description.trim(),
          ruleJson,
          inputFields: testFile?.fields ?? inputFields,
          error: error.message,
        }),
      });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error || "Copilot could not explain the error.");
      return result.explanation;
    } catch (explanationError) {
      return `Copilot could not explain this error: ${explanationError.message}`;
    }
  }

  function validateOutputField() {
    const name = variableName.trim();
    if (!/^[A-Za-z_][A-Za-z0-9_.-]*$/.test(name)) {
      throw new Error("New field name must start with a letter or underscore and contain only letters, numbers, underscores, dots, or hyphens.");
    }
    const path = selectedRootPathRelative;
    const fullPath = selectedRootPath || normalizedRootPathInput;
    if (normalizedRootPathInput.length > 500 || (fullPath && !/^[A-Za-z_][A-Za-z0-9_:-]*(?:\[\*\])?(?:\.[A-Za-z_][A-Za-z0-9_:-]*(?:\[\*\])?)*$/.test(fullPath))) {
      throw new Error("XML root path must contain dot-separated element names from the uploaded XML.");
    }
    if (normalizedRootPathInput.split(".").some((part) => ["__proto__", "prototype", "constructor"].includes(part.replace(/\[\*\]$/, ""))) || ["__proto__", "prototype", "constructor"].includes(name)) {
      throw new Error("XML root path and new field name cannot use reserved property names.");
    }
    if (fullPath && !outputRootPathSuggestions.includes(fullPath) && !outputRootPathSuggestions.includes(normalizedRootPathInput)) {
      throw new Error("Choose an XML root path from the uploaded file's suggestions.");
    }
    const targetPath = `${path ? `${path}.` : ""}${name}`.replace(/\[\*\]/g, "");
    if (xmlPathSourceFields.some((field) => field.replace(/\[\*\]/g, "") === targetPath)) {
      throw new Error(`The input XML already contains "${name}" at "${path || "record root"}". Choose another field name or root path.`);
    }
    return name;
  }

  function chooseRootPathSuggestion(path) {
    setOutputRootPath(path);
    setRootPathSuggestionsOpen(false);
    setActiveRootPathSuggestion(-1);
    setValidation(null);
    setProcessedRecords(null);
  }

  function handleRootPathKeyDown(event) {
    if (event.key === "Escape") {
      setRootPathSuggestionsOpen(false);
      setActiveRootPathSuggestion(-1);
    } else if (event.key === "ArrowDown" && visibleRootPathSuggestions.length) {
      event.preventDefault();
      setRootPathSuggestionsOpen(true);
      setActiveRootPathSuggestion((index) => (index + 1) % visibleRootPathSuggestions.length);
    } else if (event.key === "ArrowUp" && visibleRootPathSuggestions.length) {
      event.preventDefault();
      setRootPathSuggestionsOpen(true);
      setActiveRootPathSuggestion((index) => index <= 0 ? visibleRootPathSuggestions.length - 1 : index - 1);
    } else if (event.key === "Enter" && rootPathSuggestionsOpen && activeRootPathSuggestion >= 0) {
      event.preventDefault();
      chooseRootPathSuggestion(visibleRootPathSuggestions[activeRootPathSuggestion]);
    }
  }

  async function selectTestFile(event) {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file) return;
    try {
      if (!file.name.toLowerCase().endsWith(".xml")) throw new Error("Choose an XML file to test the rule.");
      const parsed = await readInputFile(file, "xml");
      const fields = parsed.fields.map((field) => typeof field === "string" ? field : field.name);
      if (fields.length > 500) throw new Error("The XML file contains more than 500 fields; simplify the file and upload it again.");
      if (fields.some((field) => field.length > 500)) throw new Error("An XML field name is longer than 500 characters and cannot be sent to Copilot.");
      setTestFile({ file, fileName: file.name, records: parsed.records, fields, outputRootPaths: parsed.outputRootPaths ?? [], outputRootPathBase: parsed.outputRootPathBase ?? "" });
      setProcessedRecords(null);
      setValidation(null);
      setJsonRule("");
      setMessage(`${file.name} loaded with ${parsed.records.length} record${parsed.records.length === 1 ? "" : "s"}.`);
    } catch (error) {
      setTestFile(null);
      setProcessedRecords(null);
      setValidation({ valid: false, error: error.message });
      setMessage(error.message);
    }
  }

  async function validateRule() {
    setTesting(true);
    setProcessedPreview(null);
    let ruleJsonForExplanation = jsonRule.trim();
    try {
      if (!testFile) throw new Error("Upload an XML file before validating the rule.");
      if (!variableName.trim() || !ruleName.trim() || !description.trim()) {
        throw new Error("New field name, rule name, and rule description are required.");
      }
      const requestedDateFormat = getDateFormatForRule();
      const outputField = validateOutputField();
      const source = ruleJsonForExplanation || JSON.stringify(await convertDescription());
      ruleJsonForExplanation = source;
      const parsed = parseRule(source);
      if (requestedDateFormat) parsed.dateFormat = requestedDateFormat;
      if (!jsonRule.trim() || requestedDateFormat) setJsonRule(JSON.stringify(parsed, null, 2));
      const activeRule = {
        id: selectedRule ? Number(selectedRule) : Number.MAX_SAFE_INTEGER,
        priority: Number(priority),
        variableName: outputField,
        letterCode,
        outputRootPath: selectedRootPath || normalizedRootPathInput,
        ruleName: ruleName.trim(),
        ruleJson: parsed,
      };
      const rulesToRun = sortRulesByPriority([
        ...rules.filter((rule) => String(rule.id) !== selectedRule),
        activeRule,
      ]);
      const outputTargets = [];
      const targetNames = new Set();
      for (const rule of rulesToRun) {
        if (targetNames.has(rule.variableName)) continue;
        targetNames.add(rule.variableName);
        outputTargets.push({ fieldName: rule.variableName, rootPath: rule.outputRootPath ?? "" });
      }
      const result = processRules(testFile.records, rulesToRun);
      const xmlPreview = await exportProcessedXml(testFile.file, result.records, outputField, resolvedOutputRootPath, outputTargets);
      setProcessedPreview(xmlPreview.previewRecord);
      setProcessedRecords(result.records);
      let explanation;
      if (result.matched === 0) {
        explanation = await explainValidationError(
          new Error(`The rule completed successfully but did not match any of the ${result.total} input records. Check whether the condition field, comparison, and expected value match the uploaded XML.`),
          parsed,
        );
      }
      setValidation({ valid: true, ...result, explanation, outputTargets });
      setMessage(result.matched === 0
        ? "No rules matched any records. Copilot provided an explanation."
        : `Applied ${result.rulesExecuted} rules; ${result.matched} of ${result.total} records matched.`);
    } catch (error) {
      setProcessedPreview(null);
      setProcessedRecords(null);
      const explainable = Boolean(testFile && description.trim() && ruleJsonForExplanation);
      const explanation = explainable ? await explainValidationError(error, ruleJsonForExplanation) : undefined;
      setValidation({ valid: false, error: error.message, explanation });
      setMessage(explainable ? "Copilot explained why the rule could not be validated." : error.message);
    } finally {
      setTesting(false);
    }
  }

  async function saveRule(event) {
    event.preventDefault();
    let parsed;
    try {
      const requestedDateFormat = getDateFormatForRule();
      parsed = parseRule();
      if (requestedDateFormat) parsed.dateFormat = requestedDateFormat;
    } catch (error) {
      setValidation({ valid: false, error: error.message });
      setMessage(error.message);
      return;
    }
    if (!variableName.trim() || !ruleName.trim() || !description.trim()) {
      setMessage("Variable name, rule name, and description are required.");
      return;
    }
    const editing = mode === "existing" && selectedRule;
    const currentRule = rules.find((rule) => String(rule.id) === selectedRule);
    const duplicateVariableRules = rules.filter((rule) => rule.variableName === variableName.trim() && String(rule.id) !== selectedRule);
    const numericPriority = Number(priority);
    if (!Number.isFinite(numericPriority) || numericPriority < 1 || numericPriority > 1000) {
      setMessage("Rule priority must be a number from 1 (highest) to 1000 (lowest).");
      return;
    }
    const addingDuplicateWriter = !currentRule || currentRule.variableName !== variableName.trim();
    if (duplicateVariableRules.length && addingDuplicateWriter) {
      const names = duplicateVariableRules.map((rule) => `${rule.ruleName} (priority ${rule.priority})`).join(", ");
      if (!window.confirm(`"${variableName.trim()}" is already created by ${names}. If multiple matching rules write this variable, the highest-priority matching rule wins. Save another rule for it?`)) return;
    }
    setBusy(true);
    try {
      const response = await fetch(editing ? `/api/rules/${selectedRule}` : `/api/applications/${applicationId}/rules`, {
        method: editing ? "PUT" : "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ variableName, letterCode, outputRootPath: selectedRootPath || normalizedRootPathInput, priority: numericPriority, ruleName, description, ruleJson: parsed }),
      });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error || "Rule could not be saved.");
      setRules((items) => sortRulesByPriority(editing ? items.map((item) => item.id === result.id ? result : item) : [result, ...items]));
      setMode("existing");
      setSelectedRule(String(result.id));
      setLetterCode(result.letterCode ?? "");
      setPriority(String(result.priority));
      const versionsResponse = await fetch(`/api/rules/${result.id}/versions`);
      const versions = await versionsResponse.json();
      if (!versionsResponse.ok) throw new Error(versions.error || "Rule was saved but its history could not be loaded.");
      setRuleVersions(versions);
      setValidation(null);
      setMessage(`Rule saved as version ${result.version} at priority ${result.priority}.`);
    } catch (error) {
      setMessage(error.message);
    } finally {
      setBusy(false);
    }
  }

  async function restoreRuleVersion(version) {
    if (!selectedRule || !window.confirm(`Restore version ${version}? This will create a new rule version.`)) return;
    setBusy(true);
    try {
      const response = await fetch(`/api/rules/${selectedRule}/versions/${version}/restore`, { method: "POST" });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error || "Rule version could not be restored.");
      setRules((items) => sortRulesByPriority(items.map((item) => item.id === result.id ? result : item)));
      setVariableName(result.variableName);
      setLetterCode(result.letterCode ?? "");
      setPriority(String(result.priority));
      setOutputRootPath(result.outputRootPath ?? "");
      setRuleName(result.ruleName);
      setDescription(result.description);
      setDateFormat(typeof result.ruleJson?.dateFormat === "string" ? result.ruleJson.dateFormat : "");
      setJsonRule(JSON.stringify(result.ruleJson, null, 2));
      setProcessedRecords(null);
      setValidation(null);
      const versionsResponse = await fetch(`/api/rules/${result.id}/versions`);
      const versions = await versionsResponse.json();
      if (!versionsResponse.ok) throw new Error(versions.error || "Rule restored but history could not be loaded.");
      setRuleVersions(versions);
      setMessage(`Restored as version ${result.version}.`);
    } catch (error) {
      setMessage(error.message);
    } finally {
      setBusy(false);
    }
  }

  async function uploadFiles(event) {
    const files = Array.from(event.target.files ?? []);
    event.target.value = "";
    if (!files.length) return;
    if (!inputFormat) {
      setParseError("Choose a file type before uploading.");
      return;
    }
    const selectedFormat = inputFormat;
    setBusy(true);
    setParseError("");
    const added = [];
    const xmlTestFiles = [];
    try {
      for (const file of files) {
        const parsed = await readInputFile(file, selectedFormat);
        const response = await fetch(`/api/applications/${applicationId}/input-adapters`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(parsed),
        });
        const result = await response.json();
        if (!response.ok) throw new Error(result.error || `Could not save ${file.name}.`);
        added.push(result);
        if (selectedFormat === "xml") {
          xmlTestFiles.push({
            file,
            fileName: file.name,
            records: parsed.records,
            fields: parsed.fields.map((field) => typeof field === "string" ? field : field.name),
            outputRootPaths: parsed.outputRootPaths ?? [],
            outputRootPathBase: parsed.outputRootPathBase ?? "",
          });
        }
      }
      setAdapters((items) => [...added.reverse(), ...items]);
      setProcessedRecords(null);
      if (xmlTestFiles.length) {
        const testFileToUse = xmlTestFiles.at(-1);
        setTestFile(testFileToUse);
        setValidation(null);
        setMessage(`${added.length} input ${added.length === 1 ? "adapter" : "adapters"} saved. ${testFileToUse.fileName} is also ready to test the rule.`);
      } else {
        setMessage(`${added.length} input ${added.length === 1 ? "adapter" : "adapters"} saved with their fields and rows.`);
      }
    } catch (error) {
      setParseError(error.message);
      if (added.length) setAdapters((items) => [...added.reverse(), ...items]);
    } finally {
      setBusy(false);
    }
  }

  async function removeAdapter(adapter) {
    if (!window.confirm(`Remove ${adapter.fileName} and its imported fields and rows?`)) return;
    setBusy(true);
    try {
      const response = await fetch(`/api/applications/${applicationId}/input-adapters/${adapter.id}`, { method: "DELETE" });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error || "Input adapter could not be removed.");
      setAdapters((items) => items.filter((item) => item.id !== adapter.id));
      setProcessedRecords(null);
      setMessage(`${adapter.fileName} and its imported fields were removed.`);
    } catch (error) {
      setMessage(error.message);
    } finally {
      setBusy(false);
    }
  }

  async function removeAllAdapters() {
    if (!window.confirm(`Remove all ${adapters.length} input adapters and their imported fields and rows?`)) return;
    setBusy(true);
    try {
      const response = await fetch(`/api/applications/${applicationId}/input-adapters`, { method: "DELETE" });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error || "Input adapters could not be removed.");
      setAdapters([]);
      setProcessedRecords(null);
      setMessage(`${result.deleted} input adapters and their imported fields were removed.`);
    } catch (error) {
      setMessage(error.message);
    } finally {
      setBusy(false);
    }
  }

  async function generateOutput() {
    try {
      if (!processedRecords) throw new Error("Upload an XML test file and validate a rule before generating output.");
      const output = await exportRecords(outputRecords, outputFormat);
      const url = URL.createObjectURL(output.blob);
      const anchor = document.createElement("a");
      anchor.href = url;
      anchor.download = `${safeFileName(application?.name ?? "application")}-output.${output.extension}`;
      anchor.click();
      URL.revokeObjectURL(url);
      setMessage(`${outputRecords.length} processed records exported.`);
    } catch (error) {
      setMessage(error.message);
    }
  }

  async function downloadProcessedXml() {
    try {
      if (!processedRecords || !testFile) throw new Error("Validate a rule against an uploaded XML file first.");
      const output = await exportProcessedXml(testFile.file, processedRecords, variableName.trim(), resolvedOutputRootPath, validation?.outputTargets ?? []);
      const url = URL.createObjectURL(output.blob);
      const anchor = document.createElement("a");
      anchor.href = url;
      anchor.download = `${safeFileName(testFile.fileName.replace(/\.xml$/i, ""))}-updated.xml`;
      anchor.click();
      window.setTimeout(() => URL.revokeObjectURL(url), 0);
      setMessage(`Downloaded XML with the "${variableName.trim()}" field added at "${selectedRootPath || "record root"}".`);
    } catch (error) {
      setMessage(error.message);
    }
  }

  if (loading) return <main className="workspace-state">Loading application workspace...</main>;
  if (!application) return <main className="workspace-state"><p>{message || "Application unavailable."}</p><button className="button-secondary" type="button" onClick={() => window.close()}>Close window</button></main>;

  return <main className="application-workspace">
    <header className="detail-topbar"><a className="detail-brand" href="/" target="_self"><span className="brand-mark">DE</span><span>Decision Engine Suite</span></a><div className="detail-breadcrumb"><a href="/">Applications</a><span>/</span><strong>{application.name}</strong></div><span className={`status ${application.status.toLowerCase()}`}>{application.status}</span></header>
    <section className="detail-content">
      <div className="workspace-layout">
        <nav className="workspace-tabs" role="tablist" aria-label={`${application.name} settings`}>
          {tabs.map((tab) => <button key={tab.id} type="button" role="tab" aria-selected={activeTab === tab.id} className={`workspace-tab${activeTab === tab.id ? " active" : ""}`} onClick={() => setActiveTab(tab.id)}><span className="workspace-tab-icon"><WorkspaceTabIcon name={tab.icon} /></span><span>{tab.label}</span></button>)}
        </nav>
        <div className="workspace-tab-content">
      {activeTab === "rules" && <section className="workspace-panel" role="tabpanel">
        <div className="panel-heading"><div><h2>Decision engine rules</h2><p>Define business rules and validate their JSON before saving.</p></div><span className="saved-count">{rules.length} saved</span></div>
        <form className="rule-layout" onSubmit={saveRule}>
          <div className="rule-editor">
            <div className="field-row">
              <label className="field">Rule mode<select value={mode} onChange={(event) => chooseMode(event.target.value)}><option value="new">New rule</option><option value="existing" disabled={!rules.length}>Existing rule</option></select></label>
              <label className="field"><span>Priority <span className="muted-copy">(1 is highest, 1000 is lowest; decimals are allowed)</span></span><input type="number" min="1" max="1000" step="any" value={priority} onChange={(event) => { setPriority(event.target.value); setJsonRule(""); setValidation(null); setProcessedRecords(null); }} required disabled={converting || testing} /></label>
            </div>
            {mode === "existing" && <label className="field">Select rule<select value={selectedRule} onChange={(event) => selectRule(event.target.value)}>{rules.map((rule) => <option key={rule.id} value={rule.id}>Priority {rule.priority} · v{rule.version} · {rule.ruleName}</option>)}</select></label>}
            {mode === "existing" && ruleVersions.length > 0 && <section className="rule-version-history" aria-label="Rule version history"><strong>Version history for {variableName}</strong>{ruleVersions.map((version) => <div className="rule-version-item" key={version.version}><span>v{version.version} · priority {version.priority}{version.letterCode ? ` · ${version.letterCode}` : ""} · {new Date(version.createdAt).toLocaleString()}</span>{version.version < (selectedSavedRule?.version ?? 1) && <button className="button-secondary" type="button" onClick={() => restoreRuleVersion(version.version)} disabled={busy}>Restore</button>}</div>)}</section>}
            <div className="field-row"><div className="field-stack"><label className="field">New field name<input value={variableName} onChange={(event) => { setVariableName(event.target.value); setJsonRule(""); setValidation(null); setProcessedRecords(null); }} placeholder="e.g. decision_result" required disabled={converting || testing} /></label><label className="field">XML root path <span className="muted-copy">{rootPathHelp}</span><div className="root-path-combobox"><input role="combobox" aria-autocomplete="list" aria-expanded={rootPathSuggestionsOpen && outputRootPath.length > 0} aria-controls={`output-paths-${applicationId}`} aria-activedescendant={activeRootPathSuggestion >= 0 ? `output-path-option-${applicationId}-${activeRootPathSuggestion}` : undefined} value={outputRootPath} onFocus={() => setRootPathSuggestionsOpen(true)} onBlur={() => { setRootPathSuggestionsOpen(false); setActiveRootPathSuggestion(-1); }} onKeyDown={handleRootPathKeyDown} onChange={(event) => { setOutputRootPath(event.target.value); setRootPathSuggestionsOpen(true); setActiveRootPathSuggestion(-1); setValidation(null); setProcessedRecords(null); }} placeholder="Type to find an XML element" disabled={converting || testing} />{rootPathSuggestionsOpen && outputRootPath.length > 0 && <div id={`output-paths-${applicationId}`} className="field-match-list root-path-suggestions" role="listbox" aria-label="Matching XML paths">{visibleRootPathSuggestions.length ? visibleRootPathSuggestions.map((path, index) => <button className="field-chip root-path-option" key={path} id={`output-path-option-${applicationId}-${index}`} type="button" role="option" aria-selected={activeRootPathSuggestion === index} title={path} onMouseDown={(event) => event.preventDefault()} onClick={() => chooseRootPathSuggestion(path)}><strong>{path.split(".").at(-1).replace(/\[\*\]$/, "")}</strong><span>Full path: {path}</span></button>) : <span role="status">No matching XML paths.</span>}</div>}</div>{selectedRootPath && <span className="root-path-match" role="status"><strong>Selected element: {selectedRootPath.split(".").at(-1).replace(/\[\*\]$/, "")}</strong><span> · {selectedRootPath}</span>{rootPathInsertionNote}</span>}</label></div><label className="field">Rule name<input value={ruleName} onChange={(event) => { setRuleName(event.target.value); setJsonRule(""); setValidation(null); setProcessedRecords(null); }} placeholder="e.g. Approve qualified applicants" required disabled={converting || testing} /></label></div>
            <label className="field">Letter tag<select value={letterCode} onChange={(event) => { setLetterCode(event.target.value); setValidation(null); setProcessedRecords(null); }} disabled={busy || converting || testing}><option value="">No letter</option>{letters.map((letter) => <option key={letter.id} value={letter.code}>{letter.name} ({letter.code})</option>)}</select><span className="muted-copy">Manage letter names and codes under Configuration.</span></label>
            <label className="field">Rule description<textarea value={description} onChange={(event) => changeDescription(event.target.value)} placeholder="Describe the rule in plain language, e.g. If credit_score is greater than 700 then approve." rows="3" required disabled={converting || testing} /></label>
            {dateFormatRequired && <label className="field date-format-field">Input date format <span className="muted-copy">(required before conversion)</span><input list="date-format-suggestions" value={dateFormat} onChange={(event) => { setDateFormat(event.target.value); setJsonRule(""); setValidation(null); setProcessedRecords(null); }} placeholder="yyyy-MM-dd" required disabled={converting || testing} /><datalist id="date-format-suggestions"><option value="yyyy-MM-dd" /><option value="yyyy-mm-dd" /><option value="dd/MM/yyyy" /><option value="MM/dd/yyyy" /><option value="yyyy-MM-dd'T'HH:mm:ss" /></datalist><span className="muted-copy">Choose or enter a format using yyyy, MM, and dd. Date-only formats compare the date portion and ignore a time suffix, such as 2026-11-08T00:00:00. Include time tokens only when the time should affect comparison.</span></label>}
            {descriptionFieldSuggestions.length > 0 && <div className="field-match-list" aria-label="Input field suggestions"><span>Input fields:</span>{descriptionFieldSuggestions.map((field) => <button className="field-chip" key={field} type="button" onClick={() => insertDescriptionField(field)} disabled={converting || testing}>{field}</button>)}</div>}
            <div className="rule-actions">
              <label className={`upload-button button-secondary${busy || converting || testing ? " upload-disabled" : ""}`}>{testFile ? "Replace XML file" : "Upload XML to test rule"}<input type="file" accept=".xml,application/xml,text/xml" onChange={selectTestFile} disabled={busy || converting || testing} /></label>
              <button className="button-primary" type="button" onClick={validateRule} disabled={busy || converting || testing}>{testing ? "Validating..." : "Validate"}</button>
              <button className="button-secondary" type="button" onClick={toggleJsonView} disabled={busy || converting || testing}>{converting ? "Preparing JSON..." : showJson ? "Hide JSON" : "View JSON"}</button>
            </div>
            {testFile && <p className="muted-copy" role="status">Test file: <strong>{testFile.fileName}</strong> · {testFile.records.length.toLocaleString()} records</p>}
            {showJson && <label className="field json-field">JSON rule<textarea value={jsonRule} onChange={(event) => { setJsonRule(event.target.value); setValidation(null); setProcessedRecords(null); }} placeholder={'{\n  "condition": {},\n  "action": {}\n}'} rows="10" spellCheck="false" disabled={converting || testing} /></label>}
            {validation && <div className={`validation-message ${validation.valid ? "valid" : "invalid"}`} role="status">{validation.valid ? `Executed ${validation.rulesExecuted} rules by priority; ${validation.matched} of ${validation.total} records matched. For duplicate variables, the highest-priority matching rule supplies the value.` : validation.error}{validation.explanation && <p className="validation-explanation">Copilot: {validation.explanation}</p>}</div>}
            {validation?.valid && <div className="rule-actions"><button className="button-secondary" type="button" onClick={downloadProcessedXml}>Download updated XML</button></div>}
            {validation?.valid && processedRecords?.[0] && processedPreview && <details className="processed-preview"><summary>Preview updated XML element</summary><textarea className="processed-preview-output" aria-label="Updated XML element preview" value={JSON.stringify(processedPreview, null, 2)} readOnly rows="12" spellCheck="false" /></details>}
            <div className="rule-footer"><button className="button-primary" type="submit" disabled={busy || converting || testing}>{busy ? "Saving..." : "Save rule to DB"}</button></div>
          </div>
          <aside className="rule-aside"><h3>Rules by priority</h3>{rules.length ? <ul>{rules.map((rule) => <li key={rule.id}><button type="button" onClick={() => { chooseMode("existing"); selectRule(String(rule.id)); }}>{rule.ruleName}<span>Priority {rule.priority} · v{rule.version} · {rule.variableName}{rule.letterCode ? ` · ${rule.letterCode}` : ""}</span></button></li>)}</ul> : <p>No rules saved for this application yet.</p>}</aside>
        </form>
      </section>}

      {activeTab === "input" && <section className="workspace-panel" role="tabpanel">
        <div className="panel-heading"><div><h2>Input adapters</h2><p>Load files to extract their fields and save the records for later use.</p></div><div className="panel-actions">{adapters.length > 0 && <button className="button-secondary remove-adapters-button" type="button" onClick={removeAllAdapters} disabled={busy}>Remove all</button>}<span className="saved-count">{adapters.length} loaded</span></div></div>
        <div className="upload-zone"><div className="upload-controls"><label className="field upload-format">File type<select value={inputFormat} onChange={(event) => { setInputFormat(event.target.value); setParseError(""); }} disabled={busy}><option value="">Choose a file type</option><option value="xml">XML</option><option value="delimited">Delimited (CSV / TSV)</option><option value="json">JSON</option><option value="columnar">Columnar (Parquet / Arrow)</option></select></label><label className={`upload-button button-primary${!inputFormat || busy ? " upload-disabled" : ""}`}>{busy ? "Reading files..." : "Upload input files"}<input type="file" multiple accept={inputFormat === "xml" ? ".xml,.txt" : inputFormat === "delimited" ? ".csv,.tsv,.txt" : inputFormat === "json" ? ".json" : inputFormat === "columnar" ? ".parquet,.arrow,.feather" : ""} onChange={uploadFiles} disabled={busy || !inputFormat} /></label></div><span>Choose a file type before selecting files. Up to 5 MB and 10,000 rows per file.</span></div>
        {parseError && <p className="validation-message invalid" role="alert">{parseError}</p>}
        <div className="adapter-list">{adapters.length ? adapters.map((adapter) => <article className="adapter-item" key={adapter.id}><div className="adapter-item-head"><div><h3>{adapter.fileName}</h3><p><AdapterFormat format={adapter.format} /> · {adapter.records.length.toLocaleString()} rows · {adapter.fields.length} fields</p></div><div className="adapter-item-actions"><time>{new Date(adapter.createdAt).toLocaleDateString()}</time><button className="button-secondary remove-adapter-button" type="button" onClick={() => removeAdapter(adapter)} disabled={busy}>Remove</button></div></div><div className="field-chips" aria-label="Extracted fields">{adapter.fields.map((field) => <AdapterField key={typeof field === "string" ? field : field.name} field={field} />)}</div><details><summary>Preview first row</summary><pre>{JSON.stringify(adapter.records[0], null, 2)}</pre></details></article>) : <div className="adapter-empty">No input adapters loaded for this application.</div>}</div>
      </section>}

      {activeTab === "output" && <section className="workspace-panel" role="tabpanel">
        <div className="panel-heading"><div><h2>Output adapters</h2><p>Download the input records with the rule result field added.</p></div><span className="saved-count">{outputRecords.length.toLocaleString()} rows</span></div>
        <div className="output-form"><label className="field">Output format<select value={outputFormat} onChange={(event) => setOutputFormat(event.target.value)}><option value="json">JSON</option><option value="delimited">Delimited (CSV)</option><option value="xml">XML</option><option value="columnar">Columnar (Arrow IPC)</option></select></label><div className="output-summary"><span>Processed input</span><strong>{processedRecords ? `${testFile?.fileName ?? "XML test file"} · ${outputRecords.length.toLocaleString()} rows` : "Rule not yet validated"}</strong></div><button className="button-primary" type="button" onClick={generateOutput} disabled={!processedRecords?.length}>Generate output file</button>{!processedRecords && <p className="muted-copy">Upload an XML test file and validate the rule before generating output.</p>}</div>
      </section>}
      {activeTab === "configuration" && <section className="workspace-panel" role="tabpanel">
        <div className="panel-heading"><div><h2>Letter configuration</h2><p>Create letter names and codes to tag this application’s rules.</p></div><span className="saved-count">{letters.length} configured</span></div>
        <form className="letter-form" onSubmit={addLetter}>
          <label className="field">Letter name<input value={letterName} onChange={(event) => setLetterName(event.target.value)} placeholder="e.g. Leave approval" maxLength="100" required disabled={busy} /></label>
          <label className="field">Letter code<input value={newLetterCode} onChange={(event) => setNewLetterCode(event.target.value.toUpperCase())} placeholder="e.g. LEAVE01" maxLength="32" pattern="[A-Za-z0-9][A-Za-z0-9_-]*" required disabled={busy} /></label>
          <button className="button-primary" type="submit" disabled={busy}>{busy ? "Saving..." : "Add letter code"}</button>
        </form>
        <div className="letter-list">{letters.length ? letters.map((letter) => {
          const usedByCount = rules.filter((rule) => rule.letterCode === letter.code).length;
          return <article className="letter-item" key={letter.id}><div><strong>{letter.name}</strong><span className="letter-code">{letter.code}</span></div><div className="letter-item-actions"><span>{usedByCount ? `Used by ${usedByCount} rule${usedByCount === 1 ? "" : "s"}` : "Not used"}</span><button className="button-secondary" type="button" onClick={() => removeLetter(letter)} disabled={busy || usedByCount > 0}>Delete</button></div></article>;
        }) : <div className="adapter-empty">No letters configured for this application yet.</div>}</div>
      </section>}
        </div>
      </div>
    </section>
    {message && <div className="toast" role="status">{message}</div>}
  </main>;
}

export default ApplicationWorkspace;
