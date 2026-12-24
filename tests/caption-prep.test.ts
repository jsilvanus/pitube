import { test } from "node:test";
import assert from "node:assert/strict";
import { captionDiff, correctUpcomingCaptions, prepareNextBroadcast, type PrepareDeps } from "../src/captions/prepare.ts";
import type { LiveBroadcastResource } from "../src/youtube/types.ts";

function item(id: string, state: string, cd: Record<string, unknown> = {}): LiveBroadcastResource {
  return {
    kind: "youtube#liveBroadcast",
    id,
    snippet: { title: `T ${id}`, scheduledStartTime: "2026-12-24T19:00:00Z" },
    status: { lifeCycleStatus: state, privacyStatus: "unlisted" },
    contentDetails: cd,
  } as unknown as LiveBroadcastResource;
}

const GOOD = {
  enableClosedCaptions: true,
  closedCaptionsType: "closedCaptionsHttpPost",
  latencyPreference: "normal",
  monitorStream: { enableMonitorStream: true, broadcastStreamDelayMs: 30000 },
};

test("captionDiff is empty when the settings already match", () => {
  assert.deepEqual(captionDiff(item("a", "ready", GOOD)).fields, []);
});

test("captionDiff lists only the settings that differ", () => {
  const d = captionDiff(item("a", "ready", { ...GOOD, latencyPreference: "low" }));
  assert.deepEqual(d.fields, ["latencyPreference"]);
  assert.deepEqual(d.settings, { latencyPreference: "normal" });
});

test("correctUpcomingCaptions writes only broadcasts that differ, skips live and complete ones", async () => {
  const writes: Array<[string, unknown]> = [];
  const results = await correctUpcomingCaptions({
    listUpcoming: async () => [
      item("ok", "ready", GOOD),
      item("bad", "created", { ...GOOD, enableClosedCaptions: false }),
      item("live", "live", {}),
      item("done", "complete", {}),
    ],
    update: async (id, s) => { writes.push([id, s]); },
  });
  assert.deepEqual(writes, [["bad", { enableClosedCaptions: true }]]);
  assert.deepEqual(results.map((r) => [r.id, r.action]), [["ok", "unchanged"], ["bad", "updated"], ["live", "skipped"], ["done", "skipped"]]);
});

test("correctUpcomingCaptions is idempotent: a second run writes nothing", async () => {
  let state = [item("a", "ready", {})];
  const writes: string[] = [];
  const deps = {
    listUpcoming: async () => state,
    update: async (id: string) => { writes.push(id); state = [item(id, "ready", GOOD)]; },
  };
  await correctUpcomingCaptions(deps);
  await correctUpcomingCaptions(deps);
  assert.deepEqual(writes, ["a"]);
});

function prepDeps(over: Partial<PrepareDeps> = {}, cd: Record<string, unknown> = GOOD) {
  const calls: string[] = [];
  let offset = 5000;
  let sounds = false;
  const deps: PrepareDeps = {
    listLive: async () => [],
    selectedId: () => null,
    selectAuto: async () => { calls.push("select"); return { id: "next", title: "Sunnuntai", privacy: "unlisted", status: "ready", embedUrl: "" }; },
    setLanguage: async (l, id) => { calls.push(`lang ${l} ${id}`); },
    setOffset: (ms) => { calls.push(`offset ${ms}`); offset = ms; },
    setSounds: (e) => { calls.push(`sounds ${e}`); sounds = e; },
    readBack: async () => item("next", "ready", cd),
    offsetMs: () => offset,
    soundsEnabled: () => sounds,
    ...over,
  };
  return { deps, calls };
}

test("prepareNextBroadcast selects, sets fi, offset 0 and sounds on, then verifies", async () => {
  const { deps, calls } = prepDeps();
  const r = await prepareNextBroadcast(deps);
  assert.equal(r.ok, true);
  assert.equal(r.action, "prepared");
  assert.deepEqual(calls, ["select", "lang fi next", "offset 0", "sounds true"]);
});

test("prepareNextBroadcast never selects or writes while a broadcast is live", async () => {
  const { deps, calls } = prepDeps({ listLive: async () => [{ id: "live1", title: "Messu", privacy: "public", status: "live", embedUrl: "" }] });
  const r = await prepareNextBroadcast(deps);
  assert.equal(r.action, "skipped_live");
  assert.deepEqual(calls, []);
});

test("prepareNextBroadcast reports failure when YouTube read-back does not match", async () => {
  const { deps } = prepDeps({}, { ...GOOD, latencyPreference: "low" });
  const r = await prepareNextBroadcast(deps);
  assert.equal(r.ok, false);
  assert.equal(r.checks.captionsOk, false);
});

test("prepareNextBroadcast reports failure when no upcoming broadcast exists", async () => {
  const { deps } = prepDeps({ selectAuto: async () => { throw new Error("No upcoming broadcast within 6 hours of now; select one by id"); } });
  const r = await prepareNextBroadcast(deps);
  assert.equal(r.ok, false);
  assert.match(r.reason ?? "", /No upcoming broadcast/);
});
