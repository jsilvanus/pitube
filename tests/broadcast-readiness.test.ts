import { test } from "node:test";
import assert from "node:assert/strict";
import { broadcastReadiness } from "../src/broadcast-readiness.js";
import type { BroadcastSummary } from "../src/types.js";

const base: BroadcastSummary = {
  id: "b1",
  title: "Jouluyön messu",
  privacy: "public",
  status: "ready",
  embedUrl: "https://www.youtube.com/embed/b1",
  scheduledStartTime: "2026-12-24T20:00:00.000Z",
  streamId: "s1",
  captionsReady: true
};

test("readiness: nothing selected reads as none", () => {
  const r = broadcastReadiness({ selected: null, lifecycle: "idle", streamHealth: "unknown" });
  assert.equal(r.state, "none");
  assert.equal(r.title, null);
});

test("readiness: upcoming, stream bound, captions as needed = ready to go", () => {
  const r = broadcastReadiness({ selected: base, lifecycle: "ready", streamHealth: "unknown" });
  assert.equal(r.state, "ready");
  assert.deepEqual(r.missing, []);
  assert.equal(r.startsAt, "2026-12-24T20:00:00.000Z");
});

test("readiness: the encoder not sending yet is information, not a missing item", () => {
  const r = broadcastReadiness({ selected: base, lifecycle: "ready", streamHealth: "noData" });
  assert.equal(r.state, "ready");
  assert.equal(r.encoder, "not_sending");
});

test("readiness: no stream bound yet is listed as missing", () => {
  const r = broadcastReadiness({ selected: { ...base, streamId: undefined }, lifecycle: "ready", streamHealth: "unknown" });
  assert.equal(r.state, "not_ready");
  assert.deepEqual(r.missing, ["no stream bound yet"]);
});

test("readiness: captions not set the way pitube needs are listed as missing", () => {
  const r = broadcastReadiness({ selected: { ...base, captionsReady: false }, lifecycle: "testing", streamHealth: "ok" });
  assert.equal(r.state, "not_ready");
  assert.deepEqual(r.missing, ["caption settings not as pitube needs them"]);
});

test("readiness: caption settings never checked are not called ready", () => {
  const r = broadcastReadiness({ selected: { ...base, captionsReady: undefined }, lifecycle: "ready", streamHealth: "unknown" });
  assert.equal(r.state, "not_ready");
  assert.deepEqual(r.missing, ["caption settings not checked"]);
});

test("readiness: a live broadcast is live, whatever the list says", () => {
  const r = broadcastReadiness({ selected: { ...base, status: "ready" }, lifecycle: "live", streamHealth: "good" });
  assert.equal(r.state, "live");
  assert.equal(r.encoder, "sending");
});

test("readiness: an ended broadcast never reads as ready", () => {
  assert.equal(broadcastReadiness({ selected: base, lifecycle: "complete", streamHealth: "noData" }).state, "ended");
  assert.equal(broadcastReadiness({ selected: { ...base, status: "complete" }, lifecycle: "ready", streamHealth: "unknown" }).state, "ended");
});

test("readiness: an unrecognised lifecycle state reads as unknown, not ready", () => {
  const r = broadcastReadiness({ selected: base, lifecycle: "sideways", streamHealth: "good" });
  assert.equal(r.state, "unknown");
  assert.deepEqual(r.missing, []);
});

test("readiness: an idle coordinator with a selected broadcast is unknown", () => {
  assert.equal(broadcastReadiness({ selected: base, lifecycle: "idle", streamHealth: "unknown" }).state, "unknown");
});

test("readiness: a bad stream health is shown as sending, poor (not a fault here)", () => {
  assert.equal(broadcastReadiness({ selected: base, lifecycle: "ready", streamHealth: "bad" }).encoder, "sending");
  assert.equal(broadcastReadiness({ selected: base, lifecycle: "ready", streamHealth: "weird" }).encoder, "unknown");
});
