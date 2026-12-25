import { test } from "node:test";
import assert from "node:assert/strict";
import { captionDiff, correctUpcomingCaptions, prepareNextBroadcast, type PrepareDeps } from "../src/captions/prepare.ts";
import type { LiveBroadcastResource } from "../src/youtube/types.ts";

const GOOD = {
  enableClosedCaptions: true,
  closedCaptionsType: "closedCaptionsHttpPost",
  latencyPreference: "normal",
  monitorStream: { enableMonitorStream: true, broadcastStreamDelayMs: 30000 },
};
const at = (y: number, mo: number, d: number, h: number, mi = 0) => new Date(y, mo - 1, d, h, mi).getTime();
const iso = (ms: number) => new Date(ms).toISOString();

function item(id: string, state: string, startMs: number, cd: Record<string, unknown> = GOOD, title = `Messu ${id}`): LiveBroadcastResource {
  return {
    kind: "youtube#liveBroadcast",
    id,
    snippet: { title, scheduledStartTime: iso(startMs) },
    status: { lifeCycleStatus: state, privacyStatus: "unlisted" },
    contentDetails: cd,
  } as unknown as LiveBroadcastResource;
}

test("captionDiff: empty when matching, lists only what differs", () => {
  assert.deepEqual(captionDiff(item("a", "ready", at(2030, 1, 1, 10))).fields, []);
  const d = captionDiff(item("a", "ready", at(2030, 1, 1, 10), { ...GOOD, latencyPreference: "low" }));
  assert.deepEqual(d.fields, ["latencyPreference"]);
  assert.deepEqual(d.settings, { latencyPreference: "normal" });
});

test("correct-upcoming writes only what differs, skips live and complete", async () => {
  const writes: string[] = [];
  const results = await correctUpcomingCaptions({
    listUpcoming: async () => [
      item("ok", "ready", at(2030, 1, 1, 10)),
      item("bad", "created", at(2030, 1, 1, 10), { ...GOOD, enableClosedCaptions: false }),
      item("live", "live", at(2030, 1, 1, 10), {}),
      item("done", "complete", at(2030, 1, 1, 10), {}),
    ],
    update: async (id) => { writes.push(id); },
  });
  assert.deepEqual(writes, ["bad"]);
  assert.deepEqual(results.map((r) => [r.id, r.action]), [["ok", "unchanged"], ["bad", "updated"], ["live", "skipped"], ["done", "skipped"]]);
});

test("correct-upcoming: a refused broadcast (testing state) does not stop the others", async () => {
  const writes: string[] = [];
  const results = await correctUpcomingCaptions({
    listUpcoming: async () => [
      item("t1", "testing", at(2030, 1, 1, 10), {}),
      item("t2", "ready", at(2030, 1, 1, 10), {}),
      item("t3", "created", at(2030, 1, 1, 10), {}),
    ],
    update: async (id) => {
      if (id === "t1") throw new Error("liveBroadcastUpdateNotAllowed: testing");
      writes.push(id);
    },
  });
  assert.deepEqual(writes, ["t2", "t3"]);
  assert.equal(results.find((r) => r.id === "t1")!.action, "failed");
  assert.match(results.find((r) => r.id === "t1")!.reason!, /testing/);
  assert.equal(results.find((r) => r.id === "t3")!.action, "updated");
});

test("correct-upcoming is idempotent: a second run writes nothing", async () => {
  let state = [item("a", "ready", at(2030, 1, 1, 10), {})];
  const writes: string[] = [];
  const deps = {
    listUpcoming: async () => state,
    update: async (id: string) => { writes.push(id); state = [item(id, "ready", 0, GOOD)]; },
  };
  await correctUpcomingCaptions(deps);
  await correctUpcomingCaptions(deps);
  assert.deepEqual(writes, ["a"]);
});

