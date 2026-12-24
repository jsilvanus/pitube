import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { QuotaCounter, UNIT_COSTS, endpointName, pacificDay, YOUTUBE_DAILY_QUOTA_LIMIT } from "../src/youtube/quota.js";
import { YouTubeClient } from "../src/youtube/client.js";
import { StateStore } from "../src/state.js";
import { buildApp } from "../src/server.js";
import { loadConfig } from "../src/config.js";

// 2026-12-10 07:59 UTC is 23:59 on 2026-12-09 in Pacific time (PST, UTC-8).
const BEFORE_PACIFIC_MIDNIGHT = Date.UTC(2026, 11, 10, 7, 59);
const AFTER_PACIFIC_MIDNIGHT = Date.UTC(2026, 11, 10, 8, 0);

describe("quota unit costs and endpoint names", () => {
  it("prices the standard calls", () => {
    assert.equal(UNIT_COSTS["liveBroadcasts.list"], 1);
    assert.equal(UNIT_COSTS["liveBroadcasts.insert"], 50);
    assert.equal(UNIT_COSTS["liveBroadcasts.update"], 50);
    assert.equal(UNIT_COSTS["liveBroadcasts.bind"], 50);
    assert.equal(UNIT_COSTS["liveStreams.list"], 1);
    assert.equal(UNIT_COSTS["liveStreams.insert"], 50);
    assert.equal(UNIT_COSTS["videos.update"], 50);
  });

  it("names an endpoint from its path and method", () => {
    assert.equal(endpointName("/liveBroadcasts?part=snippet&id=x", "GET"), "liveBroadcasts.list");
    assert.equal(endpointName("/liveBroadcasts?part=snippet,status", "POST"), "liveBroadcasts.insert");
    assert.equal(endpointName("/liveBroadcasts?part=snippet", "PUT"), "liveBroadcasts.update");
    assert.equal(endpointName("/liveBroadcasts/bind?id=a&streamId=b", "POST"), "liveBroadcasts.bind");
    assert.equal(endpointName("/liveBroadcasts/transition?broadcastStatus=live", "POST"), "liveBroadcasts.transition");
    assert.equal(endpointName("/liveStreams?mine=true", "GET"), "liveStreams.list");
    assert.equal(endpointName("/thumbnails/set?videoId=v", "POST"), "thumbnails.set");
  });

  it("leaves calls without a cost in the table unpriced", () => {
    const counter = new QuotaCounter({ now: () => AFTER_PACIFIC_MIDNIGHT });
    counter.record("/playlists?part=snippet", "GET");
    const m = counter.metrics();
    assert.equal(m.totalCalls, 1);
    assert.equal(m.totalUnits, 0);
    assert.deepEqual(m.unpricedEndpoints, ["playlists.list"]);
    assert.equal(m.endpoints["playlists.list"]?.unitCost, null);
  });
});

describe("QuotaCounter", () => {
  it("counts calls and units per endpoint and totals them", () => {
    const counter = new QuotaCounter({ now: () => AFTER_PACIFIC_MIDNIGHT });
    counter.record("/liveBroadcasts?part=snippet", "GET");
    counter.record("/liveBroadcasts?part=snippet", "GET");
    counter.record("/liveBroadcasts?part=snippet", "POST");
    counter.record("/liveBroadcasts/bind?id=a", "POST");

    const m = counter.metrics();
    assert.equal(m.day, "2026-12-10");
    assert.equal(m.dailyLimit, YOUTUBE_DAILY_QUOTA_LIMIT);
    assert.equal(m.dailyLimit, 10000);
    assert.deepEqual(m.endpoints["liveBroadcasts.list"], { calls: 2, units: 2, unitCost: 1 });
    assert.deepEqual(m.endpoints["liveBroadcasts.insert"], { calls: 1, units: 50, unitCost: 50 });
    assert.deepEqual(m.endpoints["liveBroadcasts.bind"], { calls: 1, units: 50, unitCost: 50 });
    assert.equal(m.totalCalls, 4);
    assert.equal(m.totalUnits, 102);
    assert.equal(m.remainingUnits, 9898);
    assert.equal(m.estimate, true);
  });

  it("resets the counts at midnight Pacific Time", () => {
    let now = BEFORE_PACIFIC_MIDNIGHT;
    const counter = new QuotaCounter({ now: () => now });
    assert.equal(counter.metrics().day, "2026-12-09");
    counter.record("/liveBroadcasts/transition?id=a", "POST");
    assert.equal(counter.metrics().totalUnits, 50);

    now = AFTER_PACIFIC_MIDNIGHT;
    const next = counter.metrics();
    assert.equal(next.day, "2026-12-10");
    assert.equal(next.totalUnits, 0);
    assert.equal(next.totalCalls, 0);
    assert.deepEqual(next.endpoints, {});
  });

  it("pacificDay follows Pacific time across daylight saving", () => {
    assert.equal(pacificDay(Date.UTC(2026, 6, 1, 6, 30)), "2026-06-30", "PDT is UTC-7 in summer");
    assert.equal(pacificDay(Date.UTC(2026, 6, 1, 7, 30)), "2026-07-01");
  });

  it("restores same-day counts from saved state and drops counts from an earlier day", () => {
    const sameDay = new QuotaCounter({
      now: () => AFTER_PACIFIC_MIDNIGHT,
      initial: { day: "2026-12-10", endpoints: { "liveStreams.list": { calls: 3, units: 3 } } },
    });
    assert.equal(sameDay.metrics().totalUnits, 3);

    const oldDay = new QuotaCounter({
      now: () => AFTER_PACIFIC_MIDNIGHT,
      initial: { day: "2026-12-09", endpoints: { "liveStreams.list": { calls: 3, units: 3 } } },
    });
    assert.equal(oldDay.metrics().totalUnits, 0);
  });

  it("reports each change so the caller can save it", () => {
    const saved: unknown[] = [];
    const counter = new QuotaCounter({ now: () => AFTER_PACIFIC_MIDNIGHT, onChange: (s) => saved.push(s) });
    counter.record("/videos?part=snippet", "PUT");
    assert.equal(saved.length, 1);
    assert.deepEqual(saved[0], { day: "2026-12-10", endpoints: { "videos.update": { calls: 1, units: 50 } } });
  });
});

