import { test } from "node:test";
import assert from "node:assert/strict";
import { captionTiming, summarizeTiming, broadcastDelayFromEnv } from "../src/captions/timing.ts";

test("timing block: margin is broadcast delay minus accepted minus speech start", () => {
  const t = captionTiming({
    startedAt: 1_000_000, receivedAt: 1_002_000, auditorTiming: { queueMs: 150, transcribeMs: 900 },
    postSentAt: 1_003_000, postAnsweredAt: 1_003_400, ok: true, broadcastDelayMs: 30_000,
  });
  assert.equal(t.piReceiveLagMs, 2000);
  assert.equal(t.piSendLagMs, 1000);
  assert.equal(t.auditorQueueMs, 150);
  assert.equal(t.auditorTranscribeMs, 900);
  assert.equal(t.youtubeMarginMs, 30_000 - 3400);
});

test("timing block: a late acceptance gives a negative margin; a failed post has none", () => {
  const late = captionTiming({ startedAt: 0, postSentAt: 31_000, postAnsweredAt: 31_500, ok: true, broadcastDelayMs: 30_000 });
  assert.equal(late.youtubeMarginMs, -1500);
  const failed = captionTiming({ startedAt: 0, postSentAt: 1000, postAnsweredAt: 1100, ok: false, broadcastDelayMs: 30_000 });
  assert.equal(failed.acceptedAt, null);
  assert.equal(failed.youtubeMarginMs, null);
});

test("timing block: missing values stay null, auditor fields absent on old transcripts", () => {
  const t = captionTiming({ startedAt: null, ok: true, broadcastDelayMs: 30_000 });
  assert.equal(t.piReceiveLagMs, null);
  assert.equal(t.auditorQueueMs, null);
  assert.equal(t.youtubeMarginMs, null);
});

test("summary: median, worst and 95th percentile; smallest margin is the worst", () => {
  const rows = [1000, 2000, 3000, 4000, 5000].map((v) =>
    captionTiming({ startedAt: 0, receivedAt: v, postSentAt: v, postAnsweredAt: v + 10, ok: true, broadcastDelayMs: 30_000 }),
  );
  const s = summarizeTiming(rows);
  assert.equal(s.captions, 5);
  assert.deepEqual(s.piReceiveLagMs, { count: 5, median: 3000, worst: 5000, p95: 5000 });
  assert.equal(s.youtubeMarginMs.worst, 30_000 - 5010);
  assert.equal(summarizeTiming([]).piReceiveLagMs.median, null);
});

test("broadcast delay: default 30 s, overridable by env", () => {
  assert.equal(broadcastDelayFromEnv({}), 30_000);
  assert.equal(broadcastDelayFromEnv({ PITUBE_BROADCAST_DELAY_MS: "20000" }), 20_000);
  assert.equal(broadcastDelayFromEnv({ PITUBE_BROADCAST_DELAY_MS: "x" }), 30_000);
});

test("timing block: sent-to-auditor time comes from the client's send header, lag from speech start", () => {
  const t = captionTiming({ startedAt: 1000, sentToAuditorAt: 1800, postSentAt: 2000, postAnsweredAt: 2100, ok: true, broadcastDelayMs: 30_000 });
  assert.equal(t.sentToAuditorAt, 1800);
  assert.equal(t.sentToAuditorLagMs, 800);
  assert.equal(captionTiming({ startedAt: 1000, ok: true, broadcastDelayMs: 30_000 }).sentToAuditorLagMs, null);
});