// Fake world for prepare-next: broadcasts, the selected id, and what was written.
function world(now: number, upcoming: LiveBroadcastResource[], opts: { live?: string[]; selected?: string | null; refuse?: string; language?: string } = {}) {
  const log: string[] = [];
  let selected: string | null = opts.selected ?? null;
  let offset = 5000;
  let sounds = false;
  const store = new Map(upcoming.map((u) => [u.id, u]));
  const deps: PrepareDeps = {
    now: () => now,
    listLive: async () => (opts.live ?? []).map((id) => ({ id, title: id, privacy: "public", status: "live", embedUrl: "" })),
    listUpcoming: async () => [...store.values()],
    selectedId: () => selected,
    select: async (id) => { log.push(`select ${id}`); selected = id; },
    update: async (id, s) => {
      if (opts.refuse === id) throw new Error("liveBroadcastUpdateNotAllowed");
      log.push(`update ${id} ${Object.keys(s).join(",")}`);
      const cur = store.get(id)!;
      store.set(id, item(id, cur.status.lifeCycleStatus, Date.parse(cur.snippet.scheduledStartTime!), GOOD));
    },
    getLanguage: async () => opts.language ?? "fi",
    setLanguage: async (l, id) => { log.push(`lang ${l} ${id}`); },
    setOffset: (ms) => { log.push(`offset ${ms}`); offset = ms; },
    setSounds: (e) => { log.push(`sounds ${e}`); sounds = e; },
    readBack: async (id) => store.get(id) ?? null,
    offsetMs: () => offset,
    soundsEnabled: () => sounds,
  };
  return { deps, log, get selected() { return selected; } };
}

test("Sunday 10:00 mass: at 08:30 the mass is prepared (corrected, selected, fi, offset 0, sounds on)", async () => {
  const mass = item("mass10", "created", at(2026, 12, 27, 10), { ...GOOD, latencyPreference: "low" });
  const w = world(at(2026, 12, 27, 8, 30), [mass]);
  const r = await prepareNextBroadcast(w.deps);
  assert.equal(r.ok, true);
  assert.equal(r.action, "prepared");
  assert.equal(r.broadcastId, "mass10");
  assert.deepEqual(r.corrected, ["latencyPreference"]);
  assert.deepEqual(w.log, ["update mass10 latencyPreference", "select mass10", "offset 0", "sounds true"]);
});

test("language is written only when it differs from fi", async () => {
  const mass = item("mass10", "ready", at(2026, 12, 27, 10), GOOD);
  const w = world(at(2026, 12, 27, 9, 30), [mass], { language: "en" });
  await prepareNextBroadcast(w.deps);
  assert.ok(w.log.includes("lang fi mass10"));
  const again = world(at(2026, 12, 27, 9, 45), [mass], { selected: "mass10", language: "fi" });
  await prepareNextBroadcast(again.deps);
  assert.ok(!again.log.some((l) => l.startsWith("lang")), "no language write when already fi");
});

test("Sunday 10:00 mass: at 06:00 it is not due yet, and nothing is written", async () => {
  const w = world(at(2026, 12, 27, 6, 0), [item("mass10", "ready", at(2026, 12, 27, 10), {})]);
  const r = await prepareNextBroadcast(w.deps);
  assert.equal(r.action, "not_due");
  assert.deepEqual(w.log, []);
});

test("a day without services: nothing_upcoming is ok and writes nothing", async () => {
  const w = world(at(2026, 12, 28, 12, 0), []);
  const r = await prepareNextBroadcast(w.deps);
  assert.equal(r.ok, true);
  assert.equal(r.action, "nothing_upcoming");
  assert.deepEqual(w.log, []);
});

