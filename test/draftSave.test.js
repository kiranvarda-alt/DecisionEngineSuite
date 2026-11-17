import { test } from "node:test";
import assert from "node:assert/strict";
import { confirmDraftSave } from "../src/draftSave.js";

test("unvalidated drafts require confirmation, and cancellation stops the save", () => {
  const draft = { approvalStatus: "draft", active: false, approvedVersion: null, validated: false };
  assert.equal(confirmDraftSave(draft, (message) => {
    assert.match(message, /has not passed validation/);
    return false;
  }), null);
  assert.equal(confirmDraftSave(draft, () => true), false);
  assert.equal(confirmDraftSave({ ...draft, validated: true }, () => assert.fail("Unexpected confirmation")), false);
});

test("a draft with no approved version is only saved inactive after confirmation", () => {
  const draft = { approvalStatus: "draft", active: true, approvedVersion: null, validated: false };
  assert.equal(confirmDraftSave(draft, (message) => {
    assert.match(message, /has not passed validation/);
    assert.match(message, /saved as inactive/);
    return true;
  }), false);
  assert.equal(confirmDraftSave(draft, () => false), null);
  assert.equal(confirmDraftSave({ ...draft, approvedVersion: 1 }, () => true), true);
  assert.equal(confirmDraftSave({ ...draft, approvalStatus: "approved" }, () => assert.fail("Unexpected confirmation")), true);
});
