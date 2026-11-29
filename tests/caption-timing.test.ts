import { describe, it } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { CaptionPipeline } from "../src/captions/pipeline.js";
import { LiveCaptionSender } from "../src/captions/sender.js";
import { CaptionSettingsHolder, defaultCaptionSettings } from "../src/captions/settings.js";
import { MusicCaptioner } from "../src/captions/music.js";
import { TimingLog } from "../src/timing-log.js";
import type { GatewayTranscriptEvent } from "../src/types.js";

class RecordingSender extends LiveCaptionSender {
  public sent: Array<{ text: string; timestampMs: number }> = [];
  constructor() {
    super({ streamKey: "mock-key" });
  }
  override start() {
    (this as any).isStarted = true;
  }
  override get running() {
    return true;
  }
  override async send(text: string, timestampMs: number): Promise<boolean> {
    this.sent.push({ text, timestampMs });
    return true;
  }
}

const now = 1_700_000_000_000;
const event = (over: Partial<GatewayTranscriptEvent> = {}): GatewayTranscriptEvent => ({
  epoch: "e1",
  seq: 1,
  session: "s1",
  language: "fi",
  text: "Herra olkoon teidän kanssanne",
  startedAt: now - 10_000,
  endedAt: now - 8_000,
  source: "auditor",
  auditorSeq: 17,
  ...over,
});

function pipelineWith(offset = 0, timingOn = true, delay = 0) {
  const lines: string[] = [];
  const timing = new TimingLog({ app: "pitube", enabled: timingOn, write: (l) => lines.push(l), now: () => now });
  const holder = new CaptionSettingsHolder({ ...defaultCaptionSettings(), offsetMs: offset });
  const pipeline = new CaptionPipeline({ youtubeDelayMs: delay, now: () => now, settings: holder, timing });
  const sender = new RecordingSender();
  pipeline.setSender(sender);
  return { pipeline, sender, timing, lines, holder };
}

describe("caption stamp with runtime offset", () => {
  it("stamps startedAt + delay + offset and keeps the clock checks on startedAt", async () => {
    const { pipeline, sender } = pipelineWith(-2500, false, 30_000);
    assert.equal(await pipeline.handleTranscript(event()), true);
    assert.equal(sender.sent[0]!.timestampMs, now - 10_000 + 30_000 - 2500);
    assert.equal(pipeline.getStats().offsetMs, -2500);
  });

  it("a changed offset applies to the next caption", async () => {
    const { pipeline, sender, holder } = pipelineWith(0);
    await pipeline.handleTranscript(event({ seq: 1 }));
    holder.setOffset(1000);
    await pipeline.handleTranscript(event({ seq: 2, startedAt: now - 9_000, endedAt: now - 7_000 }));
    assert.equal(sender.sent[0]!.timestampMs, now - 10_000);
    assert.equal(sender.sent[1]!.timestampMs, now - 9_000 + 1000);
  });
});

describe("caption timing records", () => {
  it("logs caption_in and caption_post with the body timestamp and no text", async () => {
    const { pipeline, timing } = pipelineWith(0, true);
    await pipeline.handleTranscript(event({ text: "Salainen teksti" }));
    const stages = timing.records().map((r) => r.stage);
    assert.deepEqual(stages, ["caption_in", "caption_post"]);
    const post = timing.records()[1]!;
    assert.equal(post.auditorSeq, 17);
    assert.equal(post.gatewaySeq, 1);
    assert.equal(post.textLength, "Salainen teksti".length);
    assert.match(String(post.textHash), /^[0-9a-f]{8}$/);
    assert.equal(post.offsetMs, 0);
    assert.equal(post.ok, true);
    assert.ok(JSON.stringify(timing.records()).indexOf("Salainen") === -1, "no caption text in records");
  });

  it("logs caption_drop with the reason for a backwards sequence", async () => {
    const { pipeline, timing } = pipelineWith(0, true);
    await pipeline.handleTranscript(event({ seq: 5 }));
    await pipeline.handleTranscript(event({ seq: 4, startedAt: now - 9_000, endedAt: now - 7_000 }));
    const drop = timing.records().find((r) => r.stage === "caption_drop");
    assert.equal(drop?.reason, "seq");
  });

  it("logs not_live when no sender runs", async () => {
    const timing = new TimingLog({ app: "pitube", enabled: true, write: () => {}, now: () => now });
    const pipeline = new CaptionPipeline({ now: () => now, timing });
    await pipeline.handleTranscript(event());
    assert.equal(timing.records().find((r) => r.stage === "caption_drop")?.reason, "not_live");
  });
});

describe("music caption", () => {
  function setup(settings: { enabled: boolean; minSeconds?: number; repeatSeconds?: number; text?: string }) {
    const sent: Array<{ text: string; stampMs: number; meta: Record<string, unknown> }> = [];
    const holder = new CaptionSettingsHolder({
      ...defaultCaptionSettings(),
      music: { ...defaultCaptionSettings().music, enabled: settings.enabled, minSeconds: settings.minSeconds ?? 1, repeatSeconds: settings.repeatSeconds ?? 0, text: settings.text ?? "[Musiikkia]" },
    });
    const captioner = new MusicCaptioner({
      settings: () => holder.get().music,
      stampFor: (at) => at + 500,
      send: async (text, stampMs, meta) => {
        sent.push({ text, stampMs, meta });
        return true;
      },
    });
    return { captioner, sent };
  }

  it("does nothing while disabled (the default)", async () => {
    const { captioner, sent } = setup({ enabled: false, minSeconds: 1 });
    captioner.onEvent({ state: "start", at: 1000 });
    await new Promise((r) => setTimeout(r, 1100));
    assert.equal(sent.length, 0);
  });

  it("sends one caption after minSeconds, stamped at + delay + offset", async () => {
    const { captioner, sent } = setup({ enabled: true, minSeconds: 1 });
    captioner.onEvent({ state: "start", at: 5000 });
    await new Promise((r) => setTimeout(r, 1100));
    captioner.onEvent({ state: "end", at: 7000 });
    assert.equal(sent.length, 1);
    assert.equal(sent[0]!.text, "[Musiikkia]");
    assert.equal(sent[0]!.stampMs, 5500);
    assert.equal(sent[0]!.meta.kind, "music");
  });

  it("an end before minSeconds cancels the caption", async () => {
    const { captioner, sent } = setup({ enabled: true, minSeconds: 1 });
    captioner.onEvent({ state: "start", at: 5000 });
    captioner.onEvent({ state: "end", at: 5200 });
    await new Promise((r) => setTimeout(r, 1100));
    assert.equal(sent.length, 0);
  });
});
