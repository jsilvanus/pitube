import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  mergeSessions,
  multipartBody,
  NEEDS_SIGN_IN_MESSAGE,
  parseArchiveVtt,
  parseVttTime,
  uploadCaptions,
} from "../src/captions/upload.js";
import { QuotaCounter } from "../src/youtube/quota.js";

const BC = "BC123abcXYZ";
const auth = { getAccessToken: async () => "tok_test" };
const ACTUAL = "2026-12-24T16:00:00.000Z";
const ACTUAL_MS = Date.parse(ACTUAL);

function archiveVtt(zeroIso: string, source: "youtube" | "go-live", cues: [string, string, string][], broadcast = BC): string {
  const head = `WEBVTT\n\nNOTE broadcast ${broadcast}; zero = video start ${zeroIso} (source: ${source})\n\n`;
  const body = cues.map(([id, range, text]) => `${id}\n${range}\n${text}\n\n`).join("");
  return head + body;
}

function tempArchive(files: Record<string, string>): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pitube-up-"));
  for (const [name, text] of Object.entries(files)) fs.writeFileSync(path.join(dir, `${name}.vtt`), text);
  return dir;
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

interface Call { url: string; method: string; body: string | null }

/** Fake YouTube: answers the three endpoints the upload uses. */
function fakeYouTube(opts: { actualStart?: string | null; tracks?: unknown[]; status?: number; insertBody?: string } = {}) {
  const calls: Call[] = [];
  const fetchFn: typeof fetch = async (input, init) => {
    const url = String(input);
    const method = (init?.method ?? "GET").toUpperCase();
    const body = typeof init?.body === "string" ? init.body : null;
    calls.push({ url, method, body });
    if (opts.status && method !== "GET") return new Response(JSON.stringify({ error: { errors: [{ reason: "insufficientPermissions" }] } }), { status: opts.status });
    if (url.includes("/liveBroadcasts")) {
      const actual = opts.actualStart === undefined ? ACTUAL : opts.actualStart;
      return json({ items: [{ liveStreamingDetails: actual ? { actualStartTime: actual } : {} }] });
    }
    if (url.includes("/captions?") && method === "GET") return json({ items: opts.tracks ?? [] });
    if (method === "POST") return json({ id: "NEW_TRACK", snippet: { language: "fi" } });
    if (method === "PUT") return json({ id: "OLD_TRACK", snippet: { language: "fi" } });
    return new Response("unexpected", { status: 500 });
  };
  return { fetchFn, calls };
}

describe("caption upload: parsing", () => {
  it("reads the zero, its source and the cues of an archive file", () => {
    const parsed = parseArchiveVtt(archiveVtt("2026-12-24T16:00:03.500Z", "go-live", [["speech-1", "00:00:01.000 --> 00:00:03.000", "Hei"]]));
    assert.equal(parsed.broadcastId, BC);
    assert.equal(parsed.zeroMs, Date.parse("2026-12-24T16:00:03.500Z"));
    assert.equal(parsed.zeroSource, "go-live");
    assert.deepEqual(parsed.cues, [{ id: "speech-1", startMs: 1000, endMs: 3000, text: "Hei" }]);
  });

  it("parses times", () => {
    assert.equal(parseVttTime("01:02:03.004"), 3_723_004);
    assert.equal(parseVttTime("1:02"), null);
  });
});

describe("caption upload: placing the cues", () => {
  it("youtube zero needs no shift; go-live zero is shifted by its gap to the YouTube start", () => {
    const yt = parseArchiveVtt(archiveVtt(ACTUAL, "youtube", [["a", "00:00:10.000 --> 00:00:12.000", "Yksi"]]));
    const gl = parseArchiveVtt(archiveVtt("2026-12-24T16:00:05.000Z", "go-live", [["b", "00:00:10.000 --> 00:00:12.000", "Kaksi"]]));
    const merged = mergeSessions([{ name: "yt", parsed: yt }, { name: "gl", parsed: gl }], ACTUAL_MS, 0);
    assert.equal(merged.shifts[0]!.shiftMs, 0);
    assert.equal(merged.shifts[1]!.shiftMs, 5000);
    assert.match(merged.vtt, /00:00:10.000 --> 00:00:12.000\nYksi/);
    assert.match(merged.vtt, /00:00:15.000 --> 00:00:17.000\nKaksi/);
  });

  it("adds the offset on top, drops cues that end before the video and clamps the start", () => {
    const parsed = parseArchiveVtt(archiveVtt(ACTUAL, "youtube", [
      ["early", "00:00:01.000 --> 00:00:02.000", "Ohi"],
      ["edge", "00:00:02.000 --> 00:00:05.000", "Raja"],
    ]));
    const merged = mergeSessions([{ name: "s", parsed }], ACTUAL_MS, -3000);
    assert.equal(merged.dropped, 1);
    assert.equal(merged.cues.length, 1);
    assert.equal(merged.cues[0]!.startMs, 0);
    assert.equal(merged.cues[0]!.endMs, 2000);
  });

  it("builds a multipart body with the JSON metadata and the VTT", () => {
    const body = multipartBody({ snippet: { language: "fi" } }, "WEBVTT\n\n", "B");
    assert.match(body, /--B\r\nContent-Type: application\/json; charset=UTF-8\r\n\r\n\{"snippet":\{"language":"fi"\}\}\r\n--B\r\nContent-Type: text\/vtt\r\n\r\nWEBVTT/);
    assert.ok(body.endsWith("--B--\r\n"));
  });
});

