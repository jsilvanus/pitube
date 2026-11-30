import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { parseBroadcastSettings } from "../src/broadcast-settings.js";
import { YouTubeClient } from "../src/youtube/client.js";

describe("parseBroadcastSettings", () => {
  it("keeps only the keys that were sent", () => {
    const r = parseBroadcastSettings({ title: "  Messu  ", enableDvr: true });
    assert.deepEqual(r, { ok: true, value: { title: "Messu", enableDvr: true } });
  });

  it("accepts every setting in one body", () => {
    const r = parseBroadcastSettings({
      title: "T", description: "D", privacy: "unlisted",
      scheduledStartTime: "2026-12-01T10:00:00Z", scheduledEndTime: "2026-12-01T11:30:00Z",
      latencyPreference: "normal", enableClosedCaptions: true, closedCaptionsType: "closedCaptionsHttpPost",
      enableEmbed: true, enableDvr: false, enableAutoStart: true, enableAutoStop: true,
      recordFromStart: true, projection: "rectangular", madeForKids: false,
      enableMonitorStream: true, broadcastStreamDelayMs: 30000,
    });
    assert.equal(r.ok, true);
    if (r.ok) assert.equal(Object.keys(r.value).length, 17);
  });

  it("refuses values YouTube or pitube cannot use", () => {
    const cases: Array<[Record<string, unknown>, RegExp]> = [
      [{ privacy: "secret" }, /privacy/],
      [{ latencyPreference: "fast" }, /latencyPreference/],
      [{ closedCaptionsType: "closedCaptionsEmbedded" }, /closedCaptionsType/],
      [{ broadcastStreamDelayMs: -1 }, /broadcastStreamDelayMs/],
      [{ broadcastStreamDelayMs: 1.5 }, /broadcastStreamDelayMs/],
      [{ enableDvr: "yes" }, /enableDvr/],
      [{ title: "   " }, /title/],
      [{ scheduledStartTime: "soon" }, /scheduledStartTime/],
      [{ scheduledStartTime: "2026-12-01T10:00:00Z", scheduledEndTime: "2026-12-01T09:00:00Z" }, /after/],
      [{ projection: "fisheye" }, /projection/],
    ];
    for (const [input, pattern] of cases) {
      const r = parseBroadcastSettings(input);
      assert.equal(r.ok, false, JSON.stringify(input));
      if (!r.ok) assert.match(r.error, pattern);
    }
  });
});

describe("YouTubeClient settings on create and edit", () => {
  function recorder(current?: Record<string, unknown>) {
    const sent: Array<{ method: string; body?: any }> = [];
    const fetchFn: typeof fetch = async (_url, init) => {
      const method = init?.method ?? "GET";
      if (method === "GET") {
        return new Response(JSON.stringify({ items: [current] }), { status: 200, headers: { "Content-Type": "application/json" } });
      }
      const body = JSON.parse(String(init?.body));
      sent.push({ method, body });
      return new Response(
        JSON.stringify({ id: "bc_1", snippet: body.snippet, status: { lifeCycleStatus: "ready", privacyStatus: body.status.privacyStatus, selfDeclaredMadeForKids: body.status.selfDeclaredMadeForKids }, contentDetails: body.contentDetails }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    };
    return { sent, client: new YouTubeClient({ fetchFn }) };
  }

  const existing = {
    id: "bc_1",
    snippet: { title: "Vanha", description: "Kuvaus", scheduledStartTime: "2026-12-01T10:00:00Z" },
    status: { lifeCycleStatus: "ready", privacyStatus: "unlisted", selfDeclaredMadeForKids: true },
    contentDetails: {
      boundStreamLastUpdateTimeMs: "1",
      enableClosedCaptions: true,
      closedCaptionsType: "closedCaptionsHttpPost",
      latencyPreference: "normal",
      enableDvr: false,
      monitorStream: { enableMonitorStream: true, broadcastStreamDelayMs: 30000, embedHtml: "<iframe/>" },
    },
  };

  it("create sends the end time, made-for-kids and every setting given", async () => {
    const { sent, client } = recorder();
    await client.createBroadcast({
      title: "Uusi", scheduledStartTime: "2026-12-01T10:00:00Z", scheduledEndTime: "2026-12-01T11:00:00Z",
      madeForKids: true, enableDvr: true, latencyPreference: "low", projection: "360",
    });
    // no current item on create: the POST is the first write
    const body = sent[0].body;
    assert.equal(body.snippet.scheduledEndTime, "2026-12-01T11:00:00Z");
    assert.equal(body.status.selfDeclaredMadeForKids, true);
    assert.equal(body.contentDetails.enableDvr, true);
    assert.equal(body.contentDetails.latencyPreference, "low");
    assert.equal(body.contentDetails.projection, "360");
    assert.equal(body.contentDetails.closedCaptionsType, "closedCaptionsHttpPost");
    assert.equal(body.contentDetails.monitorStream.broadcastStreamDelayMs, 30000);
  });

  it("create defaults to normal latency and made-for-kids false", async () => {
    const { sent, client } = recorder();
    await client.createBroadcast({ title: "Oletus" });
    assert.equal(sent[0].body.contentDetails.latencyPreference, "normal");
    assert.equal(sent[0].body.status.selfDeclaredMadeForKids, false);
  });

  it("edit changes only the keys given and keeps the rest of the broadcast", async () => {
    const { sent, client } = recorder(existing);
    await client.updateBroadcast("bc_1", { title: "Uusi", enableDvr: true, broadcastStreamDelayMs: 60000 });
    const body = sent[0].body;
    assert.equal(body.snippet.title, "Uusi");
    assert.equal(body.snippet.description, "Kuvaus");
    assert.equal(body.snippet.scheduledStartTime, "2026-12-01T10:00:00Z");
    assert.equal(body.status.privacyStatus, "unlisted");
    assert.equal(body.status.selfDeclaredMadeForKids, true, "made-for-kids is kept when not sent");
    assert.equal(body.contentDetails.enableDvr, true);
    assert.equal(body.contentDetails.latencyPreference, "normal", "latency is not reset");
    assert.equal(body.contentDetails.monitorStream.broadcastStreamDelayMs, 60000);
    assert.equal(body.contentDetails.monitorStream.enableMonitorStream, true);
    assert.equal(body.contentDetails.boundStreamLastUpdateTimeMs, undefined);
    assert.equal(body.contentDetails.monitorStream.embedHtml, undefined);
  });

  it("edit can switch made-for-kids off and set end time and privacy", async () => {
    const { sent, client } = recorder(existing);
    await client.updateBroadcast("bc_1", { madeForKids: false, scheduledEndTime: "2026-12-01T12:00:00Z", privacy: "public" });
    const body = sent[0].body;
    assert.equal(body.status.selfDeclaredMadeForKids, false);
    assert.equal(body.snippet.scheduledEndTime, "2026-12-01T12:00:00Z");
    assert.equal(body.status.privacyStatus, "public");
  });
});
