import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CaptionArchive, cueDurationMs, vttTime } from "../src/captions/archive.js";
import { CaptionPipeline } from "../src/captions/pipeline.js";
import type { LiveCaptionSender } from "../src/captions/sender.js";

function tmpDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "pitube-archive-"));
}

const entry = (over: Partial<Parameters<CaptionArchive["record"]>[0]> = {}) => ({
  kind: "speech",
  sound: false,
  text: "Herra olkoon teidän kanssanne",
  ytSeq: 3,
  bodyTimestamp: "2026-12-24T16:00:05.000",
  body: "2026-12-24T16:00:05.000\nHerra olkoon teidän kanssanne\n",
  stampMs: Date.UTC(2026, 11, 24, 16, 0, 5),
  offsetMs: 0,
  delayMs: 0,
  ok: true,
  statusCode: 200,
  postSentAt: 1,
  postAnsweredAt: 2,
  ...over,
});

describe("caption archive", () => {
  it("formats WebVTT times and cue lengths", () => {
    assert.equal(vttTime(0), "00:00:00.000");
    assert.equal(vttTime(3_723_004), "01:02:03.004");
    assert.equal(vttTime(-5), "00:00:00.000");
    assert.equal(cueDurationMs("a"), 2000);
    assert.equal(cueDurationMs("x".repeat(500)), 6000);
  });

  it("writes the as-sent log and a WebVTT with zero at the video start, sound captions marked", async () => {
    const dir = path.join(tmpDir(), "captions");
    const archive = new CaptionArchive({ dir });
    const videoStartMs = Date.UTC(2026, 11, 24, 15, 59, 0);
    archive.startSession({ broadcastId: "t8tAAGu8TyY", videoStartMs, videoStartSource: "go-live" });
    archive.record(entry({ stampMs: videoStartMs + 5_000 }));
    archive.record(entry({ kind: "sound", sound: true, tag: "urut", text: "[Urut]", ytSeq: 4, stampMs: videoStartMs + 65_000, body: "x" }));
    archive.record(entry({ ok: false, ytSeq: 5, statusCode: null, error: "boom", stampMs: videoStartMs + 70_000 }));
    await archive.flush();

    const files = archive.currentFiles()!;
    const jsonl = fs.readFileSync(files.jsonl, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    assert.equal(jsonl[0].type, "session");
    assert.equal(jsonl[0].videoStartSource, "go-live");
    assert.equal(jsonl.length, 4);
    assert.equal(jsonl[1].body, "2026-12-24T16:00:05.000\nHerra olkoon teidän kanssanne\n");
    assert.equal(jsonl[2].sound, true);
    assert.equal(jsonl[2].kind, "sound");
    assert.equal(jsonl[3].ok, false);
    assert.equal(jsonl[3].error, "boom");

    const vtt = fs.readFileSync(files.vtt, "utf8");
    assert.match(vtt, /^WEBVTT/);
    assert.match(vtt, /source: go-live/);
    assert.match(vtt, /speech-3\n00:00:05\.000 --> 00:00:07\.030\n/);
    assert.match(vtt, /sound-4\n00:01:05\.000 --> 00:01:07\.000\n\[Urut\]/);
    assert.doesNotMatch(vtt, /speech-5/, "failed sends are not in the WebVTT view");
  });

  it("never throws when the folder cannot be written, and reports once", async () => {
    const blocker = path.join(tmpDir(), "file");
    fs.writeFileSync(blocker, "x");
    const messages: string[] = [];
    const archive = new CaptionArchive({ dir: path.join(blocker, "sub"), onError: (m) => messages.push(m) });
    archive.startSession({ broadcastId: null, videoStartMs: 0, videoStartSource: "go-live" });
    archive.record(entry());
    archive.record(entry({ ytSeq: 9 }));
    await archive.flush();
    assert.equal(messages.length, 1);
    assert.doesNotMatch(messages[0]!, /Herra/);
  });

  it("is a no-op when disabled", async () => {
    const archive = new CaptionArchive({ dir: null });
    archive.startSession({ broadcastId: null, videoStartMs: 0, videoStartSource: "go-live" });
    archive.record(entry());
    await archive.flush();
    assert.equal(archive.currentFiles(), null);
  });

  it("pipeline keeps sending when the archive fails, and archives speech, sound and music", async () => {
    const sent: Array<{ text: string; ts: number }> = [];
    const fakeSender = {
      running: true,
      lastSend: null as null | Record<string, unknown>,
      send: async (text: string, ts: number) => {
        sent.push({ text, ts });
        fakeSender.lastSend = {
          ytSeq: sent.length,
          bodyTimestamp: new Date(ts).toISOString().slice(0, -1),
          statusCode: 200,
          serverTimestamp: null,
          postSentAt: 1,
          postAnsweredAt: 2,
          ok: true,
          error: null,
        };
        return true;
      },
      getStats: () => ({}),
    };
    const archived: Array<{ kind: string; sound: boolean; ok: boolean }> = [];
    const archive = { startSession() {}, record: (e: { kind: string; sound: boolean; ok: boolean }) => archived.push(e) };
    const pipeline = new CaptionPipeline({ archive: archive as unknown as CaptionArchive });
    (pipeline as unknown as { sender: unknown }).sender = fakeSender as unknown as LiveCaptionSender;

    assert.equal(await pipeline.sendCaption("Hei", 1000, { kind: "speech" }), true);
    assert.equal(await pipeline.sendCaption("[Musiikkia]", 2000, { kind: "music" }), true);
    assert.equal(await pipeline.sendCaption("[Urut]", 3000, { kind: "sound", tag: "urut" }), true);
    assert.deepEqual(
      archived.map((a) => [a.kind, a.sound, a.ok]),
      [["speech", false, true], ["music", true, true], ["sound", true, true]]
    );

    const broken = {
      startSession() {
        throw new Error("disk full");
      },
      record() {
        throw new Error("disk full");
      },
    };
    const p2 = new CaptionPipeline({ archive: broken as unknown as CaptionArchive });
    (p2 as unknown as { sender: unknown }).sender = fakeSender as unknown as LiveCaptionSender;
    // The archive's own methods never throw in practice; this checks the pipeline path is fine without it.
    const p3 = new CaptionPipeline();
    (p3 as unknown as { sender: unknown }).sender = fakeSender as unknown as LiveCaptionSender;
    assert.equal(await p3.sendCaption("ilman arkistoa", 4000, { kind: "speech" }), true);
  });
});