describe("caption upload: YouTube calls", () => {
  it("dry run reads only and prices the insert it would do", async () => {
    const dir = tempArchive({ "2026-12-24T16-00-00-000Z_BC123abcXYZ": archiveVtt(ACTUAL, "youtube", [["speech-1", "00:00:01.000 --> 00:00:02.000", "Hei"]]) });
    const yt = fakeYouTube();
    const result = await uploadCaptions({ videoId: BC, dir, dryRun: true, auth, fetchFn: yt.fetchFn });
    assert.equal(result.action, "insert");
    assert.equal(result.quotaUnits, 1 + 50 + 400);
    assert.equal(yt.calls.filter((c) => c.method !== "GET").length, 0);
  });

  it("inserts one fi track as a multipart upload and counts the quota", async () => {
    const dir = tempArchive({ run1: archiveVtt(ACTUAL, "youtube", [["speech-1", "00:00:01.000 --> 00:00:02.000", "Hei maailma"]]) });
    const yt = fakeYouTube({ tracks: [{ id: "asr", snippet: { language: "fi", trackKind: "asr" } }] });
    const quota = new QuotaCounter({ now: () => Date.parse("2026-12-24T12:00:00Z") });
    const result = await uploadCaptions({ videoId: BC, dir, auth, fetchFn: yt.fetchFn, quota, isDraft: true, name: "Suomi" });
    assert.equal(result.action, "insert");
    assert.equal(result.trackId, "NEW_TRACK");
    const post = yt.calls.find((c) => c.method === "POST")!;
    assert.match(post.url, /^https:\/\/www\.googleapis\.com\/upload\/youtube\/v3\/captions\?uploadType=multipart&part=snippet$/);
    assert.match(post.body!, /"videoId":"BC123abcXYZ"/);
    assert.match(post.body!, /"language":"fi"/);
    assert.match(post.body!, /"isDraft":true/);
    assert.match(post.body!, /Hei maailma/);
    assert.equal(quota.metrics().endpoints["captions.insert"]!.units, 400);
    assert.equal(quota.metrics().endpoints["captions.list"]!.units, 50);
  });

  it("refuses to touch an existing fi track unless replace is given", async () => {
    const dir = tempArchive({ run1: archiveVtt(ACTUAL, "youtube", [["speech-1", "00:00:01.000 --> 00:00:02.000", "Hei"]]) });
    const yt = fakeYouTube({ tracks: [{ id: "OLD_TRACK", snippet: { language: "fi", trackKind: "standard" } }] });
    await assert.rejects(uploadCaptions({ videoId: BC, dir, auth, fetchFn: yt.fetchFn }), /already exists \(OLD_TRACK\); pass replace/);
    assert.equal(yt.calls.filter((c) => c.method !== "GET").length, 0);
  });

  it("updates the existing track only with replace", async () => {
    const dir = tempArchive({ run1: archiveVtt(ACTUAL, "youtube", [["speech-1", "00:00:01.000 --> 00:00:02.000", "Hei"]]) });
    const yt = fakeYouTube({ tracks: [{ id: "OLD_TRACK", snippet: { language: "fi", trackKind: "standard" } }] });
    const result = await uploadCaptions({ videoId: BC, dir, auth, fetchFn: yt.fetchFn, replace: true });
    assert.equal(result.action, "update");
    const put = yt.calls.find((c) => c.method === "PUT")!;
    assert.match(put.url, /\/upload\/youtube\/v3\/captions\/OLD_TRACK\?/);
  });

  it("gives a clear message when the sign-in lacks youtube.force-ssl", async () => {
    const dir = tempArchive({ run1: archiveVtt(ACTUAL, "youtube", [["speech-1", "00:00:01.000 --> 00:00:02.000", "Hei"]]) });
    const yt = fakeYouTube({ status: 403, tracks: [] });
    // captions.list is a GET and answers normally; the insert gets the 403
    await assert.rejects(uploadCaptions({ videoId: BC, dir, auth, fetchFn: yt.fetchFn }), (err: Error) => err.message === NEEDS_SIGN_IN_MESSAGE);
  });

  it("stops when the video has no actual start yet, and when the offset is out of range", async () => {
    const dir = tempArchive({ run1: archiveVtt(ACTUAL, "youtube", [["speech-1", "00:00:01.000 --> 00:00:02.000", "Hei"]]) });
    await assert.rejects(uploadCaptions({ videoId: BC, dir, auth, fetchFn: fakeYouTube({ actualStart: null }).fetchFn }), /actualStartTime/);
    await assert.rejects(uploadCaptions({ videoId: BC, dir, auth, offsetMs: 90_000, fetchFn: fakeYouTube().fetchFn }), /offsetMs must be/);
  });

  it("reports when no session file belongs to the video", async () => {
    const dir = tempArchive({ other: archiveVtt(ACTUAL, "youtube", [], "OTHER") });
    await assert.rejects(uploadCaptions({ videoId: BC, dir, auth, fetchFn: fakeYouTube().fetchFn }), /no caption session files/);
  });
});