describe("YouTubeClient quota hook", () => {
  it("counts each API call it makes, including the thumbnail upload", async () => {
    const counter = new QuotaCounter({ now: () => AFTER_PACIFIC_MIDNIGHT });
    const fakeFetch: typeof fetch = async (url) => {
      if (String(url).includes("/upload/")) return new Response("{}", { status: 200 });
      return new Response(JSON.stringify({ items: [] }), { status: 200, headers: { "Content-Type": "application/json" } });
    };
    const client = new YouTubeClient({ fetchFn: fakeFetch, quota: counter });
    await client.listUpcomingBroadcasts();
    await client.listStreams();
    await client.setThumbnail("vid1", new Uint8Array([1, 2, 3]), "image/jpeg");

    const m = counter.metrics();
    assert.equal(m.totalCalls, 3);
    assert.equal(m.endpoints["liveBroadcasts.list"]?.units, 1);
    assert.equal(m.endpoints["liveStreams.list"]?.units, 1);
    assert.equal(m.endpoints["thumbnails.set"]?.units, 50);
    assert.equal(m.totalUnits, 52);
  });
});

describe("StateStore quota persistence", () => {
  let dir: string;
  let file: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "pitube-quota-"));
    file = path.join(dir, "state.json");
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it("keeps the quota counts through sequence saves and clears", () => {
    const store = new StateStore(file);
    const quota = { day: "2026-12-10", endpoints: { "liveBroadcasts.insert": { calls: 1, units: 50 } } };
    store.saveQuota(quota);
    store.save({ broadcastId: "b1", sequence: 5 });
    assert.deepEqual(store.loadQuota(), quota);
    store.clear();
    assert.deepEqual(store.loadQuota(), quota, "quota survives clear, so the file is not removed");
    assert.equal(fs.existsSync(file), true);
  });

  it("returns null for a missing or malformed quota", () => {
    assert.equal(new StateStore(file).loadQuota(), null);
    fs.writeFileSync(file, JSON.stringify({ quota: { day: 5, endpoints: [] } }));
    assert.equal(new StateStore(file).loadQuota(), null);
  });
});

describe("GET /api/v1/metrics/quota", () => {
  it("returns the day, limit and counts read-only", async () => {
    const app = buildApp(loadConfig({ PITUBE_CAPTION_ARCHIVE: "0", PITUBE_STATE_FILE: "" }));
    const res = await app.server.inject({ method: "GET", url: "/api/v1/metrics/quota" });
    assert.equal(res.statusCode, 200);
    const json = JSON.parse(res.payload);
    assert.equal(json.dailyLimit, 10000);
    assert.equal(json.totalUnits, 0);
    assert.equal(json.timezone, "America/Los_Angeles");
    assert.match(json.day, /^\d{4}-\d{2}-\d{2}$/);

    const post = await app.server.inject({ method: "POST", url: "/api/v1/metrics/quota", payload: {} });
    assert.notEqual(post.statusCode, 200, "the quota route accepts no writes");
  });
});
