import assert from "node:assert/strict";
import test from "node:test";
import { CaptionSendHealth } from "../src/captions/send-health.js";

test("failed POSTs count in a row, and the next accepted caption clears them", () => {
  const h = new CaptionSendHealth();
  h.record(true, 1000, 200, null);
  h.record(false, 2000, 500, "YouTube answered HTTP 500");
  h.record(false, 3000, 503, "YouTube answered HTTP 503");
  let s = h.snapshot();
  assert.equal(s.consecutiveFailures, 2);
  assert.equal(s.accepted, 1);
  assert.equal(s.lastOkAt, 1000);
  assert.equal(s.lastFailAt, 3000);
  assert.equal(s.lastStatusCode, 503);
  h.record(true, 4000, 200, null);
  s = h.snapshot();
  assert.equal(s.consecutiveFailures, 0);
  assert.equal(s.accepted, 2);
  assert.equal(s.lastError, null);
});

test("a long error is cut and a missing status is kept as null", () => {
  const h = new CaptionSendHealth();
  h.record(false, 1, null, "x".repeat(500));
  const s = h.snapshot();
  assert.ok(s.lastError!.length <= 160);
  assert.equal(s.lastStatusCode, null);
});
