import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { TimingLog, textHash, validTtlMinutes } from "../src/timing-log.js";

function clock(start = 1_700_000_000_000) {
  let t = start;
  return { now: () => t, advance: (ms: number) => (t += ms) };
}

describe("TimingLog", () => {
  it("is off by default and writes nothing", () => {
    const lines: string[] = [];
    const log = new TimingLog({ app: "pitube", write: (l) => lines.push(l), now: clock().now });
    log.record("caption_in", { a: 1 });
    assert.equal(log.state().timing, false);
    assert.equal(log.state().records, 0);
    assert.deepEqual(log.records(), []);
    assert.deepEqual(lines, []);
  });

  it("writes a timing line and keeps the record in the ring when on", () => {
    const lines: string[] = [];
    const c = clock();
    const log = new TimingLog({ app: "pitube", write: (l) => lines.push(l), now: c.now });
    log.setState({ timing: true, ttlMinutes: 10 });
    log.record("caption_in", { auditorSeq: 7 });
    assert.match(lines.at(-1)!, /^timing \{"app":"pitube","stage":"caption_in","at":\d+,"auditorSeq":7\}$/);
    assert.equal(log.records()[0]!.stage, "caption_in");
    assert.equal(log.state().records, 1);
  });

  it("switches itself off after the TTL", () => {
    const c = clock();
    const lines: string[] = [];
    const log = new TimingLog({ app: "pivoice", write: (l) => lines.push(l), now: c.now });
    const state = log.setState({ timing: true, ttlMinutes: 5 });
    assert.ok(state.until);
    c.advance(4 * 60_000);
    log.record("x");
    assert.equal(log.state().timing, true);
    c.advance(61_000);
    log.record("y");
    assert.equal(log.state().timing, false);
    assert.equal(log.state().until, null);
    assert.ok(lines.some((l) => l.includes("turned off (ttl)")));
    assert.equal(log.records().length, 1, "the record after the TTL is not kept");
  });

  it("caps the rate at 10 records per second and counts the rest as dropped", () => {
    const c = clock(1_700_000_000_000);
    const log = new TimingLog({ app: "pigateway", write: () => {}, now: c.now });
    log.setState({ timing: true });
    for (let i = 0; i < 25; i++) log.record("tick", { i });
    assert.equal(log.state().records, 10);
    assert.equal(log.state().dropped, 15);
    c.advance(1000);
    log.record("next");
    assert.equal(log.state().records, 11);
  });

  it("keeps at most 1000 records and truncates oversized records", () => {
    const c = clock();
    const log = new TimingLog({ app: "pitube", write: () => {}, now: c.now });
    log.setState({ timing: true });
    for (let i = 0; i < 1005; i++) {
      c.advance(1000);
      log.record("r", { i });
    }
    assert.equal(log.records({ limit: 1000 }).length, 1000);
    c.advance(1000);
    log.record("big", { blob: "x".repeat(2000) });
    assert.equal(log.records({ limit: 1 })[0]!.truncated, true);
  });

  it("filters by since and returns the newest records, oldest first", () => {
    const c = clock();
    const log = new TimingLog({ app: "pitube", write: () => {}, now: c.now });
    log.setState({ timing: true });
    for (let i = 0; i < 5; i++) {
      c.advance(1000);
      log.record("r", { i });
    }
    const since = c.now() - 3000;
    const got = log.records({ since, limit: 2 });
    assert.deepEqual(got.map((r) => r.i), [3, 4]);
  });

  it("hashes text to 8 hex digits and validates ttl", () => {
    assert.match(textHash("Herra olkoon"), /^[0-9a-f]{8}$/);
    assert.equal(textHash("a"), textHash("a"));
    assert.equal(validTtlMinutes(240), 240);
    assert.equal(validTtlMinutes(0), null);
    assert.equal(validTtlMinutes(1441), null);
    assert.equal(validTtlMinutes(1.5), null);
  });

  it("starts on when enabled at startup", () => {
    const log = new TimingLog({ app: "pivoice", enabled: true, write: () => {}, now: clock().now });
    assert.equal(log.state().timing, true);
  });
});
