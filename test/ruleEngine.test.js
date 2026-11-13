import test from "node:test";
import assert from "node:assert/strict";
import { isValidDateFormat, processRule } from "../src/ruleEngine.js";

test("accepts lowercase month in the yyyy-mm-dd date-only format", () => {
  assert.equal(isValidDateFormat("yyyy-mm-dd"), true);
  const result = processRule(
    [{ LeavePeriod_BeginDate: ["2025-11-02T00:00:00", "2026-03-14T00:00:00"] }],
    {
      dateFormat: "yyyy-mm-dd",
      condition: {},
      action: { type: "aggregate", operation: "max", field: "LeavePeriod_BeginDate" },
    },
    "LatestLeaveStart",
  );
  assert.equal(result.records[0].LatestLeaveStart, "2026-03-14T00:00:00");
});

test("date-only formats compare date components and ignore timestamp suffixes", () => {
  const result = processRule(
    [{ leaveDate: ["07/11/2026T23:59:59", "08/11/2026T00:00:00"] }],
    {
      dateFormat: "dd/MM/yyyy",
      condition: {},
      action: { type: "aggregate", operation: "max", field: "leaveDate" },
    },
    "LatestLeaveStart",
  );
  assert.equal(result.records[0].LatestLeaveStart, "08/11/2026T00:00:00");
});

test("max date aggregation selects the latest nested leave-period date", () => {
  const field = "DocumentGenerationEngineDataStructure.DocumentGenerationData.DocumentData.GenerationData.Claims.Claim.LeavePeriods.LeavePeriod[*].LeavePeriod_BeginDate";
  const result = processRule(
    [
      { "LeavePeriods.LeavePeriod": [{ LeavePeriod_BeginDate: "2026-06-27T00:00:00" }, { LeavePeriod_BeginDate: "2026-11-08T00:00:00" }] },
      { "LeavePeriods.LeavePeriod": [{ LeavePeriod_BeginDate: "2026-03-19T00:00:00" }] },
      { "LeavePeriods.LeavePeriod": [] },
      { "LeavePeriods.LeavePeriod": [] },
    ],
    {
      dateFormat: "yyyy-MM-dd",
      condition: {},
      action: { type: "aggregate", operation: "max", field },
    },
    "LP_MaxDate",
  );
  assert.equal(result.records[0].LP_MaxDate, "2026-11-08T00:00:00");
  assert.equal(result.records[3].LP_MaxDate, "2026-11-08T00:00:00");
});

test("keeps lowercase mm as minutes in date-time formats", () => {
  assert.equal(isValidDateFormat("yyyy-MM-dd HH:mm"), true);
  const result = processRule(
    [{ eventAt: ["2026-03-14 08:35", "2026-03-14 09:10"] }],
    {
      dateFormat: "yyyy-MM-dd HH:mm",
      condition: {},
      action: { type: "aggregate", operation: "max", field: "eventAt" },
    },
    "LatestEvent",
  );
  assert.equal(result.records[0].LatestEvent, "2026-03-14 09:10");
});