test("16:00 and 22:00 pair: at 14:30 the 16:00 one is chosen, at 20:30 the 22:00 one, even though 16:00 was selected", async () => {
  const four = item("s16", "ready", at(2026, 12, 24, 16), GOOD);
  const ten = item("s22", "ready", at(2026, 12, 24, 22), GOOD);
  const early = world(at(2026, 12, 24, 14, 30), [four, ten], { selected: "s22" });
  const r1 = await prepareNextBroadcast(early.deps);
  assert.equal(r1.broadcastId, "s16");
  assert.equal(early.selected, "s16");

  // 16:00 has ended (no longer upcoming); at 20:30 the 22:00 one is next
  const late = world(at(2026, 12, 24, 20, 30), [ten], { selected: "s16" });
  const r2 = await prepareNextBroadcast(late.deps);
  assert.equal(r2.broadcastId, "s22", "22:00 is exactly 90 min away at 20:30: inside the window");
  assert.equal(late.selected, "s22");
  const tooEarly = world(at(2026, 12, 24, 20, 29), [ten], { selected: "s16" });
  assert.equal((await prepareNextBroadcast(tooEarly.deps)).action, "not_due");
});

test("a live broadcast that overruns: nothing is selected or written while it is live", async () => {
  const next = item("s17", "ready", at(2026, 12, 24, 17, 30), {});
  const w = world(at(2026, 12, 24, 16, 40), [next], { live: ["s16"], selected: "s16" });
  const r = await prepareNextBroadcast(w.deps);
  assert.equal(r.action, "skipped_live");
  assert.equal(r.broadcastId, "s16");
  assert.deepEqual(w.log, []);
});

test("a refused caption update for the next broadcast fails the run with the reason", async () => {
  const w = world(at(2026, 12, 27, 9, 0), [item("mass10", "testing", at(2026, 12, 27, 10), {})], { refuse: "mass10" });
  const r = await prepareNextBroadcast(w.deps);
  assert.equal(r.ok, false);
  assert.match(r.reason ?? "", /caption update refused/);
  assert.deepEqual(w.log, []);
});

test("correct-upcoming skips stale broadcasts (start more than 6 h ago) and ones with no start time, without failing", async () => {
  const now = at(2026, 12, 25, 10, 0);
  const writes: string[] = [];
  const stale = item("old", "ready", at(2021, 3, 7, 18), {});
  const noStart = { ...item("nostart", "ready", at(2030, 1, 1, 10), {}) } as LiveBroadcastResource;
  (noStart.snippet as { scheduledStartTime?: string }).scheduledStartTime = undefined;
  const coming = item("coming", "ready", at(2026, 12, 25, 16), {});
  const results = await correctUpcomingCaptions({
    listUpcoming: async () => [stale, noStart, coming],
    update: async (id) => { writes.push(id); },
  }, { now });
  assert.deepEqual(writes, ["coming"]);
  assert.equal(results.find((r) => r.id === "old")!.action, "skipped");
  assert.match(results.find((r) => r.id === "old")!.reason!, /stale/);
  assert.equal(results.find((r) => r.id === "nostart")!.action, "skipped");
  assert.equal(results.find((r) => r.id === "coming")!.action, "updated");
});

test("correct-upcoming: a real failure on a coming broadcast is still a failure (not skipped)", async () => {
  const now = at(2026, 12, 25, 10, 0);
  const results = await correctUpcomingCaptions({
    listUpcoming: async () => [item("soon", "ready", at(2026, 12, 25, 11), {})],
    update: async () => { throw new Error("Latency preference not supported with other options selected"); },
  }, { now });
  assert.equal(results[0]!.action, "failed");
  assert.match(results[0]!.reason!, /Latency preference/);
});

test("a start 5 h ago still counts (late service), 7 h ago does not", async () => {
  const now = at(2026, 12, 25, 12, 0);
  const results = await correctUpcomingCaptions({
    listUpcoming: async () => [item("late", "testing", at(2026, 12, 25, 7), {}), item("older", "testing", at(2026, 12, 25, 5), {})],
    update: async () => {},
  }, { now });
  assert.equal(results.find((r) => r.id === "late")!.action, "updated");
  assert.equal(results.find((r) => r.id === "older")!.action, "skipped");
});
