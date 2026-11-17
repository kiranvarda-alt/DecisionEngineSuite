import test from "node:test";
import assert from "node:assert/strict";
import { XMLParser } from "fast-xml-parser";
import { exportProcessedXml, readInputFile } from "../src/adapters.js";
import { processRules } from "../src/ruleEngine.js";

test("detects sample formats when no override is provided", async () => {
  const json = await readInputFile(new File(['[{"id":1}]'], "sample.json"));
  const csv = await readInputFile(new File(["id,name\n1,Ada"], "sample.csv"));
  const xml = await readInputFile(new File(["<record><id>1</id></record>"], "sample.txt"));
  assert.equal(json.format, "json");
  assert.equal(csv.format, "delimited");
  assert.equal(xml.format, "xml");
  await assert.rejects(() => readInputFile(new File(["data"], "sample.unknown")), /Unsupported file type/);
});

test("a manually chosen input format overrides the file extension", async () => {
  const parsed = await readInputFile(new File(["id,name\n1,Ada"], "sample.json"), "delimited");
  assert.equal(parsed.format, "delimited");
  assert.deepEqual(parsed.records, [{ id: "1", name: "Ada" }]);
});

test("XML preview shows the selected rule's first updated element, including later additions", async () => {
  const file = new File([
    "<root><record><other><id>1</id></other><target><name>First</name></target></record><record><other><id>2</id></other><target><name>Second</name></target></record></root>",
  ], "sample.xml");
  const records = [
    { earlier: "outside", decision: "A & B", later: "also added" },
    { earlier: "outside 2", decision: "second", later: "second addition" },
  ];
  const output = await exportProcessedXml(file, records, "decision", "root.record.target", [
    { fieldName: "earlier", rootPath: "root.record.other" },
    { fieldName: "decision", rootPath: "root.record.target" },
    { fieldName: "later", rootPath: "root.record.target" },
  ]);
  assert.match(output.previewXml, /^<target>/);
  assert.match(output.previewXml, /<decision>A &amp; B<\/decision>/);
  assert.match(output.previewXml, /<later>also added<\/later>/);
  assert.doesNotMatch(output.previewXml, /outside|second/);
  assert.match(await output.blob.text(), /<decision>second<\/decision>/);
});

test("XML preview includes the record element when the output path is blank", async () => {
  const file = new File(["<root><record><id>1</id></record><record><id>2</id></record></root>"], "sample.xml");
  const output = await exportProcessedXml(file, [{ decision: "yes" }, { decision: "no" }], "decision");
  assert.match(output.previewXml, /^<record>/);
  assert.match(output.previewXml, /<decision>yes<\/decision>/);
  assert.doesNotMatch(output.previewXml, /<decision>no<\/decision>/);
});

test("ignores same-named dates outside the selected repeated XML path", async () => {
  const rootPath = "DocumentGenerationEngineDataStructure.DocumentGenerationData.DocumentData.GenerationData.Claims.Claim.LeavePeriods.LeavePeriod";
  const xml = `<DocumentGenerationEngineDataStructure>
    <DocumentGenerationData><DocumentData><GenerationData><Claims>
      <Claim><LeavePeriods>
        <LeavePeriod><LeavePeriod_BeginDate>2026-06-27T00:00:00</LeavePeriod_BeginDate></LeavePeriod>
        <LeavePeriod><LeavePeriod_BeginDate>2026-06-27T00:00:00</LeavePeriod_BeginDate></LeavePeriod>
        <LeavePeriod><LeavePeriod_BeginDate>2026-06-27T00:00:00</LeavePeriod_BeginDate></LeavePeriod>
        <LeavePeriod_BeginDate>2026-11-08T00:00:00</LeavePeriod_BeginDate>
      </LeavePeriods></Claim>
      <Claim><ClaimId>3</ClaimId></Claim>
      <Claim><ClaimId>4</ClaimId></Claim>
      <Claim><ClaimId>5</ClaimId></Claim>
    </Claims></GenerationData></DocumentData></DocumentGenerationData>
  </DocumentGenerationEngineDataStructure>`;
  const file = new Blob([xml]);
  Object.defineProperty(file, "name", { value: "claims.xml" });
  const input = await readInputFile(file, "xml");
  assert.equal(input.records.length, 4);
  const field = "DocumentGenerationEngineDataStructure.DocumentGenerationData.DocumentData.GenerationData.Claims.Claim.LeavePeriods.LeavePeriod[*].LeavePeriod_BeginDate";
  const result = processRules(
    input.records,
    [{
      id: 1,
      priority: 1,
      variableName: "LP_MaxDate",
      ruleName: "Max Date",
      ruleJson: {
        dateFormat: "yyyy-MM-dd'T'HH:mm:ss",
        condition: {},
        action: { type: "aggregate", operation: "max", field },
      },
    }],
  );
  assert.ok(result.records.every((record) => record.LP_MaxDate === "2026-06-27T00:00:00"));

  const exported = await exportProcessedXml(
    file,
    result.records,
    "LP_MaxDate",
    rootPath,
    [{ fieldName: "LP_MaxDate", rootPath }],
  );
  const parsed = new XMLParser({ ignoreAttributes: false, parseTagValue: false, trimValues: true }).parse(await exported.blob.text());
  const leavePeriods = parsed.DocumentGenerationEngineDataStructure.DocumentGenerationData.DocumentData.GenerationData.Claims.Claim
    .flatMap((claim) => claim.LeavePeriods?.LeavePeriod ?? []);

  assert.equal(leavePeriods.length, 3);
  assert.deepEqual(leavePeriods.map((period) => period.LP_MaxDate), Array(3).fill("2026-06-27T00:00:00"));
});
