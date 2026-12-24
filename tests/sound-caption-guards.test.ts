import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { LiveCaptionSender } from "../src/captions/sender.js";
import { SoundTagCaptioner } from "../src/captions/sound-tags.js";
import { CaptionPipeline } from "../src/captions/pipeline.js";
import type { CaptionArchive } from "../src/captions/archive.js";

/**
 * Fake YouTube HTTP caption ingestion. It refuses like the real one did on 2026-12-24:
 * - a POST whose seq is not the next expected one (400),
 * - a caption timestamp more than 60 s older than the server clock (400).
 * Accepted POSTs advance the expected sequence.
 */
function fakeYouTube() {
  const accepted: Array<{ seq: number; ts: string; text: string }> = [];
  const refused: Array<{ seq: number; reason: string }> = [];
  let expected = 0;
  const server = http.createServer((req, res) => {
    const url = new URL(req.url!, "http://x");
    const seq = Number(url.searchParams.get("seq"));
    let data = "";
    req.on("data", (c) => (data += c));
    req.on("end", () => {
      const [ts = "", text = ""] = data.split("\n");
      const ageMs = Date.now() - Date.parse(`${ts}Z`);
      let reason: string | null = null;
      if (seq !== expected) reason = "sequence";
      else if (ageMs > 60_000) reason = "too old";
      if (reason) {
        refused.push({ seq, reason });
        res.writeHead(400, { "Content-Type": "text/plain" }).end("bad request");
        return;
      }
      accepted.push({ seq, ts, text });
      expected++;
      res.writeHead(200, { "Content-Type": "text/plain" }).end("");
    });
  });
  return {
    server,
    accepted,
    refused,
    get expected() {
      return expected;
    },
  };
}

describe("caption sending against a fake YouTube that refuses bad POSTs", () => {
  let yt: ReturnType<typeof fakeYouTube>;
  let base = "";
  before(async () => {
    yt = fakeYouTube();
    await new Promise<void>((r) => yt.server.listen(0, "127.0.0.1", () => r()));
    base = `http://127.0.0.1:${(yt.server.address() as AddressInfo).port}/closedcaption`;
  });
  after(() => new Promise<void>((r) => yt.server.close(() => r())));

  it("a non-2xx answer counts as failed, not sent", async () => {
    const sender = new LiveCaptionSender({ streamKey: "test-key-1234", baseUrl: base, sequence: 1000 });
    sender.start();
    const ok = await sender.send("väärä järjestys", Date.now());
    assert.equal(ok, false);
    assert.equal(sender.lastSend?.statusCode, 400);
    assert.equal(sender.lastSend?.ok, false);
    assert.equal(sender.getStats().sent, 0);
    assert.equal(sender.getStats().dropped, 1);
    sender.stop();
  });

  it("overlapping sends take distinct, rising sequence numbers", async () => {
    const before = yt.expected;
    const sender = new LiveCaptionSender({ streamKey: "test-key-1234", baseUrl: base, sequence: before });
    sender.start();
    const now = Date.now();
    const results = await Promise.all([
      sender.send("yksi", now),
      sender.send("[Urut]", now + 1),
      sender.send("kolme", now + 2),
    ]);
    assert.deepEqual(results, [true, true, true]);
    assert.deepEqual(yt.accepted.slice(-3).map((a) => a.seq), [before, before + 1, before + 2]);
    sender.stop();
  });

  it("sound captioner: stamps near now for late labels, no flood, no music overlap, forward-only stamps", async () => {
    const sent: Array<{ text: string; stamp: number; lagMs: unknown }> = [];
    let clock = Date.UTC(2026, 11, 24, 14, 0, 0);
    const captioner = new SoundTagCaptioner({
      settings: () => ({ enabled: true }),
      now: () => clock,
      stampFor: (at) => at,
      musicText: () => "[Musiikkia]",
      send: async (text, stamp, meta) => {
        sent.push({ text, stamp, lagMs: meta.lagMs });
        return true;
      },
    });
    const at = (ms: number) => new Date(ms).toISOString();

    // 70 s late: stamped at now, not 70 s back
    captioner.onEvent({ event: "start", tag: "urut", label: "[Urut]", at: at(clock - 70_000) });
    assert.equal(sent.at(-1)!.stamp, clock);
    assert.equal(sent.at(-1)!.lagMs, 70_000);

    // same tag again within 20 s: skipped (no flood)
    clock += 5_000;
    captioner.onEvent({ event: "start", tag: "urut", label: "[Urut]", at: at(clock) });
    assert.equal(sent.length, 1);

    // music label equal to pitube's music caption: skipped
    captioner.onEvent({ event: "start", tag: "musiikki", label: "[Musiikkia]", at: at(clock) });
    assert.equal(sent.length, 1);

    // another tag, recent label: stamped, and forward of the previous stamp
    clock += 1_000;
    captioner.onEvent({ event: "start", tag: "kellot", label: "[Kellot]", at: at(clock - 500) });
    assert.ok(sent.at(-1)!.stamp > sent[0]!.stamp);
    assert.equal(sent.at(-1)!.stamp, clock - 500);

    // a label that would stamp earlier than the last one is pushed just forward
    captioner.onEvent({ event: "start", tag: "taputus", label: "[Taputusta]", at: at(clock - 800) });
    assert.equal(sent.at(-1)!.stamp, sent.at(-2)!.stamp + 1);
  });

  it("pipeline archives a refused sound caption as failed, with its status, and keeps speech sending", async () => {
    const archived: Array<{ kind: string; ok: boolean; statusCode: number | null }> = [];
    const archive = {
      startSession() {},
      record: (e: { kind: string; ok: boolean; statusCode: number | null }) => archived.push(e),
    };
    const pipeline = new CaptionPipeline({ archive: archive as unknown as CaptionArchive });
    const sender = new LiveCaptionSender({ streamKey: "test-key-1234", baseUrl: base, sequence: 0 });
    sender.start();
    pipeline.setSender(sender);
    // sequence 0 is long gone on the fake, so this is refused
    const okSound = await pipeline.sendCaption("[Musiikkia]", Date.now(), { kind: "music" });
    const okSpeech = await pipeline.sendCaption("puhe", Date.now(), { kind: "speech" });
    assert.equal(okSound, false);
    assert.equal(okSpeech, false);
    assert.deepEqual(archived.map((a) => [a.kind, a.ok, a.statusCode]), [["music", false, 400], ["speech", false, 400]]);
    pipeline.stop();
  });
});
